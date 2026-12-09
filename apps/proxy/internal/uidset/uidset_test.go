package uidset

import (
	"reflect"
	"strings"
	"testing"
)

func TestParseAndExpand(t *testing.T) {
	cases := []struct {
		in   string
		want []uint32
	}{
		{"", []uint32{}},
		{"5", []uint32{5}},
		{"1:3,7", []uint32{1, 2, 3, 7}},
		{"3:1", []uint32{1, 2, 3}},
		{"7,1:2,2:3", []uint32{1, 2, 3, 7}},
	}
	for _, c := range cases {
		got, err := Expand(c.in)
		if err != nil {
			t.Fatalf("Expand(%q): %v", c.in, err)
		}
		if len(got) == 0 && len(c.want) == 0 {
			continue
		}
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("Expand(%q) = %v, want %v", c.in, got, c.want)
		}
	}
	for _, bad := range []string{"0", "a", "1:", "1:*", ",", "4294967296"} {
		if _, err := Parse(bad); err == nil {
			t.Errorf("Parse(%q) succeeded", bad)
		}
	}
}

func TestFormat(t *testing.T) {
	if got := Format([]uint32{1, 2, 3, 5, 7, 8}); got != "1:3,5,7:8" {
		t.Errorf("Format = %q", got)
	}
	if got := Format(nil); got != "" {
		t.Errorf("Format(nil) = %q", got)
	}
	if got := FormatRanges([]Range{{1, 1}, {4, 9}}); got != "1,4:9" {
		t.Errorf("FormatRanges = %q", got)
	}
}

func TestNormalizeMergesAdjacent(t *testing.T) {
	got := Normalize([]Range{{5, 6}, {1, 2}, {3, 4}, {10, 10}, {4294967295, 4294967295}})
	want := []Range{{1, 6}, {10, 10}, {4294967295, 4294967295}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("Normalize = %v, want %v", got, want)
	}
}

func TestMembers(t *testing.T) {
	view := []uint32{2, 3, 9, 10, 15, 40}
	got := Members(view, []int{0, 1, 2, 4, 5})
	want := []Range{{2, 9}, {15, 40}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("Members = %v, want %v", got, want)
	}
}

func TestChunks(t *testing.T) {
	var ranges []Range
	for i := uint32(1); i < 2000; i += 2 {
		ranges = append(ranges, Range{i, i})
	}
	chunks := Chunks(ranges, 100)
	var all []string
	for _, c := range chunks {
		if len(c) > 100 {
			t.Fatalf("chunk too long: %d", len(c))
		}
		all = append(all, c)
	}
	joined := strings.Join(all, ",")
	if joined != FormatRanges(ranges) {
		t.Error("chunks do not join back to the full set")
	}
}

func TestContains(t *testing.T) {
	r := []Range{{1, 3}, {7, 7}, {10, 20}}
	for uid, want := range map[uint32]bool{1: true, 3: true, 4: false, 7: true, 8: false, 15: true, 21: false} {
		if Contains(r, uid) != want {
			t.Errorf("Contains(%d) != %v", uid, want)
		}
	}
}

func TestSetOperations(t *testing.T) {
	members := func(ranges []Range) map[uint32]bool {
		m := map[uint32]bool{}
		for _, r := range ranges {
			for u := r.Start; u <= r.Stop; u++ {
				m[u] = true
			}
		}
		return m
	}
	sets := []string{"", "1", "1:5", "3:4", "2,4,6:9", "5:20", "1:3,10:12,15", "9:30", "7,8,9", "20:25"}
	for _, x := range sets {
		for _, y := range sets {
			a, _ := Parse(x)
			b, _ := Parse(y)
			ma, mb := members(a), members(b)
			wantAnd, wantMinus := map[uint32]bool{}, map[uint32]bool{}
			for u := range ma {
				if mb[u] {
					wantAnd[u] = true
				} else {
					wantMinus[u] = true
				}
			}
			and, minus := Intersect(a, b), Subtract(a, b)
			if !reflect.DeepEqual(members(and), wantAnd) || !reflect.DeepEqual(Normalize(and), and) && len(and) > 0 {
				t.Errorf("Intersect(%q, %q) = %v", x, y, and)
			}
			if !reflect.DeepEqual(members(minus), wantMinus) || !reflect.DeepEqual(Normalize(minus), minus) && len(minus) > 0 {
				t.Errorf("Subtract(%q, %q) = %v", x, y, minus)
			}
		}
	}
	if got := FormatRanges(FromUIDs([]uint32{1, 2, 3, 5, 7, 8})); got != "1:3,5,7:8" {
		t.Errorf("FromUIDs = %q", got)
	}
}
