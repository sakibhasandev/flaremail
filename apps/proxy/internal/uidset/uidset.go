// Package uidset handles the IMAP UID sets that the flaremail API uses, such
// as "1:40,42,50:51". The API never uses "*" in the sets it returns.
package uidset

import (
	"fmt"
	"sort"
	"strconv"
	"strings"
)

// Range is an inclusive range of UIDs.
type Range struct {
	Start, Stop uint32
}

// Parse parses a set such as "1:40,42". An empty string is an empty set.
// "*" is not accepted: the API resolves it, the proxy never sends it.
func Parse(s string) ([]Range, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil, nil
	}
	var out []Range
	for _, piece := range strings.Split(s, ",") {
		a, b, found := strings.Cut(piece, ":")
		start, err := parseNum(a)
		if err != nil {
			return nil, err
		}
		stop := start
		if found {
			if stop, err = parseNum(b); err != nil {
				return nil, err
			}
		}
		if start > stop {
			start, stop = stop, start
		}
		out = append(out, Range{start, stop})
	}
	return Normalize(out), nil
}

func parseNum(s string) (uint32, error) {
	n, err := strconv.ParseUint(strings.TrimSpace(s), 10, 32)
	if err != nil || n == 0 {
		return 0, fmt.Errorf("uidset: invalid number %q", s)
	}
	return uint32(n), nil
}

// Normalize sorts ranges and merges overlapping and adjacent ones.
func Normalize(ranges []Range) []Range {
	if len(ranges) == 0 {
		return nil
	}
	sorted := append([]Range(nil), ranges...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Start < sorted[j].Start })
	out := []Range{sorted[0]}
	for _, r := range sorted[1:] {
		last := &out[len(out)-1]
		if uint64(r.Start) <= uint64(last.Stop)+1 {
			if r.Stop > last.Stop {
				last.Stop = r.Stop
			}
			continue
		}
		out = append(out, r)
	}
	return out
}

// Expand parses a set and lists its UIDs in ascending order.
func Expand(s string) ([]uint32, error) {
	ranges, err := Parse(s)
	if err != nil {
		return nil, err
	}
	n := 0
	for _, r := range ranges {
		n += int(r.Stop-r.Start) + 1
	}
	out := make([]uint32, 0, n)
	for _, r := range ranges {
		for u := uint64(r.Start); u <= uint64(r.Stop); u++ {
			out = append(out, uint32(u))
		}
	}
	return out, nil
}

// Format writes ascending UIDs as a compact set.
func Format(uids []uint32) string {
	var b strings.Builder
	for i := 0; i < len(uids); {
		j := i
		for j+1 < len(uids) && uids[j+1] == uids[j]+1 {
			j++
		}
		writeRange(&b, uids[i], uids[j])
		i = j + 1
	}
	return b.String()
}

// FormatRanges writes ranges as a set.
func FormatRanges(ranges []Range) string {
	var b strings.Builder
	for _, r := range ranges {
		writeRange(&b, r.Start, r.Stop)
	}
	return b.String()
}

func writeRange(b *strings.Builder, start, stop uint32) {
	if b.Len() > 0 {
		b.WriteByte(',')
	}
	b.WriteString(strconv.FormatUint(uint64(start), 10))
	if stop != start {
		b.WriteByte(':')
		b.WriteString(strconv.FormatUint(uint64(stop), 10))
	}
}

// Members turns picked positions of a UID list into ranges. view holds every
// UID a client can see, ascending; picks are ascending indexes into view.
// Runs of adjacent picks become one range from the first UID to the last,
// even when the UIDs between them are not consecutive: the UIDs that are
// missing from view no longer exist, so the range selects the same messages
// and is much shorter.
func Members(view []uint32, picks []int) []Range {
	var out []Range
	for i := 0; i < len(picks); {
		j := i
		for j+1 < len(picks) && picks[j+1] == picks[j]+1 {
			j++
		}
		out = append(out, Range{view[picks[i]], view[picks[j]]})
		i = j + 1
	}
	return out
}

// Chunks splits ranges into sets of at most maxLen characters each, so that
// a long set fits in a URL.
func Chunks(ranges []Range, maxLen int) []string {
	var out []string
	var b strings.Builder
	for _, r := range ranges {
		var piece strings.Builder
		writeRange(&piece, r.Start, r.Stop)
		if b.Len() > 0 && b.Len()+1+piece.Len() > maxLen {
			out = append(out, b.String())
			b.Reset()
		}
		if b.Len() > 0 {
			b.WriteByte(',')
		}
		b.WriteString(piece.String())
	}
	if b.Len() > 0 {
		out = append(out, b.String())
	}
	return out
}

// Contains reports whether uid is in ranges, which must be normalized.
func Contains(ranges []Range, uid uint32) bool {
	i := sort.Search(len(ranges), func(i int) bool { return ranges[i].Stop >= uid })
	return i < len(ranges) && ranges[i].Start <= uid
}

// FromUIDs returns the ranges of ascending, distinct UIDs.
func FromUIDs(uids []uint32) []Range {
	var out []Range
	for _, uid := range uids {
		if n := len(out); n > 0 && out[n-1].Stop+1 == uid {
			out[n-1].Stop = uid
		} else {
			out = append(out, Range{uid, uid})
		}
	}
	return out
}

// Intersect returns the UIDs in both a and b, which must be normalized.
func Intersect(a, b []Range) []Range {
	var out []Range
	for i, j := 0, 0; i < len(a) && j < len(b); {
		start, stop := max(a[i].Start, b[j].Start), min(a[i].Stop, b[j].Stop)
		if start <= stop {
			out = append(out, Range{start, stop})
		}
		if a[i].Stop < b[j].Stop {
			i++
		} else {
			j++
		}
	}
	return out
}

// Subtract returns the UIDs in a that are not in b; both must be normalized.
func Subtract(a, b []Range) []Range {
	var out []Range
	j := 0
	for _, r := range a {
		for j < len(b) && b[j].Stop < r.Start {
			j++
		}
		start := r.Start
		k := j
		for ; k < len(b) && b[k].Start <= r.Stop; k++ {
			if b[k].Start > start {
				out = append(out, Range{start, b[k].Start - 1})
			}
			if b[k].Stop >= r.Stop {
				start = 0 // Nothing of r is left.
				break
			}
			start = b[k].Stop + 1
		}
		if start != 0 && start <= r.Stop {
			out = append(out, Range{start, r.Stop})
		}
	}
	return out
}
