package imapbackend

import (
	"context"
	"errors"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
	"github.com/flaremail/flaremail/apps/proxy/internal/uidset"
)

// selected is the state of the selected folder.
type selected struct {
	folder   api.Folder
	readOnly bool
	view     view
	// modseq is the folder's highest_modseq when the view was last synced
	// with every expunge reported: the client's HIGHESTMODSEQ.
	modseq int64
	// reported is the highest MODSEQ that FETCH or STORE responses sent the
	// client since the last sync (see condstore.go).
	reported int64
	// stamp is the watcher's stamp for the folder at the last sync.
	stamp    uint64
	lastSync time.Time
	// force makes the next poll sync, after this session changed the folder.
	force bool
	// pendingExpunge is set when messages are gone but the client could not
	// be told yet (EXPUNGE is not allowed during FETCH, STORE and SEARCH).
	pendingExpunge bool
	// echo holds the modseq of flag changes this session already reported,
	// so they are not reported again as unsolicited FETCH responses.
	echo map[uint32]int64
}

// fallbackPoll is how often a poll checks the Worker when the live-updates
// socket is down.
const fallbackPoll = time.Second

func (s *session) Select(mailbox string, options *imap.SelectOptions) (*imap.SelectData, error) {
	s.waitIdle()
	f, err := s.findFolder(mailbox, false)
	if err != nil {
		return nil, err
	}
	s.startWatch()
	var stamp uint64
	if s.watch != nil {
		_, stamp = s.watch.Stamp(f.ID)
	}
	ctx, cancel := s.ctx()
	defer cancel()
	fu, err := s.api.FolderUIDs(ctx, api.FolderRef(f.ID))
	if err != nil {
		return nil, s.imapErr(err, "select")
	}
	uids, err := uidset.Expand(fu.UIDs)
	if err != nil {
		return nil, s.imapErr(err, "select")
	}
	sel := &selected{
		folder:   *f,
		readOnly: options.ReadOnly,
		view:     uids,
		modseq:   fu.HighestModseq,
		stamp:    stamp,
		lastSync: time.Now(),
		echo:     map[uint32]int64{},
	}
	sel.folder.UIDValidity = fu.UIDValidity
	s.sel = sel
	data := &imap.SelectData{
		Flags:          mailboxFlags,
		PermanentFlags: permanentFlags,
		NumMessages:    uint32(len(uids)),
		UIDNext:        imap.UID(fu.UIDNext),
		UIDValidity:    fu.UIDValidity,
		HighestModSeq:  uint64(fu.HighestModseq),
		ReadOnly:       options.ReadOnly,
	}
	if options.ReadOnly {
		data.PermanentFlags = []imap.Flag{}
	}
	if fu.FirstUnseenUID != nil {
		data.FirstUnseenSeqNum = sel.view.seqOf(*fu.FirstUnseenUID)
	}
	return data, nil
}

func (s *session) Unselect() error {
	s.waitIdle()
	s.sel = nil
	return nil
}

// updateWriter is the part of imapserver.UpdateWriter that sync uses.
type updateWriter interface {
	WriteExpunge(seqNum uint32) error
	WriteVanished(uids imap.UIDSet) error
	WriteNumMessages(n uint32) error
	WriteMessageFlagsModSeq(seqNum uint32, uid imap.UID, flags []imap.Flag, modSeq uint64) error
}

func (s *session) Poll(w *imapserver.UpdateWriter, allowExpunge bool) error {
	s.waitIdle()
	sel := s.sel
	if sel == nil {
		return nil
	}
	if s.needSync(allowExpunge) {
		if err := s.sync(context.Background(), w, allowExpunge); err != nil {
			return err
		}
	}
	if !allowExpunge && sel.pendingExpunge && s.condStore() {
		// The client may have got MODSEQ values above expunges it was not
		// told about yet: this HIGHESTMODSEQ is below them (RFC 7162
		// section 3.2).
		return w.WriteHighestModSeq(uint64(sel.modseq))
	}
	return nil
}

func (s *session) needSync(allowExpunge bool) bool {
	sel := s.sel
	if sel.force || (allowExpunge && sel.pendingExpunge) {
		return true
	}
	if sel.reported > sel.modseq && !sel.pendingExpunge {
		// Check for expunges older than the MODSEQ values just reported.
		return true
	}
	if s.watch == nil {
		return time.Since(sel.lastSync) > fallbackPoll
	}
	if s.watch.Err() != nil {
		return true // sync ends the session.
	}
	live, stamp := s.watch.Stamp(sel.folder.ID)
	if !live {
		return time.Since(sel.lastSync) > fallbackPoll
	}
	return stamp != sel.stamp
}

var (
	errFolderGone   = errors.New("the selected folder was replaced")
	errLoginRevoked = errors.New("the login is no longer accepted")
)

// sync brings the client's view up to date: EXPUNGE for messages that are
// gone, EXISTS for new ones, and FETCH FLAGS for flag changes. API failures
// are logged and skipped (the next poll tries again), as is a cancelled
// parent context; only write failures are returned, because they end the
// connection.
func (s *session) sync(parent context.Context, w updateWriter, allowExpunge bool) error {
	sel := s.sel
	var stamp uint64
	if s.watch != nil {
		if api.IsUnauthorized(s.watch.Err()) {
			return s.loginRevoked()
		}
		_, stamp = s.watch.Stamp(sel.folder.ID)
	}
	ctx, cancel := context.WithTimeout(parent, callTimeout)
	defer cancel()
	skip := func(err error) error {
		if parent.Err() == nil {
			s.log.Warn("sync failed", "err", err)
		}
		return nil
	}
	ref := api.FolderRef(sel.folder.ID)
	fu, err := s.api.FolderUIDs(ctx, ref)
	if api.Code(err) == "not_found" {
		// The folder was deleted: every message is gone.
		fu, err = &api.FolderUIDs{UIDValidity: sel.folder.UIDValidity, HighestModseq: sel.modseq}, nil
	}
	if api.IsUnauthorized(err) {
		// Renewing the token failed: the app password was revoked or the
		// mailbox suspended. Idling clients would otherwise never notice.
		return s.loginRevoked()
	}
	if err != nil {
		return skip(err)
	}
	if fu.UIDValidity != sel.folder.UIDValidity {
		_ = s.conn.Bye("The folder was recreated, please reconnect")
		return errFolderGone
	}
	current, err := uidset.Expand(fu.UIDs)
	if err != nil {
		return skip(err)
	}
	removed, added := sel.view.diff(current)

	type flagUpdate struct {
		uid    uint32
		flags  []string
		modseq int64
	}
	var updates []flagUpdate
	if fu.HighestModseq > sel.modseq && len(sel.view) > 0 {
		err := s.api.FetchEach(ctx, api.FetchQuery{
			Folder:       ref,
			UIDs:         "1:" + uitoa(sel.view.max()),
			ChangedSince: sel.modseq,
			Limit:        2000,
		}, func(page []api.Message) error {
			for _, m := range page {
				if sel.view.index(m.UID) < 0 {
					continue
				}
				if seen, ok := sel.echo[m.UID]; ok && seen == m.Modseq {
					continue
				}
				updates = append(updates, flagUpdate{m.UID, m.Flags, m.Modseq})
			}
			return nil
		})
		if err != nil {
			return skip(err)
		}
	}

	if len(removed) > 0 {
		if allowExpunge {
			if err := s.writeExpunges(w, removed); err != nil {
				return err
			}
			sel.pendingExpunge = false
		} else {
			sel.pendingExpunge = true
		}
	}
	if len(added) > 0 {
		sel.view = append(sel.view, added...)
		if err := w.WriteNumMessages(uint32(len(sel.view))); err != nil {
			return err
		}
	}
	for _, u := range updates {
		if seq := sel.view.seqOf(u.uid); seq > 0 {
			if err := w.WriteMessageFlagsModSeq(seq, imap.UID(u.uid), toIMAPFlags(u.flags), uint64(u.modseq)); err != nil {
				return err
			}
		}
	}
	// While expunges wait, the modseq stays: HIGHESTMODSEQ must not cover
	// them before the client is told (RFC 7162 section 3.2). The next sync
	// reports the flag changes again, and the echo keeps this session's own.
	if !sel.pendingExpunge {
		sel.modseq = max(sel.modseq, fu.HighestModseq)
		clear(sel.echo)
	}
	sel.reported = 0
	sel.stamp = stamp
	sel.lastSync = time.Now()
	sel.force = false
	return nil
}

// loginRevoked ends a session whose login the Worker no longer accepts.
func (s *session) loginRevoked() error {
	s.log.Info("login no longer valid")
	_ = s.conn.Bye("Your login is no longer valid")
	return errLoginRevoked
}

// Idle waits for changes and reports them until the client sends DONE.
func (s *session) Idle(w *imapserver.UpdateWriter, stop <-chan struct{}) error {
	s.idle.Lock()
	defer s.idle.Unlock()
	select {
	case <-stop:
		// imapserver already moved on (see waitIdle).
		return nil
	default:
	}
	// Nothing to report without a selected folder (Select starts the watcher).
	if s.sel == nil || s.watch == nil {
		<-stop
		return nil
	}
	// A sync in progress is abandoned when the IDLE ends, so that the next
	// command does not wait for it.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		select {
		case <-stop:
			cancel()
		case <-ctx.Done():
		}
	}()
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		if s.needSync(true) {
			if err := s.sync(ctx, w, true); err != nil {
				return err
			}
			if ctx.Err() != nil {
				return nil // Stopped during the sync.
			}
		}
		// Check now and then even with a live socket, in case an event was
		// lost; check often when the socket is down.
		wait := 5 * time.Minute
		if live, _ := s.watch.Stamp(s.sel.folder.ID); !live {
			wait = 15 * time.Second
		}
		timer.Reset(wait)
		select {
		case <-stop:
			return nil
		case <-s.watch.Notify():
		case <-timer.C:
			s.sel.force = true
		}
	}
}
