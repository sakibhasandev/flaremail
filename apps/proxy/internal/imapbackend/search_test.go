package imapbackend

import (
	"net/http"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
)

func ms(t time.Time) int64 { return t.UnixMilli() }

func TestMatcher(t *testing.T) {
	header := "From: Alice <alice@example.com>\r\nBcc: =?utf-8?q?J=C3=B6rg?= <jorg@example.com>\r\nList-Id: <dev.example.com>\r\n\r\n"
	sent := ms(time.Date(2026, 12, 1, 23, 0, 0, 0, time.UTC))
	msg := &api.Message{
		UID:        7,
		Flags:      []string{`\Seen`, "$Work"},
		ReceivedAt: ms(time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)),
		Date:       &sent,
		Size:       5000,
		From:       &api.EmailAddress{Name: "Alice", Address: "alice@example.com"},
		To:         []api.EmailAddress{{Address: "bob@example.com"}},
		Subject:    "Quarterly report",
		Header:     &header,
	}
	m := &matcher{maxSeq: 10, maxUID: 20, fts: map[ftsKey]map[uint32]bool{
		{body: true, value: "budget"}:   {7: true},
		{body: false, value: "nothing"}: {},
	}}
	day := func(y int, mo time.Month, d int) time.Time { return time.Date(y, mo, d, 0, 0, 0, 0, time.UTC) }
	cases := []struct {
		name string
		c    imap.SearchCriteria
		want bool
	}{
		{"all", imap.SearchCriteria{}, true},
		{"seen", imap.SearchCriteria{Flag: []imap.Flag{imap.FlagSeen}}, true},
		{"unseen", imap.SearchCriteria{NotFlag: []imap.Flag{imap.FlagSeen}}, false},
		{"keyword", imap.SearchCriteria{Flag: []imap.Flag{"$work"}}, true},
		{"recent", imap.SearchCriteria{Flag: []imap.Flag{`\Recent`}}, false},
		{"old", imap.SearchCriteria{NotFlag: []imap.Flag{`\Recent`}}, true},
		{"from name", imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{{Key: "From", Value: "alice"}}}, true},
		{"from address", imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{{Key: "From", Value: "@EXAMPLE.com"}}}, true},
		{"to", imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{{Key: "To", Value: "bob"}}}, true},
		{"cc empty", imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{{Key: "Cc", Value: "x"}}}, false},
		{"subject", imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{{Key: "Subject", Value: "REPORT"}}}, true},
		{"bcc decoded", imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{{Key: "Bcc", Value: "jörg"}}}, true},
		{"header present", imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{{Key: "list-id", Value: ""}}}, true},
		{"header missing", imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{{Key: "X-Foo", Value: ""}}}, false},
		{"since same day", imap.SearchCriteria{Since: day(2026, 12, 3)}, true},
		{"since later", imap.SearchCriteria{Since: day(2026, 12, 4)}, false},
		{"before same day", imap.SearchCriteria{Before: day(2026, 12, 3)}, false},
		{"before later", imap.SearchCriteria{Before: day(2026, 12, 4)}, true},
		{"on", imap.SearchCriteria{Since: day(2026, 12, 3), Before: day(2026, 12, 4)}, true},
		{"sentbefore", imap.SearchCriteria{SentBefore: day(2026, 12, 2)}, true},
		{"sentsince", imap.SearchCriteria{SentSince: day(2026, 12, 2)}, false},
		{"larger", imap.SearchCriteria{Larger: 4999}, true},
		{"larger equal", imap.SearchCriteria{Larger: 5000}, false},
		{"smaller", imap.SearchCriteria{Smaller: 5001}, true},
		{"uid", imap.SearchCriteria{UID: []imap.UIDSet{{{Start: 5, Stop: 0}}}}, true},
		{"uid miss", imap.SearchCriteria{UID: []imap.UIDSet{{{Start: 8, Stop: 9}}}}, false},
		{"seq", imap.SearchCriteria{SeqNum: []imap.SeqSet{{{Start: 3, Stop: 3}}}}, true},
		{"seq star", imap.SearchCriteria{SeqNum: []imap.SeqSet{{{Start: 0, Stop: 0}}}}, false},
		{"body fts", imap.SearchCriteria{Body: []string{"budget"}}, true},
		{"text fts miss", imap.SearchCriteria{Text: []string{"nothing"}}, false},
		{"empty text matches", imap.SearchCriteria{Text: []string{""}}, true},
		{"blank body matches", imap.SearchCriteria{Body: []string{"  "}}, true},
		// The index has no entry for a value without a letter or a digit.
		{"text without a word", imap.SearchCriteria{Text: []string{"!!!"}}, false},
		{"body without a word", imap.SearchCriteria{Body: []string{`"€"`}}, false},
		{"not text without a word", imap.SearchCriteria{Not: []imap.SearchCriteria{{Text: []string{"..."}}}}, true},
		{"not", imap.SearchCriteria{Not: []imap.SearchCriteria{{Flag: []imap.Flag{imap.FlagSeen}}}}, false},
		{"or", imap.SearchCriteria{Or: [][2]imap.SearchCriteria{{{Flag: []imap.Flag{imap.FlagDeleted}}, {Larger: 100}}}}, true},
		{"or neither", imap.SearchCriteria{Or: [][2]imap.SearchCriteria{{{Flag: []imap.Flag{imap.FlagDeleted}}, {Larger: 10000}}}}, false},
	}
	for _, c := range cases {
		if got := m.match(&c.c, &candidate{seq: 3, msg: msg}); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

func TestFTSQuery(t *testing.T) {
	cases := map[ftsKey]string{
		{body: true, value: "budget"}:         "body:budget",
		{body: false, value: "budget"}:        "budget",
		{body: true, value: "two words"}:      `body:"two words"`,
		{body: false, value: `say "hi"`}:      `"say  hi"`,
		{body: false, value: "subject:spoof"}: `"subject:spoof"`,
		{body: true, value: "  "}:             "",
		// Nothing the index holds: the Worker is not asked.
		{body: false, value: "!!!"}: "",
		{body: true, value: "€ …"}:  "",
		{body: false, value: `""`}:  "",
		{body: false, value: "c++"}: "c++",
		{body: false, value: "日本"}:  "日本",
		{body: false, value: "_"}:   "_",
		// The Worker reads a bare OR as its operator.
		{body: false, value: "OR"}: `"OR"`,
		{body: true, value: "OR"}:  "body:OR",
	}
	for k, want := range cases {
		if got := ftsQuery(k); got != want {
			t.Errorf("ftsQuery(%+v) = %q, want %q", k, got, want)
		}
	}
}

func TestNeedsHeaderAndKeys(t *testing.T) {
	c := &imap.SearchCriteria{
		Header: []imap.SearchCriteriaHeaderField{{Key: "From", Value: "x"}},
		Text:   []string{"a"},
		Or: [][2]imap.SearchCriteria{{
			{Body: []string{"b"}},
			{Not: []imap.SearchCriteria{{Header: []imap.SearchCriteriaHeaderField{{Key: "Bcc", Value: "y"}}, Text: []string{"a"}}}},
		}},
	}
	if !needsHeader(c) {
		t.Error("BCC inside OR/NOT needs the header")
	}
	if needsHeader(&imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{{Key: "Subject", Value: "x"}}}) {
		t.Error("SUBJECT is answered from the summary")
	}
	if keys := ftsKeys(c); len(keys) != 2 {
		t.Errorf("ftsKeys = %v", keys)
	}
}

func TestNarrow(t *testing.T) {
	v := view{2, 4, 6, 8}
	got := narrow(v, &imap.SearchCriteria{UID: []imap.UIDSet{{{Start: 3, Stop: 0}}}, SeqNum: []imap.SeqSet{{{Start: 1, Stop: 3}}}})
	if len(got) != 2 || got[0] != 1 || got[1] != 2 {
		t.Errorf("narrow = %v", got)
	}
}

// SENTON and friends compare the Date header's own calendar day, not the UTC
// day of the instant it names.
func TestSentDateUsesHeaderDay(t *testing.T) {
	written := "Tue, 1 Dec 2026 23:30:00 -0800 (PST)"
	instant := ms(time.Date(2026, 12, 2, 7, 30, 0, 0, time.UTC))
	day := func(d int) time.Time { return time.Date(2026, 12, d, 0, 0, 0, 0, time.UTC) }
	on := func(d int) *imap.SearchCriteria {
		return &imap.SearchCriteria{SentSince: day(d), SentBefore: day(d + 1)}
	}
	m := &matcher{}
	msg := &api.Message{UID: 1, Date: &instant, Envelope: &api.Envelope{Date: written}}
	if !m.match(on(1), &candidate{msg: msg}) || m.match(on(2), &candidate{msg: msg}) {
		t.Error("SENTON should match 1 Dec, the day the Date header says")
	}
	if !m.match(&imap.SearchCriteria{SentBefore: day(2)}, &candidate{msg: msg}) {
		t.Error("SENTBEFORE 2-Dec should match")
	}
	if m.match(&imap.SearchCriteria{SentSince: day(2)}, &candidate{msg: msg}) {
		t.Error("SENTSINCE 2-Dec should not match")
	}

	// Without the envelope, or with a Date header Go cannot read, the UTC day
	// of the Worker's parsed date is used.
	for _, env := range []*api.Envelope{nil, {Date: "sometime on Tuesday"}} {
		msg := &api.Message{UID: 1, Date: &instant, Envelope: env}
		if !m.match(on(2), &candidate{msg: msg}) {
			t.Errorf("envelope %+v: SENTON should fall back to the UTC day", env)
		}
	}
	// Without a Date header, the internal date.
	if !m.match(on(5), &candidate{msg: &api.Message{ReceivedAt: ms(day(5).Add(time.Hour))}}) {
		t.Error("SENTON should fall back to the internal date")
	}

	nested := &imap.SearchCriteria{Not: []imap.SearchCriteria{{Or: [][2]imap.SearchCriteria{{{Larger: 1}, {SentBefore: day(1)}}}}}}
	if !needsSentDate(nested) || needsSentDate(&imap.SearchCriteria{Since: day(1)}) {
		t.Error("needsSentDate")
	}
}

// The Worker's search drops a term without a letter or a digit and, asked
// about a folder, then answers with every message in it, as the fake Worker
// does for any search. TEXT "!!!" once listed the whole folder that way, and
// NOT TEXT "!!!" nothing.
func TestSearchTextWithoutAWord(t *testing.T) {
	var mu sync.Mutex
	var asked []string
	fw := newFakeWorker()
	fw.messagesHook = func(r *http.Request) {
		if q := r.URL.Query().Get("q"); q != "" {
			mu.Lock()
			asked = append(asked, q)
			mu.Unlock()
		}
	}
	p := startProxy(t, fw)
	c := p.dial(t)
	c.selectInbox(fw)
	cases := []struct{ tag, command, want string }{
		{"a", `UID SEARCH TEXT "!!!"`, "* SEARCH"},
		{"b", `UID SEARCH BODY "..."`, "* SEARCH"},
		{"c", `UID SEARCH NOT TEXT "!!!"`, "* SEARCH 1"},
		{"d", `UID SEARCH OR TEXT "!!!" SEEN`, "* SEARCH 1"},
		{"e", `UID SEARCH TEXT ""`, "* SEARCH 1"},
		{"f", `UID SEARCH TEXT hello`, "* SEARCH 1"},
	}
	for _, tc := range cases {
		if lines := c.ok(tc.tag, tc.command); len(lines) != 1 || lines[0] != tc.want {
			t.Errorf("%s: %q, want %q", tc.command, lines, tc.want)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(asked, []string{"hello"}) {
		t.Errorf("searches that reached the Worker: %q", asked)
	}
}
