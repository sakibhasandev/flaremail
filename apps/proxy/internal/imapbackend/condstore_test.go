package imapbackend

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
	"github.com/flaremail/flaremail/apps/proxy/internal/uidset"
)

// fakeMailbox is a Worker for a mailbox with one folder (INBOX, id 1) that
// keeps flags, modseqs and removal records as the real one does: one counter
// for every change, and a live-updates event after each.
type fakeMailbox struct {
	mu      sync.Mutex
	msgs    []*fakeMessage // ascending UID
	removed []fakeRemoval
	modseq  int64
	uidNext uint32
	floor   int64 // the removal records before it are gone
	sockets []*websocket.Conn
}

type fakeMessage struct {
	uid    uint32
	flags  []string
	modseq int64
}

type fakeRemoval struct {
	uid    uint32
	modseq int64
}

// newFakeMailbox holds messages with UIDs 1 to n, each stored with its own
// modseq (UID 1 has modseq 1, and so on).
func newFakeMailbox(n int) *fakeMailbox {
	mb := &fakeMailbox{uidNext: uint32(n) + 1, modseq: int64(n)}
	for i := 1; i <= n; i++ {
		mb.msgs = append(mb.msgs, &fakeMessage{uid: uint32(i), flags: []string{}, modseq: int64(i)})
	}
	return mb
}

// setFlags changes a message's flags, as another client would.
func (mb *fakeMailbox) setFlags(uid uint32, flags ...string) {
	mb.mu.Lock()
	mb.modseq++
	for _, m := range mb.msgs {
		if m.uid == uid {
			m.flags, m.modseq = flags, mb.modseq
		}
	}
	mb.mu.Unlock()
	mb.notify()
}

// remove deletes messages, as another client would.
func (mb *fakeMailbox) remove(uids ...uint32) {
	mb.mu.Lock()
	mb.modseq++
	mb.msgs = slices.DeleteFunc(mb.msgs, func(m *fakeMessage) bool {
		if slices.Contains(uids, m.uid) {
			mb.removed = append(mb.removed, fakeRemoval{m.uid, mb.modseq})
			return true
		}
		return false
	})
	mb.mu.Unlock()
	mb.notify()
}

func (mb *fakeMailbox) notify() {
	mb.mu.Lock()
	ev := fmt.Sprintf(`{"type":"changed","modseq":%d,"folder_ids":[1]}`, mb.modseq)
	sockets := slices.Clone(mb.sockets)
	mb.mu.Unlock()
	for _, c := range sockets {
		_ = c.Write(context.Background(), websocket.MessageText, []byte(ev))
	}
}

func (mb *fakeMailbox) entry(m *fakeMessage) api.Message {
	return api.Message{ID: fmt.Sprintf("msg_%d", m.uid), FolderID: 1, UID: m.uid, Modseq: m.modseq, Flags: slices.Clone(m.flags), Size: 5, To: []api.EmailAddress{}, Cc: []api.EmailAddress{}}
}

// targets returns the messages in a UID set, or all of them for an empty
// one. Call with mb.mu held.
func (mb *fakeMailbox) targets(set string) []*fakeMessage {
	if set == "" {
		return slices.Clone(mb.msgs)
	}
	ranges, _ := uidset.Parse(set)
	var out []*fakeMessage
	for _, m := range mb.msgs {
		if uidset.Contains(ranges, m.uid) {
			out = append(out, m)
		}
	}
	return out
}

func (mb *fakeMailbox) start(t *testing.T) string {
	mux := http.NewServeMux()
	writeJSON := func(w http.ResponseWriter, v any) { _ = json.NewEncoder(w).Encode(v) }
	mux.HandleFunc("POST /v1/sessions", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, api.SessionResponse{Token: "fmp_1", ExpiresAt: time.Now().Add(time.Hour).UnixMilli(), Mailbox: api.Mailbox{ID: "mbx_1"}, Address: "a@example.com"})
	})
	mux.HandleFunc("GET /v1/mailboxes/mbx_1/folders", func(w http.ResponseWriter, r *http.Request) {
		mb.mu.Lock()
		defer mb.mu.Unlock()
		writeJSON(w, api.Page[api.Folder]{Items: []api.Folder{{
			ID: 1, Name: "INBOX", Role: api.RoleInbox, UIDValidity: 1, UIDNext: mb.uidNext,
			Total: uint32(len(mb.msgs)), HighestModseq: mb.modseq, Subscribed: true,
		}}})
	})
	mux.HandleFunc("GET /v1/mailboxes/mbx_1/folders/1/uids", func(w http.ResponseWriter, r *http.Request) {
		mb.mu.Lock()
		defer mb.mu.Unlock()
		var uids []uint32
		for _, m := range mb.msgs {
			uids = append(uids, m.uid)
		}
		fu := api.FolderUIDs{FolderID: 1, UIDValidity: 1, UIDNext: mb.uidNext, HighestModseq: mb.modseq, Total: uint32(len(uids)), UIDs: uidset.Format(uids)}
		if v := r.URL.Query().Get("removed_since"); v != "" {
			since, _ := strconv.ParseInt(v, 10, 64)
			if since >= mb.floor {
				var gone []uint32
				for _, rm := range mb.removed {
					if rm.modseq > since {
						gone = append(gone, rm.uid)
					}
				}
				slices.Sort(gone)
				set := uidset.Format(gone)
				fu.Removed = &set
			}
		}
		writeJSON(w, fu)
	})
	mux.HandleFunc("GET /v1/mailboxes/mbx_1/messages", func(w http.ResponseWriter, r *http.Request) {
		mb.mu.Lock()
		defer mb.mu.Unlock()
		since, _ := strconv.ParseInt(r.URL.Query().Get("changed_since"), 10, 64)
		page := api.Page[api.Message]{Items: []api.Message{}}
		for _, m := range mb.targets(r.URL.Query().Get("uids")) {
			if m.modseq > since {
				page.Items = append(page.Items, mb.entry(m))
			}
		}
		writeJSON(w, page)
	})
	mux.HandleFunc("POST /v1/mailboxes/mbx_1/messages/batch", func(w http.ResponseWriter, r *http.Request) {
		var req api.BatchRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		mb.mu.Lock()
		res := api.BatchResult{Items: []api.BatchItem{}, Modified: []string{}}
		var rows []*fakeMessage
		for _, m := range mb.targets(req.UIDs) {
			if req.UnchangedSince != nil && m.modseq > *req.UnchangedSince {
				res.Modified = append(res.Modified, fmt.Sprintf("msg_%d", m.uid))
			} else if req.Action != api.BatchExpunge || slices.Contains(m.flags, `\Deleted`) {
				rows = append(rows, m)
			}
		}
		changed := len(rows) > 0
		if changed {
			mb.modseq++
		}
		for _, m := range rows {
			if req.Action == api.BatchExpunge {
				mb.removed = append(mb.removed, fakeRemoval{m.uid, mb.modseq})
				mb.msgs = slices.DeleteFunc(mb.msgs, func(x *fakeMessage) bool { return x == m })
				res.Items = append(res.Items, api.BatchItem{ID: fmt.Sprintf("msg_%d", m.uid), FolderID: 1, UID: m.uid, Modseq: mb.modseq})
				continue
			}
			after := applyFakeFlags(m.flags, req.Flags)
			if !slices.Equal(after, m.flags) {
				m.flags, m.modseq = after, mb.modseq
			}
			res.Items = append(res.Items, api.BatchItem{ID: fmt.Sprintf("msg_%d", m.uid), FolderID: 1, UID: m.uid, Modseq: m.modseq, Flags: slices.Clone(m.flags)})
		}
		res.Modseq = mb.modseq
		mb.mu.Unlock()
		writeJSON(w, res)
		if changed {
			mb.notify()
		}
	})
	mux.HandleFunc("GET /v1/mailboxes/mbx_1/events", func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		ctx := context.Background()
		if conn.Write(ctx, websocket.MessageText, []byte(`{"type":"hello"}`)) != nil {
			return
		}
		mb.mu.Lock()
		mb.sockets = append(mb.sockets, conn)
		mb.mu.Unlock()
		for {
			if _, _, err := conn.Read(ctx); err != nil {
				return
			}
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv.URL
}

// applyFakeFlags applies a flag change; the result is sorted.
func applyFakeFlags(flags []string, ch *api.FlagChange) []string {
	out := slices.Clone(flags)
	if ch.Set != nil {
		out = slices.Clone(*ch.Set)
	}
	for _, f := range ch.Add {
		if !slices.Contains(out, f) {
			out = append(out, f)
		}
	}
	out = slices.DeleteFunc(out, func(f string) bool { return slices.Contains(ch.Remove, f) })
	slices.Sort(out)
	return out
}

// cmd sends a command and returns its untagged responses and the tagged one,
// whatever its status.
func (c *imapClient) cmd(tag, command string) (lines []string, done string) {
	c.t.Helper()
	c.send("%s %s", tag, command)
	for {
		l := c.line()
		if strings.HasPrefix(l, tag+" ") {
			return lines, l
		}
		lines = append(lines, l)
	}
}

// until repeats a command until one of its untagged responses is want, for
// changes the session learns about from the live-updates socket.
func (c *imapClient) until(command, want string) []string {
	c.t.Helper()
	for i := 0; ; i++ {
		lines := c.ok(fmt.Sprintf("u%d", i), command)
		if slices.Contains(lines, want) {
			return lines
		}
		if i == 100 {
			c.t.Fatalf("%s: never got %q", command, want)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func wantLines(t *testing.T, command string, got []string, want ...string) {
	t.Helper()
	for _, w := range want {
		if !slices.Contains(got, w) {
			t.Errorf("%s: missing %q in %q", command, w, got)
		}
	}
}

func TestCondStore(t *testing.T) {
	mb := newFakeMailbox(3)
	c := startProxyAt(t, mb.start(t)).dial(t)
	c.ok("l", "LOGIN a@example.com good")
	caps := c.ok("c", "CAPABILITY")
	if len(caps) != 1 || !strings.Contains(caps[0], " CONDSTORE") || !strings.Contains(caps[0], " QRESYNC") {
		t.Fatalf("CAPABILITY: %q", caps)
	}
	wantLines(t, "STATUS", c.ok("st", "STATUS INBOX (MESSAGES HIGHESTMODSEQ)"), "* STATUS INBOX (MESSAGES 3 HIGHESTMODSEQ 3)")
	wantLines(t, "SELECT", c.ok("s", "SELECT INBOX (CONDSTORE)"), "* OK [HIGHESTMODSEQ 3] Highest mod-sequence")

	// Changes from elsewhere come with their MODSEQ and UID.
	mb.setFlags(2, `\Seen`)
	c.until("NOOP", `* 2 FETCH (UID 2 FLAGS (\Seen) MODSEQ (4))`)

	got := c.ok("f", "FETCH 1:* (FLAGS) (CHANGEDSINCE 3)")
	if !slices.Equal(got, []string{`* 2 FETCH (FLAGS (\Seen) MODSEQ (4))`}) {
		t.Errorf("FETCH CHANGEDSINCE: %q", got)
	}
	wantLines(t, "UID FETCH MODSEQ", c.ok("m", "UID FETCH 1:* (MODSEQ)"),
		"* 1 FETCH (UID 1 MODSEQ (1))", "* 2 FETCH (UID 2 MODSEQ (4))", "* 3 FETCH (UID 3 MODSEQ (3))")

	// SEARCH MODSEQ adds the highest modseq found.
	wantLines(t, "SEARCH MODSEQ", c.ok("q", "SEARCH MODSEQ 3"), "* SEARCH 2 3 (MODSEQ 4)")
	wantLines(t, "UID SEARCH MODSEQ", c.ok("q2", `UID SEARCH MODSEQ "/flags/\\seen" all 4`), "* SEARCH 2 (MODSEQ 4)")
	if got := c.ok("q3", "SEARCH MODSEQ 9"); !slices.Equal(got, []string{"* SEARCH"}) {
		t.Errorf("SEARCH MODSEQ with no match: %q", got)
	}

	// STORE reports the new MODSEQ even with .SILENT.
	got = c.ok("x", `STORE 3 +FLAGS.SILENT (\Flagged)`)
	if !slices.Equal(got, []string{"* 3 FETCH (UID 3 MODSEQ (5))"}) {
		t.Errorf("STORE .SILENT: %q", got)
	}
}

func TestConditionalStore(t *testing.T) {
	mb := newFakeMailbox(3)
	c := startProxyAt(t, mb.start(t)).dial(t)
	c.ok("l", "LOGIN a@example.com good")
	c.ok("s", "SELECT INBOX")
	mb.setFlags(2, `\Answered`) // modseq 4, after the client's 3

	// The first CONDSTORE command reports HIGHESTMODSEQ; message 2 fails the
	// test and is reported with its flags.
	lines, done := c.cmd("a", `STORE 1:3 (UNCHANGEDSINCE 3) +FLAGS.SILENT (\Flagged)`)
	if done != "a OK [MODIFIED 2] Conditional STORE failed" {
		t.Errorf("STORE UNCHANGEDSINCE: %q", done)
	}
	if len(lines) == 0 || lines[0] != "* OK [HIGHESTMODSEQ 3] Highest mod-sequence" {
		t.Errorf("STORE UNCHANGEDSINCE: want HIGHESTMODSEQ first, got %q", lines)
	}
	wantLines(t, "STORE UNCHANGEDSINCE", lines,
		"* 1 FETCH (UID 1 MODSEQ (5))", "* 3 FETCH (UID 3 MODSEQ (5))", `* 2 FETCH (UID 2 FLAGS (\Answered) MODSEQ (4))`)

	// UNCHANGEDSINCE 0 fails for every message.
	lines, done = c.cmd("b", `UID STORE 1 (UNCHANGEDSINCE 0) +FLAGS (\Seen)`)
	if done != "b OK [MODIFIED 1] Conditional STORE failed" || !slices.Equal(lines, []string{`* 1 FETCH (UID 1 FLAGS (\Flagged) MODSEQ (5))`}) {
		t.Errorf("STORE UNCHANGEDSINCE 0: %q, %q", lines, done)
	}
}

func TestQResyncSelect(t *testing.T) {
	mb := newFakeMailbox(6)
	mb.remove(2, 3)            // modseq 7
	mb.setFlags(5, `\Flagged`) // modseq 8
	c := startProxyAt(t, mb.start(t)).dial(t)
	c.ok("l", "LOGIN a@example.com good")

	if _, done := c.cmd("s0", "SELECT INBOX (QRESYNC (1 6))"); !strings.HasPrefix(done, "s0 BAD") {
		t.Errorf("QRESYNC before ENABLE: %q", done)
	}
	wantLines(t, "ENABLE", c.ok("e", "ENABLE QRESYNC"), "* ENABLED QRESYNC")

	lines := c.ok("s", "SELECT INBOX (QRESYNC (1 6 1:6))")
	wantLines(t, "SELECT QRESYNC", lines,
		"* 4 EXISTS", "* OK [HIGHESTMODSEQ 8] Highest mod-sequence", "* VANISHED (EARLIER) 2:3", `* 3 FETCH (UID 5 FLAGS (\Flagged) MODSEQ (8))`)
	if v, f := slices.Index(lines, "* VANISHED (EARLIER) 2:3"), slices.Index(lines, `* 3 FETCH (UID 5 FLAGS (\Flagged) MODSEQ (8))`); v > f {
		t.Errorf("VANISHED must come before FETCH: %q", lines)
	}

	// Another UIDVALIDITY: the other parameters are ignored.
	lines = c.ok("s2", "SELECT INBOX (QRESYNC (99 6 1:6))")
	wantLines(t, "SELECT QRESYNC, other UIDVALIDITY", lines, "* OK [CLOSED] Previous mailbox is now closed")
	for _, l := range lines {
		if strings.Contains(l, "VANISHED") || strings.Contains(l, "FETCH") {
			t.Errorf("SELECT QRESYNC, other UIDVALIDITY: unexpected %q", l)
		}
	}

	// The removal records do not reach back: every missing UID is reported.
	mb.mu.Lock()
	mb.floor = 7
	mb.mu.Unlock()
	wantLines(t, "SELECT QRESYNC, old modseq", c.ok("s3", "SELECT INBOX (QRESYNC (1 5))"),
		"* VANISHED (EARLIER) 2:3", `* 3 FETCH (UID 5 FLAGS (\Flagged) MODSEQ (8))`, "* 4 FETCH (UID 6 FLAGS () MODSEQ (6))")
	mb.mu.Lock()
	mb.floor = 0
	mb.mu.Unlock()

	// UID FETCH with VANISHED.
	lines = c.ok("v", "UID FETCH 1:* (FLAGS) (CHANGEDSINCE 6 VANISHED)")
	if !slices.Equal(lines, []string{"* VANISHED (EARLIER) 2:3", `* 3 FETCH (UID 5 FLAGS (\Flagged) MODSEQ (8))`}) {
		t.Errorf("UID FETCH VANISHED: %q", lines)
	}
	if lines := c.ok("v2", "UID FETCH 1:* (FLAGS) (CHANGEDSINCE 7 VANISHED)"); slices.Contains(lines, "* VANISHED (EARLIER) 2:3") {
		t.Errorf("UID FETCH VANISHED after the removal: %q", lines)
	}
	if _, done := c.cmd("v3", "FETCH 1:* (FLAGS) (CHANGEDSINCE 6 VANISHED)"); !strings.HasPrefix(done, "v3 BAD") {
		t.Errorf("FETCH VANISHED: %q", done)
	}
	if _, done := c.cmd("v4", "UID FETCH 1:* (FLAGS) (VANISHED)"); !strings.HasPrefix(done, "v4 BAD") {
		t.Errorf("UID FETCH VANISHED without CHANGEDSINCE: %q", done)
	}
}

func TestQResyncExpunges(t *testing.T) {
	mb := newFakeMailbox(4)
	c := startProxyAt(t, mb.start(t)).dial(t)
	c.ok("l", "LOGIN a@example.com good")
	c.ok("e", "ENABLE QRESYNC")
	c.ok("s", "SELECT INBOX")

	c.ok("d", `UID STORE 2 +FLAGS.SILENT (\Deleted)`) // modseq 5
	lines, done := c.cmd("x", "EXPUNGE")              // modseq 6
	if !slices.Equal(lines, []string{"* VANISHED 2"}) || done != "x OK [HIGHESTMODSEQ 6] EXPUNGE completed" {
		t.Errorf("EXPUNGE: %q, %q", lines, done)
	}

	// Expunges from elsewhere.
	mb.remove(3) // modseq 7
	c.until("NOOP", "* VANISHED 3")

	// FETCH may not report an expunge: it says a HIGHESTMODSEQ below it,
	// and NOOP reports it.
	mb.remove(4) // modseq 8
	c.until("FETCH 1 (FLAGS)", "* OK [HIGHESTMODSEQ 7] Highest mod-sequence")
	wantLines(t, "NOOP", c.ok("n", "NOOP"), "* VANISHED 4")
	if _, done := c.cmd("y", "UID EXPUNGE 1:*"); done != "y OK [HIGHESTMODSEQ 8] UID EXPUNGE completed" {
		t.Errorf("UID EXPUNGE: %q", done)
	}
}
