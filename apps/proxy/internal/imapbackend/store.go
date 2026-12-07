package imapbackend

import (
	"context"
	"sort"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
)

func (s *session) Store(w *imapserver.FetchWriter, numSet imap.NumSet, flags *imap.StoreFlags, options *imap.StoreOptions) error {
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
	ctx, cancel := s.ctx()
	defer cancel()
	res, err := s.api.Batch(ctx, api.BatchRequest{
		Action:   api.BatchFlags,
		FolderID: sel.folder.ID,
		UIDs:     sel.view.uidSet(picks),
		Flags:    change,
	})
	if err != nil {
		return s.imapErr(err, "store")
	}
	s.invalidateFolders()
	_, byUID := numSet.(imap.UIDSet)
	for _, item := range res.Items {
		sel.echo[item.UID] = item.Modseq
		if flags.Silent {
			continue
		}
		seq := sel.view.seqOf(item.UID)
		if seq == 0 {
			continue
		}
		rw := w.CreateMessage(seq)
		if byUID {
			rw.WriteUID(imap.UID(item.UID))
		}
		rw.WriteFlags(toIMAPFlags(item.Flags))
		if err := rw.Close(); err != nil {
			return err
		}
	}
	return nil
}

func (s *session) Copy(numSet imap.NumSet, dest string) (*imap.CopyData, error) {
	data, _, err := s.transfer(numSet, dest, api.BatchCopy)
	return data, err
}

func (s *session) Move(w *imapserver.MoveWriter, numSet imap.NumSet, dest string) error {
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
}

// expungeUIDs reports removed messages, highest sequence number first, and
// removes them from the view.
func (s *session) expungeUIDs(w expungeWriter, uids []uint32) error {
	sel := s.sel
	sort.Slice(uids, func(i, j int) bool { return uids[i] < uids[j] })
	for i := len(uids) - 1; i >= 0; i-- {
		if seq := sel.view.seqOf(uids[i]); seq > 0 {
			if err := w.WriteExpunge(seq); err != nil {
				return err
			}
		}
	}
	sel.view = sel.view.without(uids)
	return nil
}

func (s *session) Expunge(w *imapserver.ExpungeWriter, uids *imap.UIDSet) error {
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

func (s *session) Append(mailbox string, r imap.LiteralReader, options *imap.AppendOptions) (*imap.AppendData, error) {
	f, err := s.findFolder(mailbox, true)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	res, err := s.api.Append(ctx, api.FolderRef(f.ID), apiFlags(options.Flags), options.Time, r, r.Size())
	if err != nil {
		return nil, s.imapErr(err, "append")
	}
	s.invalidateFolders()
	if s.sel != nil && s.sel.folder.ID == f.ID {
		s.sel.force = true
	}
	return &imap.AppendData{UID: imap.UID(res.UID), UIDValidity: res.UIDValidity}, nil
}
