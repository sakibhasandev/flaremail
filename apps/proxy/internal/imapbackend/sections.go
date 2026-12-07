package imapbackend

import (
	"bytes"
	"strings"

	"github.com/emersion/go-imap/v2"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
)

// A sectionPlan says where the bytes of a FETCH body section come from.
//
// The index stores every MIME part's header and body offsets in the raw
// message, so any section is one byte range: it is read with an HTTP Range
// request, or taken from the stored header for the message header.
type sectionPlan struct {
	// empty: the section does not exist; the answer is an empty string.
	empty bool
	// fromIndex: the section is the top-level header, which the index holds.
	fromIndex bool
	// start and end (exclusive) of the section in the raw message.
	start, end int64
	// filter keeps or removes header fields (HEADER.FIELDS[.NOT]).
	fields []string
	not    bool
}

func (p sectionPlan) filtered() bool { return len(p.fields) > 0 }

// planSection maps a body section to a byte range of a message of `size`
// bytes whose MIME tree is root.
func planSection(root *api.MimePart, size int64, sec *imap.FetchItemBodySection) sectionPlan {
	plan := sectionPlan{}
	if len(sec.HeaderFields) > 0 {
		plan.fields = sec.HeaderFields
	} else if len(sec.HeaderFieldsNot) > 0 {
		plan.fields, plan.not = sec.HeaderFieldsNot, true
	}
	if len(sec.Part) == 0 {
		switch sec.Specifier {
		case imap.PartSpecifierNone:
			plan.start, plan.end = 0, size
		case imap.PartSpecifierHeader:
			plan.fromIndex = true
			plan.start, plan.end = 0, root.BodyStart
		case imap.PartSpecifierText:
			plan.start, plan.end = root.BodyStart, root.BodyEnd
		default: // MIME needs a part number.
			plan.empty = true
		}
		return plan.clamp(size)
	}
	node := findPart(root, sec.Part)
	if node == nil {
		plan.empty = true
		return plan
	}
	switch sec.Specifier {
	case imap.PartSpecifierNone:
		plan.start, plan.end = node.BodyStart, node.BodyEnd
	case imap.PartSpecifierMIME:
		plan.start, plan.end = node.HeaderStart, node.BodyStart
	case imap.PartSpecifierHeader, imap.PartSpecifierText:
		// HEADER and TEXT after a part number refer to an enclosed message.
		if !isMessagePart(node) || node.Message == nil || node.Message.Structure == nil {
			plan.empty = true
			return plan
		}
		nested := node.Message.Structure
		if sec.Specifier == imap.PartSpecifierHeader {
			plan.start, plan.end = nested.HeaderStart, nested.BodyStart
		} else {
			plan.start, plan.end = nested.BodyStart, nested.BodyEnd
		}
	}
	return plan.clamp(size)
}

func (p sectionPlan) clamp(size int64) sectionPlan {
	p.start = max(0, min(p.start, size))
	p.end = max(p.start, min(p.end, size))
	return p
}

// applyPartial narrows a raw range to a partial fetch <offset.size>.
func applyPartial(start, end int64, partial *imap.SectionPartial) (int64, int64) {
	if partial == nil {
		return start, end
	}
	s := min(start+partial.Offset, end)
	e := end
	if partial.Size >= 0 && s+partial.Size < e {
		e = s + partial.Size
	}
	return s, e
}

// partialBytes narrows bytes to a partial fetch.
func partialBytes(b []byte, partial *imap.SectionPartial) []byte {
	s, e := applyPartial(0, int64(len(b)), partial)
	return b[s:e]
}

func isMessagePart(p *api.MimePart) bool {
	return p.Type == "message" && (p.Subtype == "rfc822" || p.Subtype == "global")
}

// messageChildren returns the parts of a message whose root is root: the
// children of a multipart root, or the root itself as part 1.
func messageChildren(root *api.MimePart) []*api.MimePart {
	if root.Type == "multipart" {
		return root.Parts
	}
	return []*api.MimePart{root}
}

// findPart returns the MIME node that an IMAP part number such as 1.2.3
// names, or nil.
func findPart(root *api.MimePart, path []int) *api.MimePart {
	children := messageChildren(root)
	var node *api.MimePart
	for i, n := range path {
		if n < 1 || n > len(children) {
			return nil
		}
		node = children[n-1]
		if i == len(path)-1 {
			break
		}
		switch {
		case node.Type == "multipart":
			children = node.Parts
		case isMessagePart(node) && node.Message != nil && node.Message.Structure != nil:
			children = messageChildren(node.Message.Structure)
		default:
			return nil
		}
	}
	return node
}

// filterHeader keeps (or, with not, removes) the named fields of a header
// block. The result ends with the blank line that ends a header.
func filterHeader(header []byte, names []string, not bool) []byte {
	want := make(map[string]bool, len(names))
	for _, n := range names {
		want[strings.ToLower(strings.TrimSpace(n))] = true
	}
	var out bytes.Buffer
	keep := false
	for rest := header; len(rest) > 0; {
		line := rest
		if i := bytes.IndexByte(rest, '\n'); i >= 0 {
			line, rest = rest[:i+1], rest[i+1:]
		} else {
			rest = nil
		}
		trimmed := bytes.TrimRight(line, "\r\n")
		if len(trimmed) == 0 {
			break // The blank line that ends the header.
		}
		if line[0] == ' ' || line[0] == '\t' {
			if keep {
				out.Write(line)
			}
			continue
		}
		name := trimmed
		if i := bytes.IndexByte(trimmed, ':'); i >= 0 {
			name = trimmed[:i]
		}
		keep = want[strings.ToLower(strings.TrimSpace(string(name)))] != not
		if keep {
			out.Write(line)
			if !bytes.HasSuffix(line, []byte("\n")) {
				out.WriteString("\r\n")
			}
		}
	}
	out.WriteString("\r\n")
	return out.Bytes()
}
