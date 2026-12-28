package imapbackend

import (
	"mime"
	"net/mail"
	"strings"
	"time"
	"unicode"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
)

// Search evaluates flag, date, size, sequence, UID and header criteria
// locally over the index entries. TEXT and BODY use the Worker's full-text
// search (word-prefix matching rather than IMAP's substring matching), and
// the results are intersected.
func (s *session) Search(kind imapserver.NumKind, criteria *imap.SearchCriteria, options *imap.SearchOptions) (*imap.SearchData, error) {
	s.waitIdle()
	sel := s.sel
	data := &imap.SearchData{}
	if kind == imapserver.NumKindUID {
		data.All = imap.UIDSet{}
	} else {
		data.All = imap.SeqSet{}
	}
	picks := narrow(sel.view, criteria)
	if len(picks) == 0 {
		return data, nil
	}

	ctx, cancel := s.ctx()
	defer cancel()
	m := &matcher{maxSeq: uint32(len(sel.view)), maxUID: sel.view.max(), fts: map[ftsKey]map[uint32]bool{}}
	ref := api.FolderRef(sel.folder.ID)
	for _, key := range ftsKeys(criteria) {
		q := ftsQuery(key)
		if q == "" {
			continue
		}
		hits := map[uint32]bool{}
		err := s.api.SearchEach(ctx, q, ref, func(page []api.Message) error {
			for _, msg := range page {
				if msg.FolderID == sel.folder.ID {
					hits[msg.UID] = true
				}
			}
			return nil
		})
		if err != nil {
			return nil, s.imapErr(err, "search")
		}
		m.fts[key] = hits
	}

	var fields []string
	if needsHeader(criteria) {
		fields = append(fields, "header")
	}
	if needsSentDate(criteria) {
		// The envelope has the Date header as written.
		fields = append(fields, "envelope")
	}
	var uids []imap.UID
	var seqs []uint32
	var highest int64
	query := api.FetchQuery{Folder: ref, UIDs: sel.view.uidSet(picks), Fields: fields, Limit: 2000}
	if c := criteria.ModSeq; c != nil && c.ModSeq > 1 {
		// MODSEQ n matches n and above.
		query.ChangedSince = apiModseq(c.ModSeq - 1)
	}
	err := s.api.FetchEach(ctx, query, func(page []api.Message) error {
		for i := range page {
			msg := &page[i]
			seq := sel.view.seqOf(msg.UID)
			if seq == 0 {
				continue
			}
			if m.match(criteria, &candidate{seq: seq, msg: msg}) {
				uids = append(uids, imap.UID(msg.UID))
				seqs = append(seqs, seq)
				highest = max(highest, msg.Modseq)
			}
		}
		return nil
	})
	if err != nil {
		return nil, s.imapErr(err, "search")
	}
	data.Count = uint32(len(seqs))
	if len(seqs) == 0 {
		return data, nil
	}
	if anyCriteria(criteria, func(c *imap.SearchCriteria) bool { return c.ModSeq != nil }) {
		// With the MODSEQ key, the answer has the highest modseq it
		// found (RFC 7162 section 3.1.5).
		data.ModSeq = uint64(highest)
	}
	if kind == imapserver.NumKindUID {
		data.All = imap.UIDSetNum(uids...)
		data.Min, data.Max = uint32(uids[0]), uint32(uids[len(uids)-1])
	} else {
		data.All = imap.SeqSetNum(seqs...)
		data.Min, data.Max = seqs[0], seqs[len(seqs)-1]
	}
	return data, nil
}

// narrow applies the top-level sequence and UID sets, so only the messages
// they select are read.
func narrow(v view, c *imap.SearchCriteria) []int {
	picks := make([]int, len(v))
	for i := range picks {
		picks[i] = i
	}
	intersect := func(other []int) {
		keep := make(map[int]bool, len(other))
		for _, p := range other {
			keep[p] = true
		}
		out := picks[:0]
		for _, p := range picks {
			if keep[p] {
				out = append(out, p)
			}
		}
		picks = out
	}
	for _, set := range c.SeqNum {
		intersect(v.resolve(set))
	}
	for _, set := range c.UID {
		intersect(v.resolve(set))
	}
	return picks
}

type ftsKey struct {
	body  bool // BODY; otherwise TEXT
	value string
}

// ftsKeys lists the TEXT and BODY values anywhere in the criteria.
func ftsKeys(c *imap.SearchCriteria) []ftsKey {
	seen := map[ftsKey]bool{}
	var out []ftsKey
	var walk func(c *imap.SearchCriteria)
	walk = func(c *imap.SearchCriteria) {
		for _, v := range c.Body {
			k := ftsKey{true, v}
			if !seen[k] {
				seen[k] = true
				out = append(out, k)
			}
		}
		for _, v := range c.Text {
			k := ftsKey{false, v}
			if !seen[k] {
				seen[k] = true
				out = append(out, k)
			}
		}
		for i := range c.Not {
			walk(&c.Not[i])
		}
		for i := range c.Or {
			walk(&c.Or[i][0])
			walk(&c.Or[i][1])
		}
	}
	walk(c)
	return out
}

// hasWord reports whether a TEXT or BODY value has a letter, a digit or an
// underscore. The Worker's search index keeps words of those and nothing
// else, so a value without one, such as "!!!", is in no index entry.
func hasWord(value string) bool {
	return strings.ContainsFunc(value, func(r rune) bool {
		return unicode.IsLetter(r) || unicode.IsNumber(r) || r == '_'
	})
}

// ftsQuery writes a query for the Worker's search: one word is matched as a
// prefix, several words as a phrase. A lone OR is quoted, because the Worker
// reads it as its operator. It is empty for a value the Worker is not asked
// about: an empty one, which matches every message, and one without a word,
// which matches none (see matchFTS). The Worker would drop such a term and
// answer with the whole folder.
func ftsQuery(k ftsKey) string {
	if !hasWord(k.value) {
		return ""
	}
	v := strings.TrimSpace(strings.ReplaceAll(k.value, `"`, " "))
	if strings.ContainsAny(v, " \t:") || v == "OR" && !k.body {
		v = `"` + v + `"`
	}
	if k.body {
		v = "body:" + v
	}
	return v
}

// summaryHeaders are answered from the index summary without the header.
var summaryHeaders = map[string]bool{"from": true, "to": true, "cc": true, "subject": true}

func needsHeader(c *imap.SearchCriteria) bool {
	return anyCriteria(c, func(c *imap.SearchCriteria) bool {
		for _, h := range c.Header {
			if !summaryHeaders[strings.ToLower(h.Key)] {
				return true
			}
		}
		return false
	})
}

// needsSentDate reports whether SENTBEFORE, SENTON or SENTSINCE is used.
func needsSentDate(c *imap.SearchCriteria) bool {
	return anyCriteria(c, func(c *imap.SearchCriteria) bool {
		return !c.SentSince.IsZero() || !c.SentBefore.IsZero()
	})
}

// anyCriteria reports whether pred holds for c or for criteria inside its
// NOT and OR keys.
func anyCriteria(c *imap.SearchCriteria, pred func(*imap.SearchCriteria) bool) bool {
	if pred(c) {
		return true
	}
	for i := range c.Not {
		if anyCriteria(&c.Not[i], pred) {
			return true
		}
	}
	for i := range c.Or {
		if anyCriteria(&c.Or[i][0], pred) || anyCriteria(&c.Or[i][1], pred) {
			return true
		}
	}
	return false
}

type matcher struct {
	maxSeq uint32
	maxUID uint32
	fts    map[ftsKey]map[uint32]bool
}

type candidate struct {
	seq    uint32
	msg    *api.Message
	fields []headerField
	parsed bool
}

func (m *matcher) match(c *imap.SearchCriteria, cand *candidate) bool {
	msg := cand.msg
	for _, set := range c.SeqNum {
		if !inNumSet(set, cand.seq, m.maxSeq) {
			return false
		}
	}
	for _, set := range c.UID {
		if imap.IsSearchRes(set) || !inNumSet(set, msg.UID, m.maxUID) {
			return false
		}
	}
	received := time.UnixMilli(msg.ReceivedAt)
	if !c.Since.IsZero() && day(received) < day(c.Since) {
		return false
	}
	if !c.Before.IsZero() && day(received) >= day(c.Before) {
		return false
	}
	if !c.SentSince.IsZero() || !c.SentBefore.IsZero() {
		sent := sentDay(msg)
		if !c.SentSince.IsZero() && sent < day(c.SentSince) {
			return false
		}
		if !c.SentBefore.IsZero() && sent >= day(c.SentBefore) {
			return false
		}
	}
	if c.ModSeq != nil && uint64(msg.Modseq) < c.ModSeq.ModSeq {
		// One modseq per message: the entry name and type do not matter.
		return false
	}
	if c.Larger > 0 && msg.Size <= c.Larger {
		return false
	}
	if c.Smaller > 0 && msg.Size >= c.Smaller {
		return false
	}
	for _, f := range c.Flag {
		if isRecent(f) || !hasFlag(msg.Flags, f) {
			return false
		}
	}
	for _, f := range c.NotFlag {
		if !isRecent(f) && hasFlag(msg.Flags, f) {
			return false
		}
	}
	for _, h := range c.Header {
		if !m.matchHeader(h, cand) {
			return false
		}
	}
	for _, v := range c.Body {
		if !m.matchFTS(ftsKey{true, v}, msg.UID) {
			return false
		}
	}
	for _, v := range c.Text {
		if !m.matchFTS(ftsKey{false, v}, msg.UID) {
			return false
		}
	}
	for i := range c.Not {
		if m.match(&c.Not[i], cand) {
			return false
		}
	}
	for i := range c.Or {
		if !m.match(&c.Or[i][0], cand) && !m.match(&c.Or[i][1], cand) {
			return false
		}
	}
	return true
}

func isRecent(f imap.Flag) bool { return strings.EqualFold(string(f), `\Recent`) }

// matchFTS answers a TEXT or BODY key from the Worker's hits. An empty value
// is in every message, as IMAP's substring matching has it. A value without
// a word has no hits, because the Worker was not asked: it matches nothing,
// and NOT of it everything.
func (m *matcher) matchFTS(k ftsKey, uid uint32) bool {
	if strings.TrimSpace(k.value) == "" {
		return true
	}
	return m.fts[k][uid]
}

// day returns a comparable calendar day in UTC.
func day(t time.Time) int { return ownDay(t.UTC()) }

// ownDay returns a comparable calendar day in t's own time zone.
func ownDay(t time.Time) int {
	y, mo, d := t.Date()
	return y*10000 + int(mo)*100 + d
}

// sentDay is the calendar day of the message's Date header as written, which
// SENTBEFORE, SENTON and SENTSINCE compare ("disregarding time and timezone",
// RFC 3501). It needs the envelope; without it, or when the header cannot be
// parsed, it is the UTC day of the date the Worker read from the header, or
// else of the internal date.
func sentDay(msg *api.Message) int {
	if msg.Envelope != nil && msg.Envelope.Date != "" {
		if t, err := mail.ParseDate(msg.Envelope.Date); err == nil {
			return ownDay(t)
		}
	}
	if msg.Date != nil {
		return day(time.UnixMilli(*msg.Date))
	}
	return day(time.UnixMilli(msg.ReceivedAt))
}

// inNumSet checks membership in a sequence or UID set, where "*" (0) is max.
func inNumSet(set imap.NumSet, n, max uint32) bool {
	var ranges [][2]uint32
	switch s := set.(type) {
	case imap.SeqSet:
		for _, r := range s {
			ranges = append(ranges, [2]uint32{r.Start, r.Stop})
		}
	case imap.UIDSet:
		for _, r := range s {
			ranges = append(ranges, [2]uint32{uint32(r.Start), uint32(r.Stop)})
		}
	}
	for _, r := range ranges {
		a, b := star(r[0], max), star(r[1], max)
		if a > b {
			a, b = b, a
		}
		if n >= a && n <= b {
			return true
		}
	}
	return false
}

func containsFold(haystack, needle string) bool {
	return strings.Contains(strings.ToLower(haystack), strings.ToLower(needle))
}

func formatAddresses(list ...api.EmailAddress) string {
	parts := make([]string, 0, len(list))
	for _, a := range list {
		if a.Name != "" {
			parts = append(parts, a.Name+" <"+a.Address+">")
		} else {
			parts = append(parts, a.Address)
		}
	}
	return strings.Join(parts, ", ")
}

func (m *matcher) matchHeader(h imap.SearchCriteriaHeaderField, cand *candidate) bool {
	msg := cand.msg
	switch strings.ToLower(h.Key) {
	case "from":
		if msg.From == nil {
			return false
		}
		return containsFold(formatAddresses(*msg.From), h.Value)
	case "to":
		return len(msg.To) > 0 && containsFold(formatAddresses(msg.To...), h.Value)
	case "cc":
		return len(msg.Cc) > 0 && containsFold(formatAddresses(msg.Cc...), h.Value)
	case "subject":
		return containsFold(msg.Subject, h.Value)
	}
	if !cand.parsed {
		cand.parsed = true
		if msg.Header != nil {
			cand.fields = parseHeader(*msg.Header)
		}
	}
	for _, f := range cand.fields {
		if strings.EqualFold(f.name, h.Key) && (h.Value == "" || containsFold(f.value, h.Value)) {
			return true
		}
	}
	return false
}

type headerField struct {
	name, value string
}

var wordDecoder = &mime.WordDecoder{}

// parseHeader splits a header block into unfolded, decoded fields.
func parseHeader(header string) []headerField {
	var out []headerField
	for _, line := range strings.Split(strings.ReplaceAll(header, "\r\n", "\n"), "\n") {
		if line == "" {
			break
		}
		if (line[0] == ' ' || line[0] == '\t') && len(out) > 0 {
			out[len(out)-1].value += " " + strings.TrimSpace(line)
			continue
		}
		name, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		out = append(out, headerField{strings.TrimSpace(name), strings.TrimSpace(value)})
	}
	for i := range out {
		if decoded, err := wordDecoder.DecodeHeader(out[i].value); err == nil {
			out[i].value = decoded
		}
	}
	return out
}
