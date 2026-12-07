package imapbackend

import (
	"reflect"
	"testing"

	"github.com/emersion/go-imap/v2"
)

func TestResolveSeqSet(t *testing.T) {
	v := view{3, 5, 9, 10, 20}
	cases := []struct {
		set  imap.SeqSet
		want []int
	}{
		{imap.SeqSet{{Start: 1, Stop: 0}}, []int{0, 1, 2, 3, 4}}, // 1:*
		{imap.SeqSet{{Start: 0, Stop: 0}}, []int{4}},             // *
		{imap.SeqSet{{Start: 2, Stop: 3}, {Start: 3, Stop: 4}}, []int{1, 2, 3}},
		{imap.SeqSet{{Start: 4, Stop: 2}}, []int{1, 2, 3}},
		{imap.SeqSet{{Start: 6, Stop: 9}}, nil},
		{imap.SeqSet{{Start: 4, Stop: 9}}, []int{3, 4}},
	}
	for _, c := range cases {
		if got := v.resolve(c.set); !reflect.DeepEqual(got, c.want) && len(got)+len(c.want) > 0 {
			t.Errorf("resolve(%v) = %v, want %v", c.set, got, c.want)
		}
	}
}

func TestResolveUIDSet(t *testing.T) {
	v := view{3, 5, 9, 10, 20}
	cases := []struct {
		set  imap.UIDSet
		want []int
	}{
		{imap.UIDSet{{Start: 1, Stop: 0}}, []int{0, 1, 2, 3, 4}},
		{imap.UIDSet{{Start: 4, Stop: 9}}, []int{1, 2}},
		{imap.UIDSet{{Start: 21, Stop: 0}}, []int{4}}, // 21:* means *:21, the last message
		{imap.UIDSet{{Start: 6, Stop: 8}}, nil},
		{imap.UIDSet{{Start: 10, Stop: 10}, {Start: 3, Stop: 3}}, []int{0, 3}},
	}
	for _, c := range cases {
		if got := v.resolve(c.set); !reflect.DeepEqual(got, c.want) && len(got)+len(c.want) > 0 {
			t.Errorf("resolve(%v) = %v, want %v", c.set, got, c.want)
		}
	}
	if got := (view{}).resolve(imap.SeqSet{{Start: 1, Stop: 0}}); got != nil {
		t.Errorf("empty view resolved to %v", got)
	}
}

func TestViewUIDSet(t *testing.T) {
	v := view{3, 5, 9, 10, 20}
	if got := v.uidSet([]int{0, 1, 2, 4}); got != "3:9,20" {
		t.Errorf("uidSet = %q", got)
	}
}

func TestViewDiff(t *testing.T) {
	v := view{1, 2, 3, 5, 8}
	removed, added := v.diff([]uint32{1, 3, 5, 9, 12})
	if !reflect.DeepEqual(removed, []uint32{2, 8}) {
		t.Errorf("removed = %v", removed)
	}
	if !reflect.DeepEqual(added, []uint32{9, 12}) {
		t.Errorf("added = %v", added)
	}
	removed, added = view{}.diff([]uint32{4, 6})
	if len(removed) != 0 || !reflect.DeepEqual(added, []uint32{4, 6}) {
		t.Errorf("empty view: removed %v, added %v", removed, added)
	}
	if got := v.without([]uint32{2, 8}); !reflect.DeepEqual(got, view{1, 3, 5}) {
		t.Errorf("without = %v", got)
	}
	if v.seqOf(5) != 4 || v.seqOf(4) != 0 {
		t.Error("seqOf is wrong")
	}
}
