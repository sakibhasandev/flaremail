package imapbackend

import (
	"cmp"
	"context"
	"fmt"
	"io"
	"net"
	"sort"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
	"github.com/flaremail/flaremail/apps/proxy/internal/uidset"
)

func (s *session) Store(w *imapserver.FetchWriter, numSet imap.NumSet, flags *imap.StoreFlags, options *imap.StoreOptions) error {
	s.waitIdle()
	sel := s.sel
	if sel.readOnly {
		return errReadOnly
	}
	picks := sel.view.resolve(numSet)
	if len(picks) == 0 {
		return nil
	}
	list := apiFlags(flags.Flags)
	change := &api.FlagChange{}
	switch flags.Op {
	case imap.StoreFlagsSet:
		change.Set = &list
	case imap.StoreFlagsAdd:
		change.Add = list
	case imap.StoreFlagsDel:
		change.Remove = list
	}
	if flags.Op != imap.StoreFlagsSet && len(list) == 0 {
		return nil
	}
	req := api.BatchRequest{
		Action:   api.BatchFlags,
		FolderID: sel.folder.ID,
		UIDs:     sel.view.uidSet(picks),
		Flags:    change,
	}
	if options.Conditional {
		v := apiModseq(options.UnchangedSince)
		req.UnchangedSince = &v
	}
	ctx, cancel := s.ctx()
	defer cancel()
	res, err := s.api.Batch(ctx, req)
	if err != nil {
		return s.imapErr(err, "store")
	}
	s.invalidateFolders()
	_, byUID := numSet.(imap.UIDSet)
	condStore := s.condStore()
	for _, item := range res.Items {
		sel.echo[item.UID] = item.Modseq
		// CONDSTORE clients get the new MODSEQ, with the UID, even with
		// .SILENT (RFC 7162 sections 3.1.3 and 3.2.4).
		if flags.Silent && !condStore {
			continue
		}
		seq := sel.view.seqOf(item.UID)
		if seq == 0 {
			continue
		}
		rw := w.CreateMessage(seq)
		if byUID || condStore {
			rw.WriteUID(imap.UID(item.UID))
		}
		if !flags.Silent {
			rw.WriteFlags(toIMAPFlags(item.Flags))
		}
		if condStore {
			rw.WriteModSeq(uint64(item.Modseq))
			sel.noteReported(item.Modseq)
		}
		if err := rw.Close(); err != nil {
			return err
		}
	}
	if len(res.Modified) == 0 {
		return nil
	}
	return s.reportModified(ctx, w, picks, res.Items, byUID)
}

// reportModified ends a STORE with UNCHANGEDSINCE that skipped messages
// changed since then: it sends their flags and MODSEQ, so the client need not
// ask, and lists them in a MODIFIED response code (RFC 7162 section 3.1.3).
func (s *session) reportModified(ctx context.Context, w *imapserver.FetchWriter, picks []int, done []api.BatchItem, byUID bool) error {
	sel := s.sel
	changed := make(map[uint32]bool, len(done))
	for _, item := range done {
		changed[item.UID] = true
	}
	var skipped []uint32
	for _, p := range picks {
		if uid := sel.view[p]; !changed[uid] {
			skipped = append(skipped, uid)
		}
	}
	var seqs imap.SeqSet
	var uids imap.UIDSet
	err := s.api.FetchEach(ctx, api.FetchQuery{Folder: api.FolderRef(sel.folder.ID), UIDs: uidset.Format(skipped), Limit: 2000}, func(page []api.Message) error {
		for _, m := range page {
			seq := sel.view.seqOf(m.UID)
			if seq == 0 {
				continue
			}
			seqs.AddNum(seq)
			uids.AddNum(imap.UID(m.UID))
			sel.echo[m.UID] = m.Modseq
			sel.noteReported(m.Modseq)
			rw := w.CreateMessage(seq)
			rw.WriteUID(imap.UID(m.UID))
			rw.WriteFlags(toIMAPFlags(m.Flags))
			rw.WriteModSeq(uint64(m.Modseq))
			if err := rw.Close(); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		// List them all; the client reads their state again.
		s.log.Warn("store: reading modified messages failed", "err", err)
		seqs, uids = nil, nil
		for _, uid := range skipped {
			seqs.AddNum(sel.view.seqOf(uid))
			uids.AddNum(imap.UID(uid))
		}
	}
	if len(uids) == 0 {
		return nil // They were all expunged meanwhile.
	}
	var set imap.NumSet = seqs
	if byUID {
		set = uids
	}
	return &imap.Error{
		Type: imap.StatusResponseTypeOK,
		Code: imap.ResponseCode(fmt.Sprintf("%v %v", imap.ResponseCodeModified, set)),
		Text: "Conditional STORE failed",
	}
}

func (s *session) Copy(numSet imap.NumSet, dest string) (*imap.CopyData, error) {
	s.waitIdle()
	data, _, err := s.transfer(numSet, dest, api.BatchCopy)
	return data, err
}

func (s *session) Move(w *imapserver.MoveWriter, numSet imap.NumSet, dest string) error {
	s.waitIdle()
	if s.sel.readOnly {
		return errReadOnly
	}
	data, moved, err := s.transfer(numSet, dest, api.BatchMove)
	if err != nil {
		return err
	}
	if data != nil {
		if err := w.WriteCopyData(data); err != nil {
			return err
		}
	}
	return s.expungeUIDs(w, moved)
}

// transfer copies or moves messages to another folder. It returns the
// COPYUID data and the source UIDs that left the selected folder.
func (s *session) transfer(numSet imap.NumSet, dest, action string) (*imap.CopyData, []uint32, error) {
	sel := s.sel
	picks := sel.view.resolve(numSet)
	if len(picks) == 0 {
		return nil, nil, nil
	}
	target, err := s.findFolder(dest, true)
	if err != nil {
		return nil, nil, err
	}
	if action == api.BatchMove && target.ID == sel.folder.ID {
		return nil, nil, nil // Already there.
	}
	ctx, cancel := s.ctx()
	defer cancel()
	res, err := s.api.Batch(ctx, api.BatchRequest{
		Action:     action,
		FolderID:   sel.folder.ID,
		UIDs:       sel.view.uidSet(picks),
		ToFolderID: target.ID,
	})
	if err != nil {
		return nil, nil, s.imapErr(err, action)
	}
	s.invalidateFolders()
	if target.ID == sel.folder.ID {
		sel.force = true
	}
	var src, dst imap.UIDSet
	var moved []uint32
	for _, item := range res.Items {
		if item.NewUID == nil {
			continue
		}
		src.AddNum(imap.UID(item.UID))
		dst.AddNum(imap.UID(*item.NewUID))
		if action == api.BatchMove {
			moved = append(moved, item.UID)
		}
	}
	if len(src) == 0 || res.DestUIDValidity == nil {
		return nil, moved, nil
	}
	return &imap.CopyData{UIDValidity: *res.DestUIDValidity, SourceUIDs: src, DestUIDs: dst}, moved, nil
}

type expungeWriter interface {
	WriteExpunge(seqNum uint32) error
	WriteVanished(uids imap.UIDSet) error
}

// expungeUIDs reports messages this session removed and takes them out of
// the view.
func (s *session) expungeUIDs(w expungeWriter, uids []uint32) error {
	sort.Slice(uids, func(i, j int) bool { return uids[i] < uids[j] })
	if err := s.writeExpunges(w, uids); err != nil {
		return err
	}
	if len(uids) > 0 && s.condStore() {
		// The command's tagged OK reports HIGHESTMODSEQ, which a sync moves
		// past these expunges.
		s.sel.force = true
	}
	return nil
}

// writeExpunges reports removed messages (ascending UIDs) and takes them out
// of the view: one VANISHED once the client enabled QRESYNC, otherwise
// EXPUNGE for each, highest sequence number first so each one is still valid
// when sent. UIDs the client does not see are skipped.
func (s *session) writeExpunges(w expungeWriter, uids []uint32) error {
	sel := s.sel
	if s.qresync() {
		var seen []uint32
		for _, uid := range uids {
			if sel.view.index(uid) >= 0 {
				seen = append(seen, uid)
			}
		}
		if len(seen) > 0 {
			if err := w.WriteVanished(imapUIDSet(uidset.FromUIDs(seen))); err != nil {
				return err
			}
		}
	} else {
		for i := len(uids) - 1; i >= 0; i-- {
			if seq := sel.view.seqOf(uids[i]); seq > 0 {
				if err := w.WriteExpunge(seq); err != nil {
					return err
				}
			}
		}
	}
	sel.view = sel.view.without(uids)
	return nil
}

func (s *session) Expunge(w *imapserver.ExpungeWriter, uids *imap.UIDSet) error {
	s.waitIdle()
	sel := s.sel
	if sel.readOnly {
		return errReadOnly
	}
	req := api.BatchRequest{Action: api.BatchExpunge, FolderID: sel.folder.ID}
	if uids != nil {
		picks := sel.view.resolve(*uids)
		if len(picks) == 0 {
			return nil
		}
		req.UIDs = sel.view.uidSet(picks)
	}
	ctx, cancel := s.ctx()
	defer cancel()
	res, err := s.api.Batch(ctx, req)
	if err != nil {
		return s.imapErr(err, "expunge")
	}
	s.invalidateFolders()
	removed := make([]uint32, 0, len(res.Items))
	for _, item := range res.Items {
		removed = append(removed, item.UID)
	}
	return s.expungeUIDs(w, removed)
}

// appendMinRate (bytes per second) bounds how long an upload to the Worker
// may take beyond its first 10 minutes. The client's side has its own
// deadline per chunk; this stops a Worker that no longer reads.
const appendMinRate = 8 << 10

func (s *session) Append(mailbox string, r imap.LiteralReader, options *imap.AppendOptions) (*imap.AppendData, error) {
	s.waitIdle()
	body := &literalReader{r: r, conn: s.conn.NetConn()}
	data, err := s.append(mailbox, body, r.Size(), options)
	// Read what was not uploaded (all of it when the folder is missing: the
	// client was told to go ahead before Append was called) here rather than
	// in imapserver, which allows five minutes for the whole literal.
	_, drainErr := io.Copy(io.Discard, body)
	if readErr := cmp.Or(body.err, drainErr); readErr != nil {
		// The rest of the literal would be read as commands.
		s.log.Error("append: reading the message failed", "err", readErr)
		_ = s.conn.NetConn().Close()
		return nil, errBroken
	}
	return data, err
}

func (s *session) append(mailbox string, body io.Reader, size int64, options *imap.AppendOptions) (*imap.AppendData, error) {
	f, err := s.findFolder(mailbox, true)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute+time.Duration(size/appendMinRate)*time.Second)
	defer cancel()
	res, err := s.api.Append(ctx, api.FolderRef(f.ID), apiFlags(options.Flags), options.Time, body, size)
	if err != nil {
		return nil, s.imapErr(err, "append")
	}
	s.invalidateFolders()
	if s.sel != nil && s.sel.folder.ID == f.ID {
		s.sel.force = true
	}
	return &imap.AppendData{UID: imap.UID(res.UID), UIDValidity: res.UIDValidity}, nil
}

// literalReader reads an APPEND literal, moving the connection's read
// deadline on before each read, as chunkWriter does for writes. It keeps the
// first error other than io.EOF, also when the HTTP transport saw it.
type literalReader struct {
	r    io.Reader
	conn net.Conn
	err  error
}

func (l *literalReader) Read(p []byte) (int, error) {
	if l.err != nil {
		return 0, l.err
	}
	_ = l.conn.SetReadDeadline(time.Now().Add(bodyChunkTimeout))
	n, err := l.r.Read(p)
	if err != nil && err != io.EOF {
		l.err = err
	}
	return n, err
}
