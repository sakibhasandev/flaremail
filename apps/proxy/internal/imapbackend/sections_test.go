package imapbackend

import (
	"strings"
	"testing"

	"github.com/emersion/go-imap/v2"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
)

// A message with an alternative part, an attachment and an enclosed message,
// with the offsets the Worker's parser would store.
const testRaw = "From: a@example.com\r\n" +
	"Subject: test\r\n" +
	"Content-Type: multipart/mixed; boundary=\"B1\"\r\n" +
	"\r\n" +
	"--B1\r\n" +
	"Content-Type: multipart/alternative; boundary=\"B2\"\r\n" +
	"\r\n" +
	"--B2\r\n" +
	"Content-Type: text/plain\r\n" +
	"\r\n" +
	"plain body\r\n" +
	"--B2\r\n" +
	"Content-Type: text/html\r\n" +
	"\r\n" +
	"<p>html</p>\r\n" +
	"--B2--\r\n" +
	"\r\n" +
	"--B1\r\n" +
	"Content-Type: message/rfc822\r\n" +
	"\r\n" +
	"From: inner@example.com\r\n" +
	"Subject: inner\r\n" +
	"\r\n" +
	"inner body\r\n" +
	"--B1--\r\n"

func idx(s string) int64 { return int64(strings.Index(testRaw, s)) }

func testTree() *api.MimePart {
	rootBody := idx("--B1\r\nContent-Type: multipart/alternative")
	altHeader := rootBody + int64(len("--B1\r\n"))
	altBody := idx("--B2\r\nContent-Type: text/plain")
	altEnd := idx("--B2--") + int64(len("--B2--\r\n"))
	plainHeader := idx("Content-Type: text/plain")
	plainBody := idx("plain body")
	htmlHeader := idx("Content-Type: text/html")
	htmlBody := idx("<p>html</p>")
	msgHeader := idx("Content-Type: message/rfc822")
	msgBody := idx("From: inner")
	innerBody := idx("inner body")
	end := int64(len(testRaw))
	innerEnd := idx("\r\n--B1--")
	return &api.MimePart{
		Part: "", Type: "multipart", Subtype: "mixed", HeaderStart: 0, BodyStart: rootBody, BodyEnd: end,
		Parts: []*api.MimePart{
			{Part: "1", Type: "multipart", Subtype: "alternative", HeaderStart: altHeader, BodyStart: altBody, BodyEnd: altEnd - 2,
				Parts: []*api.MimePart{
					{Part: "1.1", Type: "text", Subtype: "plain", HeaderStart: plainHeader, BodyStart: plainBody, BodyEnd: plainBody + int64(len("plain body"))},
					{Part: "1.2", Type: "text", Subtype: "html", HeaderStart: htmlHeader, BodyStart: htmlBody, BodyEnd: htmlBody + int64(len("<p>html</p>"))},
				}},
			{Part: "2", Type: "message", Subtype: "rfc822", HeaderStart: msgHeader, BodyStart: msgBody, BodyEnd: innerEnd,
				Message: &api.EmbeddedMessage{Structure: &api.MimePart{
					Part: "2.1", Type: "text", Subtype: "plain", HeaderStart: msgBody, BodyStart: innerBody, BodyEnd: innerEnd,
				}}},
		},
	}
}

func section(spec imap.PartSpecifier, part ...int) *imap.FetchItemBodySection {
	return &imap.FetchItemBodySection{Specifier: spec, Part: part}
}

func TestPlanSection(t *testing.T) {
	root := testTree()
	size := int64(len(testRaw))
	cases := []struct {
		name string
		sec  *imap.FetchItemBodySection
		want string
	}{
		{"whole", section(imap.PartSpecifierNone), testRaw},
		{"header", section(imap.PartSpecifierHeader), testRaw[:idx("--B1")]},
		{"text", section(imap.PartSpecifierText), testRaw[idx("--B1"):]},
		{"1.1", section(imap.PartSpecifierNone, 1, 1), "plain body"},
		{"1.2", section(imap.PartSpecifierNone, 1, 2), "<p>html</p>"},
		{"1.1.MIME", section(imap.PartSpecifierMIME, 1, 1), "Content-Type: text/plain\r\n\r\n"},
		{"2 is the whole enclosed message", section(imap.PartSpecifierNone, 2), "From: inner@example.com\r\nSubject: inner\r\n\r\ninner body"},
		{"2.HEADER", section(imap.PartSpecifierHeader, 2), "From: inner@example.com\r\nSubject: inner\r\n\r\n"},
		{"2.TEXT", section(imap.PartSpecifierText, 2), "inner body"},
		{"2.1 is the enclosed body", section(imap.PartSpecifierNone, 2, 1), "inner body"},
		{"2.MIME", section(imap.PartSpecifierMIME, 2), "Content-Type: message/rfc822\r\n\r\n"},
	}
	for _, c := range cases {
		p := planSection(root, size, c.sec)
		if p.empty {
			t.Errorf("%s: unexpectedly empty", c.name)
			continue
		}
		if got := testRaw[p.start:p.end]; got != c.want {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
	for _, missing := range []*imap.FetchItemBodySection{
		section(imap.PartSpecifierNone, 3),
		section(imap.PartSpecifierNone, 1, 1, 1),
		section(imap.PartSpecifierHeader, 1), // not a message part
		section(imap.PartSpecifierMIME),      // MIME needs a part
		section(imap.PartSpecifierNone, 0),
	} {
		if p := planSection(root, size, missing); !p.empty {
			t.Errorf("%+v: expected an empty section, got %d-%d", missing, p.start, p.end)
		}
	}
	if p := planSection(root, size, section(imap.PartSpecifierHeader)); !p.fromIndex {
		t.Error("the top-level header should come from the index")
	}
}

func TestPlanSectionSinglePart(t *testing.T) {
	raw := "Subject: x\r\n\r\nhello\r\n"
	root := &api.MimePart{Part: "1", Type: "text", Subtype: "plain", HeaderStart: 0, BodyStart: 14, BodyEnd: int64(len(raw))}
	p := planSection(root, int64(len(raw)), section(imap.PartSpecifierNone, 1))
	if got := raw[p.start:p.end]; got != "hello\r\n" {
		t.Errorf("BODY[1] of a single-part message = %q", got)
	}
	if p := planSection(root, int64(len(raw)), section(imap.PartSpecifierNone, 2)); !p.empty {
		t.Error("BODY[2] of a single-part message should be empty")
	}
}

func TestApplyPartial(t *testing.T) {
	cases := []struct {
		start, end   int64
		partial      *imap.SectionPartial
		wantS, wantE int64
	}{
		{10, 100, nil, 10, 100},
		{10, 100, &imap.SectionPartial{Offset: 0, Size: 10}, 10, 20},
		{10, 100, &imap.SectionPartial{Offset: 85, Size: 10}, 95, 100},
		{10, 100, &imap.SectionPartial{Offset: 200, Size: 10}, 100, 100},
	}
	for _, c := range cases {
		s, e := applyPartial(c.start, c.end, c.partial)
		if s != c.wantS || e != c.wantE {
			t.Errorf("applyPartial(%d, %d, %+v) = %d, %d; want %d, %d", c.start, c.end, c.partial, s, e, c.wantS, c.wantE)
		}
	}
	if got := string(partialBytes([]byte("0123456789"), &imap.SectionPartial{Offset: 2, Size: 3})); got != "234" {
		t.Errorf("partialBytes = %q", got)
	}
}

func TestFilterHeader(t *testing.T) {
	header := "From: a@example.com\r\nTo: b@example.com,\r\n c@example.com\r\nSubject: hi\r\nX-Spam: no\r\n\r\n"
	got := string(filterHeader([]byte(header), []string{"to", "SUBJECT"}, false))
	want := "To: b@example.com,\r\n c@example.com\r\nSubject: hi\r\n\r\n"
	if got != want {
		t.Errorf("HEADER.FIELDS = %q, want %q", got, want)
	}
	got = string(filterHeader([]byte(header), []string{"To", "X-Spam"}, true))
	want = "From: a@example.com\r\nSubject: hi\r\n\r\n"
	if got != want {
		t.Errorf("HEADER.FIELDS.NOT = %q, want %q", got, want)
	}
	if got := string(filterHeader([]byte(header), []string{"Message-ID"}, false)); got != "\r\n" {
		t.Errorf("no matching fields = %q", got)
	}
	lf := "From: a\nSubject: b\n\n"
	if got := string(filterHeader([]byte(lf), []string{"subject"}, false)); got != "Subject: b\n\r\n" {
		t.Errorf("LF header = %q", got)
	}
}
