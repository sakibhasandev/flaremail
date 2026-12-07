package imapbackend

import (
	"net/mail"
	"regexp"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
)

// bodyStructure converts the index's MIME tree to IMAP's BODYSTRUCTURE.
func bodyStructure(p *api.MimePart) imap.BodyStructure {
	if p.Type == "multipart" {
		children := make([]imap.BodyStructure, 0, len(p.Parts))
		for _, child := range p.Parts {
			children = append(children, bodyStructure(child))
		}
		if len(children) == 0 {
			children = append(children, emptyTextPart())
		}
		return &imap.BodyStructureMultiPart{
			Children: children,
			Subtype:  p.Subtype,
			Extended: &imap.BodyStructureMultiPartExt{
				Params:      p.Params,
				Disposition: disposition(p.Disposition),
				Language:    p.Language,
				Location:    p.Location,
			},
		}
	}
	part := &imap.BodyStructureSinglePart{
		Type:        p.Type,
		Subtype:     p.Subtype,
		Params:      p.Params,
		ID:          p.ID,
		Description: p.Description,
		Encoding:    p.Encoding,
		Size:        clampUint32(p.Size),
		Extended: &imap.BodyStructureSinglePartExt{
			Disposition: disposition(p.Disposition),
			Language:    p.Language,
			Location:    p.Location,
		},
	}
	lines := int64(0)
	if p.Lines != nil {
		lines = *p.Lines
	}
	switch {
	case isMessagePart(p):
		msg := &imap.BodyStructureMessageRFC822{NumLines: lines}
		if p.Message != nil && p.Message.Structure != nil {
			msg.Envelope = envelope(&p.Message.Envelope)
			msg.BodyStructure = bodyStructure(p.Message.Structure)
		} else {
			// The Worker stops parsing very deep messages; IMAP still needs
			// an envelope and a body here.
			msg.Envelope = &imap.Envelope{}
			msg.BodyStructure = emptyTextPart()
		}
		part.MessageRFC822 = msg
	case p.Type == "text":
		part.Text = &imap.BodyStructureText{NumLines: lines}
	}
	return part
}

func emptyTextPart() *imap.BodyStructureSinglePart {
	return &imap.BodyStructureSinglePart{
		Type:     "text",
		Subtype:  "plain",
		Params:   map[string]string{"charset": "us-ascii"},
		Encoding: "7bit",
		Text:     &imap.BodyStructureText{},
		Extended: &imap.BodyStructureSinglePartExt{},
	}
}

func disposition(d *api.Disposition) *imap.BodyStructureDisposition {
	if d == nil || d.Value == "" {
		return nil
	}
	return &imap.BodyStructureDisposition{Value: d.Value, Params: d.Params}
}

func clampUint32(n int64) uint32 {
	if n < 0 {
		return 0
	}
	if n > 1<<32-1 {
		return 1<<32 - 1
	}
	return uint32(n)
}

var messageIDPattern = regexp.MustCompile(`<([^<>\s]+)>`)

// messageIDs extracts message IDs, without angle brackets.
func messageIDs(value string) []string {
	var ids []string
	for _, m := range messageIDPattern.FindAllStringSubmatch(value, -1) {
		ids = append(ids, m[1])
	}
	return ids
}

// envelope converts the index's envelope to IMAP's ENVELOPE.
func envelope(e *api.Envelope) *imap.Envelope {
	out := &imap.Envelope{
		Date:      parseDate(e.Date),
		Subject:   e.Subject,
		From:      addresses(e.From),
		Sender:    addresses(e.Sender),
		ReplyTo:   addresses(e.ReplyTo),
		To:        addresses(e.To),
		Cc:        addresses(e.Cc),
		Bcc:       addresses(e.Bcc),
		InReplyTo: messageIDs(e.InReplyTo),
	}
	if ids := messageIDs(e.MessageID); len(ids) > 0 {
		out.MessageID = ids[0]
	} else {
		out.MessageID = strings.Trim(strings.TrimSpace(e.MessageID), "<>")
	}
	return out
}

// parseDate parses a Date header, ignoring comments. It returns the zero time
// (NIL in the envelope) when the date cannot be read.
func parseDate(value string) time.Time {
	value = strings.TrimSpace(value)
	if value == "" {
		return time.Time{}
	}
	if t, err := mail.ParseDate(value); err == nil {
		return t
	}
	// Remove comments such as "(UTC)" and try again.
	var b strings.Builder
	depth := 0
	for _, r := range value {
		switch {
		case r == '(':
			depth++
		case r == ')' && depth > 0:
			depth--
		case depth == 0:
			b.WriteRune(r)
		}
	}
	if t, err := mail.ParseDate(strings.Join(strings.Fields(b.String()), " ")); err == nil {
		return t
	}
	return time.Time{}
}

// addresses converts an address list. A group becomes a start marker with
// the group name, its members, and an end marker, as RFC 3501 describes.
func addresses(list []api.EnvelopeAddress) []imap.Address {
	if len(list) == 0 {
		return nil
	}
	out := make([]imap.Address, 0, len(list))
	for _, a := range list {
		if a.Group != nil || (a.Address == "" && a.Name != "") {
			out = append(out, imap.Address{Mailbox: a.Name})
			for _, member := range a.Group {
				out = append(out, mailboxAddress(member))
			}
			out = append(out, imap.Address{})
			continue
		}
		out = append(out, mailboxAddress(a))
	}
	return out
}

func mailboxAddress(a api.EnvelopeAddress) imap.Address {
	local, host := a.Address, ""
	if i := strings.LastIndexByte(a.Address, '@'); i >= 0 {
		local, host = a.Address[:i], a.Address[i+1:]
	}
	if host == "" {
		// A NIL host would turn this into a group marker.
		host = "MISSING_DOMAIN"
	}
	if local == "" {
		local = "MISSING_MAILBOX"
	}
	return imap.Address{Name: a.Name, Mailbox: local, Host: host}
}
