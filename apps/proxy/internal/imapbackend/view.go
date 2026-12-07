package imapbackend

import (
	"sort"

	"github.com/emersion/go-imap/v2"

	"github.com/flaremail/flaremail/apps/proxy/internal/uidset"
)

// view is what one client sees of the selected folder: its UIDs in ascending
// order. A message's sequence number is its index plus one. The view changes
// only when the client is told (EXISTS and EXPUNGE responses).
type view []uint32

func (v view) max() uint32 {
	if len(v) == 0 {
		return 0
	}
	return v[len(v)-1]
}

// index returns the position of uid, or -1.
func (v view) index(uid uint32) int {
	i := sort.Search(len(v), func(i int) bool { return v[i] >= uid })
	if i < len(v) && v[i] == uid {
		return i
	}
	return -1
}

// seqOf returns uid's sequence number, or 0 when the client does not see it.
func (v view) seqOf(uid uint32) uint32 {
	return uint32(v.index(uid) + 1)
}

// resolve returns the ascending, distinct indexes of the messages that a
// sequence set or UID set selects. "*" is the last message (sequence sets)
// or the largest UID the client sees (UID sets).
func (v view) resolve(numSet imap.NumSet) []int {
	if len(v) == 0 {
		return nil
	}
	var picks []int
	switch set := numSet.(type) {
	case imap.SeqSet:
		n := uint32(len(v))
		for _, r := range set {
			a, b := star(r.Start, n), star(r.Stop, n)
			if a > b {
				a, b = b, a
			}
			if a > n {
				continue
			}
			b = min(b, n)
			for i := a; i <= b; i++ {
				picks = append(picks, int(i-1))
			}
		}
	case imap.UIDSet:
		if imap.IsSearchRes(set) {
			return nil
		}
		top := v.max()
		for _, r := range set {
			a, b := star(uint32(r.Start), top), star(uint32(r.Stop), top)
			if a > b {
				a, b = b, a
			}
			i := sort.Search(len(v), func(i int) bool { return v[i] >= a })
			for ; i < len(v) && v[i] <= b; i++ {
				picks = append(picks, i)
			}
		}
	}
	sort.Ints(picks)
	out := picks[:0]
	for i, p := range picks {
		if i == 0 || p != picks[i-1] {
			out = append(out, p)
		}
	}
	return out
}

func star(n, max uint32) uint32 {
	if n == 0 {
		return max
	}
	return n
}

// uidSet returns the API UID set for picked indexes.
func (v view) uidSet(picks []int) string {
	return uidset.FormatRanges(uidset.Members(v, picks))
}

// diff compares the view with the folder's current UIDs (ascending). It
// returns the UIDs that are gone and the new UIDs above the view's largest.
func (v view) diff(current []uint32) (removed, added []uint32) {
	i, j := 0, 0
	for i < len(v) && j < len(current) {
		switch {
		case v[i] == current[j]:
			i++
			j++
		case v[i] < current[j]:
			removed = append(removed, v[i])
			i++
		default:
			j++ // A UID the client never saw and that is not new: ignore it.
		}
	}
	removed = append(removed, v[i:]...)
	top := v.max()
	for _, uid := range current {
		if uid > top {
			added = append(added, uid)
		}
	}
	return removed, added
}

// without returns the view minus uids (ascending).
func (v view) without(uids []uint32) view {
	if len(uids) == 0 {
		return v
	}
	out := make(view, 0, len(v))
	j := 0
	for _, uid := range v {
		for j < len(uids) && uids[j] < uid {
			j++
		}
		if j < len(uids) && uids[j] == uid {
			continue
		}
		out = append(out, uid)
	}
	return out
}
