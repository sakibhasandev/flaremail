package imapbackend

import (
	"reflect"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
)

func TestBodyStructure(t *testing.T) {
	lines := int64(3)
	tree := testTree()
	tree.Parts[0].Parts[0].Lines = &lines
	tree.Parts[0].Parts[0].Params = map[string]string{"charset": "utf-8"}
	tree.Parts[1].Message.Envelope = api.Envelope{Subject: "inner", From: []api.EnvelopeAddress{{Address: "inner@example.com"}}}
	tree.Parts = append(tree.Parts, &api.MimePart{
		Type: "application", Subtype: "pdf", Encoding: "base64", Size: 1234,
		Disposition: &api.Disposition{Value: "attachment", Params: map[string]string{"filename": "a.pdf"}},
	})
	bs, ok := bodyStructure(tree).(*imap.BodyStructureMultiPart)
	if !ok || bs.Subtype != "mixed" || len(bs.Children) != 3 || bs.Extended == nil {
		t.Fatalf("root = %#v", bs)
	}
	alt := bs.Children[0].(*imap.BodyStructureMultiPart)
	plain := alt.Children[0].(*imap.BodyStructureSinglePart)
	if plain.Text == nil || plain.Text.NumLines != 3 || plain.Params["charset"] != "utf-8" || plain.Extended == nil {
		t.Errorf("text part = %#v", plain)
	}
	msg := bs.Children[1].(*imap.BodyStructureSinglePart)
	if msg.MessageRFC822 == nil || msg.MessageRFC822.Envelope.Subject != "inner" {
		t.Fatalf("message part = %#v", msg)
	}
	if inner := msg.MessageRFC822.BodyStructure.(*imap.BodyStructureSinglePart); inner.MediaType() != "text/plain" {
		t.Errorf("enclosed body = %s", inner.MediaType())
	}
	pdf := bs.Children[2].(*imap.BodyStructureSinglePart)
	if pdf.Size != 1234 || pdf.Filename() != "a.pdf" || pdf.Disposition().Value != "attachment" {
		t.Errorf("attachment = %#v", pdf)
	}

	// A message/rfc822 part the Worker did not descend into still gets an
	// envelope and a body.
	bare := bodyStructure(&api.MimePart{Type: "message", Subtype: "rfc822"}).(*imap.BodyStructureSinglePart)
	if bare.MessageRFC822 == nil || bare.MessageRFC822.Envelope == nil || bare.MessageRFC822.BodyStructure == nil {
		t.Error("bare message/rfc822 lacks envelope or body")
	}
	// An empty multipart gets one child.
	if mp := bodyStructure(&api.MimePart{Type: "multipart", Subtype: "mixed"}).(*imap.BodyStructureMultiPart); len(mp.Children) != 1 {
		t.Error("empty multipart has no child")
	}
}

func TestEnvelope(t *testing.T) {
	e := envelope(&api.Envelope{
		Date:      "Mon, 7 Dec 2026 10:00:00 +0100 (CET)",
		Subject:   "Hello",
		From:      []api.EnvelopeAddress{{Name: "Alice", Address: "alice@example.com"}},
		To:        []api.EnvelopeAddress{{Name: "Team", Group: []api.EnvelopeAddress{{Address: "b@example.com"}}}, {Address: "nodomain"}},
		InReplyTo: "<a@x> <b@y>",
		MessageID: " <id@example.com> ",
	})
	want := time.Date(2026, 12, 7, 9, 0, 0, 0, time.UTC)
	if !e.Date.Equal(want) {
		t.Errorf("date = %v", e.Date)
	}
	if e.MessageID != "id@example.com" || !reflect.DeepEqual(e.InReplyTo, []string{"a@x", "b@y"}) {
		t.Errorf("ids = %q %v", e.MessageID, e.InReplyTo)
	}
	if !reflect.DeepEqual(e.From, []imap.Address{{Name: "Alice", Mailbox: "alice", Host: "example.com"}}) {
		t.Errorf("from = %v", e.From)
	}
	wantTo := []imap.Address{
		{Mailbox: "Team"},
		{Mailbox: "b", Host: "example.com"},
		{},
		{Mailbox: "nodomain", Host: "MISSING_DOMAIN"},
	}
	if !reflect.DeepEqual(e.To, wantTo) {
		t.Errorf("to = %#v", e.To)
	}
	if !e.To[0].IsGroupStart() || !e.To[2].IsGroupEnd() {
		t.Error("group markers are wrong")
	}
	if !parseDate("not a date").IsZero() || !parseDate("").IsZero() {
		t.Error("bad dates should be zero")
	}
}
