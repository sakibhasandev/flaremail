package imapbackend

import (
	"context"
	"math"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
	"github.com/flaremail/flaremail/apps/proxy/internal/uidset"
)

// CONDSTORE and QRESYNC (RFC 7162). The Worker gives every change in a
// mailbox a new modseq, from one counter, and keeps a record of each message
// that left a folder for 30 days. imapserver parses the syntax and writes
// HIGHESTMODSEQ; this file and the commands' own code supply the values.
//
// The rule that keeps a client from losing changes (RFC 7162 section 3.2): a
// client may take the highest MODSEQ it saw as the point it is synchronized
// to. So the selected folder's modseq, which HIGHESTMODSEQ reports, moves on
// only when every change up to it was reported, expunges included; and when
// a command reported MODSEQ values above it, the poll that ends the command
// checks for expunges the client was not told about yet, and if they must
// wait, says HIGHESTMODSEQ with the lower value.

var _ imapserver.SessionCondStore = (*session)(nil)

// condStore reports whether the client enabled CONDSTORE (QRESYNC does too).
func (s *session) condStore() bool {
	return s.conn.EnabledCaps().Has(imap.CapCondStore)
}

// qresync reports whether the client sent ENABLE QRESYNC: expunges are then
// reported with VANISHED.
func (s *session) qresync() bool {
	return s.conn.EnabledCaps().Has(imap.CapQResync)
}

// HighestModSeq is the selected folder's modseq up to which the client was
// told every change.
func (s *session) HighestModSeq() uint64 {
	s.waitIdle()
	if s.sel == nil {
		return 0
	}
	return uint64(s.sel.modseq)
}

// noteReported records the MODSEQ values a command sent the client.
func (sel *selected) noteReported(modseq int64) {
	sel.reported = max(sel.reported, modseq)
}

// apiModseq converts a client's mod-sequence for the API, which takes
// integers a JavaScript number holds exactly. Modseqs never get that high, so
// a larger value means "after every change".
func apiModseq(v uint64) int64 {
	const maxSafe = 1<<53 - 1
	return int64(min(v, maxSafe, math.MaxInt64))
}

// vanishedSince returns the UIDs in set that left the selected folder after
// modseq, for VANISHED (EARLIER). UIDs the client still sees are left out:
// they are reported with VANISHED (or EXPUNGE) at the next sync. When the
// Worker's removal records do not reach back to modseq, every UID in set that
// is not in the folder is reported, which RFC 7162 section 5.1 allows: the
// client ignores the ones it never had.
func (s *session) vanishedSince(ctx context.Context, set imap.UIDSet, modseq uint64) (imap.UIDSet, error) {
	sel := s.sel
	fu, err := s.api.FolderUIDsRemoved(ctx, api.FolderRef(sel.folder.ID), apiModseq(modseq))
	if err != nil || fu.UIDValidity != sel.folder.UIDValidity {
		// A recreated folder ends the session at the next sync.
		return nil, err
	}
	// "*" may stand for the highest UID the folder ever had: the client can
	// know messages above the highest one left.
	top := sel.view.max()
	if fu.UIDNext > 1 {
		top = max(top, fu.UIDNext-1)
	}
	if top == 0 {
		return nil, nil
	}
	var gone []uidset.Range
	if fu.Removed != nil {
		gone, err = uidset.Parse(*fu.Removed)
	} else {
		var current []uidset.Range
		current, err = uidset.Parse(fu.UIDs)
		gone = uidset.Subtract([]uidset.Range{{Start: 1, Stop: top}}, current)
	}
	if err != nil {
		return nil, err
	}
	gone = uidset.Intersect(gone, clampUIDSet(set, top))
	gone = uidset.Subtract(gone, uidset.FromUIDs(sel.view))
	return imapUIDSet(gone), nil
}

// clampUIDSet resolves "*" in a client's UID set to top and leaves out UIDs
// above it.
func clampUIDSet(set imap.UIDSet, top uint32) []uidset.Range {
	var out []uidset.Range
	for _, r := range set {
		a, b := star(uint32(r.Start), top), star(uint32(r.Stop), top)
		if a > b {
			a, b = b, a
		}
		if a > top {
			continue
		}
		out = append(out, uidset.Range{Start: a, Stop: min(b, top)})
	}
	return uidset.Normalize(out)
}

func imapUIDSet(ranges []uidset.Range) imap.UIDSet {
	out := make(imap.UIDSet, len(ranges))
	for i, r := range ranges {
		out[i] = imap.UIDRange{Start: imap.UID(r.Start), Stop: imap.UID(r.Stop)}
	}
	return out
}
