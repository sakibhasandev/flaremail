package imapbackend

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
	"github.com/flaremail/flaremail/apps/proxy/internal/uidset"
)

// errBroken means a literal could not be completed; the connection is closed
// because the client and server no longer agree on where responses start.
var errBroken = errors.New("connection closed after a failed body transfer")

// bodyChunkTimeout is how long each chunk of a message body may take to
// reach the client (FETCH) or to come from it (APPEND). imapserver allows
// five minutes for a whole literal, which a large message on a slow link can
// need more than; the deadline moves on with every chunk instead, so only a
// client that stops reading or sending is cut off.
var bodyChunkTimeout = 5 * time.Minute

// bodyChunk is the most written under one deadline.
const bodyChunk = 32 * 1024

func (s *session) Fetch(w *imapserver.FetchWriter, numSet imap.NumSet, options *imap.FetchOptions) error {
	s.waitIdle()
	sel := s.sel
	if uids, ok := numSet.(imap.UIDSet); ok && options.Vanished {
		// Before any FETCH response (RFC 7162 section 3.2.6).
		ctx, cancel := s.ctx()
		gone, err := s.vanishedSince(ctx, uids, options.ChangedSince)
		cancel()
		if err != nil {
			return s.imapErr(err, "fetch")
		}
		if err := w.WriteVanished(gone); err != nil {
			return err
		}
	}
	picks := sel.view.resolve(numSet)
	if len(picks) == 0 {
		return nil
	}
	needHeader := false
	needStructure := options.BodyStructure != nil
	markSeen := false
	for _, sec := range options.BodySection {
		if !sec.Peek {
			markSeen = true
		}
		switch {
		case len(sec.Part) == 0 && sec.Specifier == imap.PartSpecifierHeader:
			needHeader = true
		case len(sec.Part) == 0 && sec.Specifier == imap.PartSpecifierNone:
			// The whole message: only its size is needed.
		default:
			needStructure = true
		}
	}
	if sel.readOnly {
		markSeen = false
	}
	var fields []string
	if needHeader {
		fields = append(fields, "header")
	}
	if needStructure {
		fields = append(fields, "structure")
	}
	if options.Envelope {
		fields = append(fields, "envelope")
	}
	limit := 2000
	if len(fields) > 0 {
		limit = 500
	}

	condStore := s.condStore()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ref := api.FolderRef(sel.folder.ID)
	query := api.FetchQuery{Folder: ref, UIDs: sel.view.uidSet(picks), Fields: fields, Limit: limit}
	if options.ChangedSince > 0 {
		query.ChangedSince = apiModseq(options.ChangedSince)
	}
	err := s.api.FetchEach(ctx, query, func(page []api.Message) error {
		flagsChanged := map[uint32]bool{}
		if markSeen {
			if err := s.markSeen(ctx, page, flagsChanged); err != nil {
				return err
			}
		}
		for i := range page {
			m := &page[i]
			seq := sel.view.seqOf(m.UID)
			if seq == 0 {
				continue
			}
			if err := s.writeMessage(ctx, w, seq, m, options, flagsChanged[m.UID], condStore); err != nil {
				return err
			}
		}
		return nil
	})
	if errors.Is(err, errBroken) {
		return err // The connection is closed.
	}
	return s.imapErr(err, "fetch")
}

// markSeen sets \Seen on the page's messages that lack it, because the
// client fetched a body without PEEK.
func (s *session) markSeen(ctx context.Context, page []api.Message, changed map[uint32]bool) error {
	var unseen []uint32
	for _, m := range page {
		if s.sel.view.index(m.UID) >= 0 && !hasFlag(m.Flags, imap.FlagSeen) {
			unseen = append(unseen, m.UID)
		}
	}
	if len(unseen) == 0 {
		return nil
	}
	res, err := s.api.Batch(ctx, api.BatchRequest{
		Action:   api.BatchFlags,
		FolderID: s.sel.folder.ID,
		UIDs:     uidset.Format(unseen),
		Flags:    &api.FlagChange{Add: []string{string(imap.FlagSeen)}},
	})
	if err != nil {
		return err
	}
	s.invalidateFolders()
	byUID := map[uint32]api.BatchItem{}
	for _, item := range res.Items {
		byUID[item.UID] = item
		s.sel.echo[item.UID] = item.Modseq
	}
	for i := range page {
		if item, ok := byUID[page[i].UID]; ok {
			page[i].Flags = item.Flags
			page[i].Modseq = item.Modseq
			changed[page[i].UID] = true
		}
	}
	return nil
}

// bodyData is the content of one body section, in memory or streamed.
type bodyData struct {
	data   []byte
	stream io.ReadCloser
	size   int64
}

// writeMessage writes one message's FETCH response. flagsChanged means the
// fetch set \Seen; condStore that the client enabled CONDSTORE.
func (s *session) writeMessage(ctx context.Context, w *imapserver.FetchWriter, seq uint32, m *api.Message, options *imap.FetchOptions, flagsChanged, condStore bool) error {
	// Read or open the bodies first, so an API error does not leave a
	// half-written response.
	bodies, err := s.prepareBodies(ctx, m, options.BodySection)
	defer func() {
		for _, b := range bodies {
			if b.stream != nil {
				b.stream.Close()
			}
		}
	}()
	if err != nil {
		if api.Code(err) == "not_found" {
			// Removed since the page was read; it is reported at the next sync.
			return nil
		}
		return err
	}

	// Setting \Seen is reported as a STORE would be: CONDSTORE clients get the
	// UID and MODSEQ with the flags (RFC 7162 section 3.2.4).
	seenChange := flagsChanged && condStore
	rw := w.CreateMessage(seq)
	if options.UID || seenChange {
		rw.WriteUID(imap.UID(m.UID))
	}
	if options.Flags || flagsChanged {
		rw.WriteFlags(toIMAPFlags(m.Flags))
	}
	if options.ModSeq || seenChange {
		rw.WriteModSeq(uint64(m.Modseq))
		s.sel.noteReported(m.Modseq)
	}
	if options.RFC822Size {
		rw.WriteRFC822Size(m.Size)
	}
	if options.InternalDate {
		rw.WriteInternalDate(time.UnixMilli(m.ReceivedAt).UTC())
	}
	if options.Envelope {
		env := &imap.Envelope{}
		if m.Envelope != nil {
			env = envelope(m.Envelope)
		}
		rw.WriteEnvelope(env)
	}
	if options.BodyStructure != nil {
		var bs imap.BodyStructure = emptyTextPart()
		if m.Structure != nil {
			bs = bodyStructure(m.Structure)
		}
		rw.WriteBodyStructure(bs)
	}
	for i, sec := range options.BodySection {
		if err := s.writeBody(rw.WriteBodySection(sec, bodies[i].size), bodies[i]); err != nil {
			s.log.Error("fetch: body transfer failed", "uid", m.UID, "err", err)
			// CreateMessage took imapserver's response lock, which only
			// rw.Close releases; without it the tagged response that follows
			// waits forever and the session is never closed. Close the
			// connection first, so that rw.Close cannot block on it.
			_ = s.conn.NetConn().Close()
			_ = rw.Close()
			return errBroken
		}
	}
	return rw.Close()
}

// writeBody writes one body section into its literal.
func (s *session) writeBody(lw io.WriteCloser, b bodyData) error {
	dst := &chunkWriter{w: lw, conn: s.conn.NetConn()}
	var n int64
	var err error
	if b.stream != nil {
		n, err = io.CopyN(dst, b.stream, b.size)
	} else {
		var k int
		k, err = dst.Write(b.data)
		n = int64(k)
	}
	if err != nil {
		return fmt.Errorf("after %d of %d bytes: %w", n, b.size, err)
	}
	return lw.Close()
}

// chunkWriter writes in chunks of at most bodyChunk bytes, moving the
// connection's write deadline on before each one.
type chunkWriter struct {
	w    io.Writer
	conn net.Conn
}

func (c *chunkWriter) Write(p []byte) (int, error) {
	written := 0
	for len(p) > 0 {
		chunk := p[:min(len(p), bodyChunk)]
		_ = c.conn.SetWriteDeadline(time.Now().Add(bodyChunkTimeout))
		n, err := c.w.Write(chunk)
		written += n
		if err != nil {
			return written, err
		}
		p = p[n:]
	}
	return written, nil
}

// headerOK reports whether the index's header text has the raw header's
// exact bytes. The Worker stores it as text, so invalid UTF-8 is altered.
func headerOK(m *api.Message) bool {
	if m.Header == nil || strings.ContainsRune(*m.Header, '�') {
		return false
	}
	return m.Structure == nil || int64(len(*m.Header)) == m.Structure.BodyStart
}

type rawSpan struct{ start, end int64 }

// prepareBodies works out every requested body section of a message. It
// opens at most one HTTP stream; when several sections need raw bytes it
// reads the span that covers them all once.
func (s *session) prepareBodies(ctx context.Context, m *api.Message, sections []*imap.FetchItemBodySection) ([]bodyData, error) {
	if len(sections) == 0 {
		return nil, nil
	}
	root := m.Structure
	if root == nil {
		if m.Header != nil && !headerOK(m) || m.Header == nil && needsRoot(sections) {
			// Rare: the header text cannot be used as is and its length is
			// unknown. Read the structure for this one message.
			full, err := s.fetchOne(ctx, m.UID, []string{"structure"})
			if err != nil {
				return nil, err
			}
			root = full.Structure
		}
		if root == nil {
			hl := int64(0)
			if m.Header != nil {
				hl = int64(len(*m.Header))
			}
			root = &api.MimePart{Type: "text", Subtype: "plain", BodyStart: hl, BodyEnd: m.Size}
		}
	}

	plans := make([]sectionPlan, len(sections))
	spans := make([]rawSpan, len(sections))
	useIndex := m.Header != nil && headerOK(m)
	var need []int // sections that need raw bytes
	for i, sec := range sections {
		p := planSection(root, m.Size, sec)
		plans[i] = p
		switch {
		case p.empty:
		case p.fromIndex && useIndex:
		case p.filtered():
			spans[i] = rawSpan{p.start, p.end}
			need = append(need, i)
		default:
			a, b := applyPartial(p.start, p.end, sec.Partial)
			spans[i] = rawSpan{a, b}
			if b > a {
				need = append(need, i)
			}
		}
	}

	out := make([]bodyData, len(sections))
	var buf []byte
	var bufStart int64
	switch {
	case len(need) == 1 && !plans[need[0]].filtered():
		i := need[0]
		end := spans[i].end
		if spans[i].start == 0 && end == m.Size {
			end = -1
		}
		rc, err := s.api.Raw(ctx, m.ID, spans[i].start, end)
		if err != nil {
			return out, err
		}
		out[i] = bodyData{stream: rc, size: spans[i].end - spans[i].start}
	case len(need) > 0:
		lo, hi := spans[need[0]].start, spans[need[0]].end
		for _, i := range need[1:] {
			lo, hi = min(lo, spans[i].start), max(hi, spans[i].end)
		}
		end := hi
		if lo == 0 && hi == m.Size {
			end = -1
		}
		rc, err := s.api.Raw(ctx, m.ID, lo, end)
		if err != nil {
			return out, err
		}
		buf, err = io.ReadAll(io.LimitReader(rc, hi-lo))
		rc.Close()
		if err != nil {
			return out, err
		}
		if int64(len(buf)) != hi-lo {
			return out, fmt.Errorf("raw message %s is shorter than its index says", m.ID)
		}
		bufStart = lo
	}

	for i, sec := range sections {
		p := plans[i]
		if out[i].stream != nil {
			continue
		}
		var data []byte
		switch {
		case p.empty:
		case p.fromIndex && useIndex:
			data = []byte(*m.Header)
			if p.filtered() {
				data = filterHeader(data, p.fields, p.not)
			}
			data = partialBytes(data, sec.Partial)
		case p.filtered():
			data = filterHeader(buf[spans[i].start-bufStart:spans[i].end-bufStart], p.fields, p.not)
			data = partialBytes(data, sec.Partial)
		default:
			if spans[i].end > spans[i].start {
				data = buf[spans[i].start-bufStart : spans[i].end-bufStart]
			}
		}
		out[i] = bodyData{data: bytes.Clone(data), size: int64(len(data))}
	}
	return out, nil
}

// needsRoot reports whether any section needs the message's header length.
func needsRoot(sections []*imap.FetchItemBodySection) bool {
	for _, sec := range sections {
		if len(sec.Part) > 0 || sec.Specifier != imap.PartSpecifierNone {
			return true
		}
	}
	return false
}

// fetchOne reads one message's index entry.
func (s *session) fetchOne(ctx context.Context, uid uint32, fields []string) (*api.Message, error) {
	var found *api.Message
	err := s.api.FetchEach(ctx, api.FetchQuery{Folder: api.FolderRef(s.sel.folder.ID), UIDs: uitoa(uid), Fields: fields}, func(page []api.Message) error {
		if len(page) > 0 {
			found = &page[0]
		}
		return nil
	})
	if err == nil && found == nil {
		err = &api.Error{Status: 404, Code: "not_found", Message: "Message not found."}
	}
	return found, err
}
