package imapbackend

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
	"github.com/flaremail/flaremail/apps/proxy/internal/testcert"
)

// fakeWorker serves the API routes an IMAP session uses, for a mailbox with
// one folder (INBOX, id 1) holding one message (UID 1). Set its fields
// before start.
type fakeWorker struct {
	size  int64            // message 1's size in the index
	raw   http.HandlerFunc // message 1's raw bytes
	flags string           // message 1's flags, as JSON
	// uidsHook runs before each answer to GET .../folders/1/uids.
	uidsHook func(r *http.Request)
	// messagesHook runs before each answer to GET .../messages, which lists
	// and searches.
	messagesHook func(r *http.Request)

	revoked  atomic.Bool // logins and tokens are refused
	logins   atomic.Int32
	appended chan []byte
	// sockets receives each live-updates socket once it said hello;
	// socketsClosed receives when one closes.
	sockets       chan *websocket.Conn
	socketsClosed chan struct{}
}

func newFakeWorker() *fakeWorker {
	return &fakeWorker{
		size:          5,
		raw:           func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "hello") },
		flags:         `["\\Seen"]`,
		appended:      make(chan []byte, 8),
		sockets:       make(chan *websocket.Conn, 8),
		socketsClosed: make(chan struct{}, 8),
	}
}

func (fw *fakeWorker) start(t *testing.T) string {
	mux := http.NewServeMux()
	jsonError := func(w http.ResponseWriter, status int, code string) {
		w.WriteHeader(status)
		fmt.Fprintf(w, `{"error":{"code":%q,"message":"refused"}}`, code)
	}
	mux.HandleFunc("POST /v1/sessions", func(w http.ResponseWriter, r *http.Request) {
		n := fw.logins.Add(1)
		if fw.revoked.Load() {
			jsonError(w, 401, "unauthorized")
			return
		}
		_ = json.NewEncoder(w).Encode(api.SessionResponse{
			Token:     fmt.Sprintf("fmp_%d", n),
			ExpiresAt: time.Now().Add(time.Hour).UnixMilli(),
			Mailbox:   api.Mailbox{ID: "mbx_1"},
			Address:   "a@example.com",
		})
	})
	mailbox := http.NewServeMux()
	mailbox.HandleFunc("GET /v1/mailboxes/mbx_1/folders", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"items":[{"id":1,"name":"INBOX","role":"inbox","uid_validity":1,"uid_next":2,"total":1,"unseen":0,"size":5,"highest_modseq":1,"subscribed":true}],"next_cursor":null}`)
	})
	mailbox.HandleFunc("GET /v1/mailboxes/mbx_1/folders/1/uids", func(w http.ResponseWriter, r *http.Request) {
		if fw.uidsHook != nil {
			fw.uidsHook(r)
		}
		fmt.Fprint(w, `{"folder_id":1,"uid_validity":1,"uid_next":2,"highest_modseq":1,"total":1,"unseen":0,"first_unseen_uid":null,"uids":"1"}`)
	})
	mailbox.HandleFunc("GET /v1/mailboxes/mbx_1/messages", func(w http.ResponseWriter, r *http.Request) {
		if fw.messagesHook != nil {
			fw.messagesHook(r)
		}
		fmt.Fprintf(w, `{"items":[{"id":"msg_1","folder_id":1,"uid":1,"modseq":1,"flags":%s,"received_at":0,"date":null,"size":%d,"message_id":"","from":null,"to":[],"cc":[],"subject":""}],"next_cursor":null}`, fw.flags, fw.size)
	})
	mailbox.HandleFunc("GET /v1/mailboxes/mbx_1/messages/msg_1/raw", func(w http.ResponseWriter, r *http.Request) { fw.raw(w, r) })
	mailbox.HandleFunc("POST /v1/mailboxes/mbx_1/messages", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		fw.appended <- body
		fmt.Fprint(w, `{"id":"msg_2","folder_id":1,"uid":2,"uid_validity":1,"modseq":2}`)
	})
	// Flag changes answer with message 1's flags as they are.
	mailbox.HandleFunc("POST /v1/mailboxes/mbx_1/messages/batch", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"items":[{"id":"msg_1","folder_id":1,"uid":1,"modseq":2,"flags":%s,"new_id":null,"new_uid":null}],"modified":[],"dest_uid_validity":null,"modseq":2}`, fw.flags)
	})
	mailbox.HandleFunc("GET /v1/mailboxes/mbx_1/events", func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		ctx := context.Background()
		if conn.Write(ctx, websocket.MessageText, []byte(`{"type":"hello"}`)) != nil {
			return
		}
		fw.sockets <- conn
		for {
			if _, _, err := conn.Read(ctx); err != nil {
				fw.socketsClosed <- struct{}{}
				return
			}
		}
	})
	mux.HandleFunc("/v1/mailboxes/", func(w http.ResponseWriter, r *http.Request) {
		if fw.revoked.Load() {
			jsonError(w, 401, "unauthorized")
			return
		}
		mailbox.ServeHTTP(w, r)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv.URL
}

// socket waits for the session's live-updates socket.
func (fw *fakeWorker) socket(t *testing.T) *websocket.Conn {
	t.Helper()
	select {
	case c := <-fw.sockets:
		return c
	case <-time.After(5 * time.Second):
		t.Fatal("the session did not open its live-updates socket")
		return nil
	}
}

// waitSessionClosed waits until a live-updates socket closes, which
// session.Close does.
func (fw *fakeWorker) waitSessionClosed(t *testing.T, within time.Duration) {
	t.Helper()
	select {
	case <-fw.socketsClosed:
	case <-time.After(within):
		t.Fatal("the session was not closed: its live-updates socket is still open")
	}
}

// syncBuffer collects log output from several goroutines.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type proxy struct {
	addr   string
	client *tls.Config
	logs   *syncBuffer
}

// startProxy runs the IMAP server against fw on an implicit-TLS listener.
func startProxy(t *testing.T, fw *fakeWorker) *proxy {
	t.Helper()
	return startProxyAt(t, fw.start(t))
}

// startProxyAt runs the IMAP server against the Worker at workerURL.
func startProxyAt(t *testing.T, workerURL string) *proxy {
	t.Helper()
	client, err := api.NewClient(workerURL)
	if err != nil {
		t.Fatal(err)
	}
	serverTLS, clientTLS := testcert.Configs(t)
	logs := &syncBuffer{}
	srv := (&Backend{API: client, Log: slog.New(slog.NewTextHandler(logs, nil))}).NewServer()
	ln, err := tls.Listen("tcp", "127.0.0.1:0", serverTLS)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return &proxy{addr: ln.Addr().String(), client: clientTLS, logs: logs}
}

type imapClient struct {
	t    *testing.T
	conn *tls.Conn
	r    *bufio.Reader
}

func (p *proxy) dial(t *testing.T) *imapClient {
	t.Helper()
	conn, err := tls.Dial("tcp", p.addr, p.client)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
	c := &imapClient{t: t, conn: conn, r: bufio.NewReader(conn)}
	if greeting := c.line(); !strings.HasPrefix(greeting, "* OK") {
		t.Fatalf("greeting: %q", greeting)
	}
	return c
}

func (c *imapClient) line() string {
	c.t.Helper()
	l, err := c.r.ReadString('\n')
	if err != nil {
		c.t.Fatalf("reading: %v (after %q)", err, l)
	}
	return strings.TrimRight(l, "\r\n")
}

func (c *imapClient) send(format string, args ...any) {
	c.t.Helper()
	if _, err := fmt.Fprintf(c.conn, format+"\r\n", args...); err != nil {
		c.t.Fatal(err)
	}
}

// ok sends a command and returns its untagged responses; it fails the test
// unless the command completes with OK.
func (c *imapClient) ok(tag, command string) []string {
	c.t.Helper()
	c.send("%s %s", tag, command)
	var lines []string
	for {
		l := c.line()
		if strings.HasPrefix(l, tag+" ") {
			if !strings.HasPrefix(l, tag+" OK") {
				c.t.Fatalf("%s: %s", command, l)
			}
			return lines
		}
		lines = append(lines, l)
	}
}

// selectInbox logs in and selects INBOX, and returns the session's
// live-updates socket.
func (c *imapClient) selectInbox(fw *fakeWorker) *websocket.Conn {
	c.t.Helper()
	c.ok("l", "LOGIN a@example.com good")
	c.ok("s", "SELECT INBOX")
	return fw.socket(c.t)
}

// waitClosed reads until the server closes the connection.
func (c *imapClient) waitClosed() {
	c.t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var ne net.Error
	if _, err := io.Copy(io.Discard, c.r); errors.As(err, &ne) && ne.Timeout() {
		c.t.Fatal("the server did not close the connection")
	}
}

// A FETCH whose body cannot be completed (here, R2 has fewer bytes than the
// index says) leaves imapserver's response lock held unless every error path
// releases it; the tagged response then waits forever and the session is
// never closed.
func TestFetchBrokenBodyEndsSession(t *testing.T) {
	fw := newFakeWorker()
	fw.size = 1000
	fw.raw = func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "Subject: short\r\n\r\nThe index says this message is longer.\r\n")
	}
	p := startProxy(t, fw)
	c := p.dial(t)
	c.selectInbox(fw)
	c.send("f FETCH 1 BODY.PEEK[]")
	c.waitClosed()
	fw.waitSessionClosed(t, 5*time.Second)
}

// bigBody serves size bytes of text lines.
func bigBody(size int) http.HandlerFunc {
	line := strings.Repeat("x", 78) + "\r\n"
	body := []byte(strings.Repeat(line, size/len(line)+1)[:size])
	return func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(body) }
}

func TestFetchClientGoneEndsSession(t *testing.T) {
	fw := newFakeWorker()
	fw.size = 16 << 20
	fw.raw = bigBody(int(fw.size))
	p := startProxy(t, fw)
	c := p.dial(t)
	c.selectInbox(fw)
	c.send("f FETCH 1 BODY.PEEK[]")
	c.line()
	c.conn.Close()
	fw.waitSessionClosed(t, 5*time.Second)
}

// The write deadline moves on with each chunk of a body: a client that reads
// slowly but steadily gets all of it, however long that takes, and one that
// stops reading is cut off.
func TestFetchBodyDeadlineFollowsProgress(t *testing.T) {
	defer func(d time.Duration) { bodyChunkTimeout = d }(bodyChunkTimeout)
	bodyChunkTimeout = 300 * time.Millisecond

	fw := newFakeWorker()
	fw.size = 16 << 20
	fw.raw = bigBody(int(fw.size))
	p := startProxy(t, fw)

	slow := p.dial(t)
	slow.selectInbox(fw)
	slow.send("f FETCH 1 BODY.PEEK[]")
	if l := slow.line(); !strings.HasPrefix(l, "* 1 FETCH (BODY[] {16777216}") {
		t.Fatalf("FETCH: %q", l)
	}
	start := time.Now()
	buf := make([]byte, 256<<10)
	for left := int(fw.size); left > 0; {
		n, err := io.ReadFull(slow.r, buf[:min(len(buf), left)])
		if err != nil {
			t.Fatalf("after %d bytes: %v", int(fw.size)-left, err)
		}
		left -= n
		time.Sleep(10 * time.Millisecond)
	}
	if d := time.Since(start); d < bodyChunkTimeout {
		t.Fatalf("the transfer took %v, too fast to test the deadline", d)
	}
	if l := slow.line(); l != ")" {
		t.Fatalf("after the body: %q", l)
	}
	if l := slow.line(); !strings.HasPrefix(l, "f OK") {
		t.Fatalf("FETCH status: %q", l)
	}
	slow.ok("o", "LOGOUT")
	fw.waitSessionClosed(t, 5*time.Second)

	stalled := p.dial(t)
	stalled.selectInbox(fw)
	stalled.send("f FETCH 1 BODY.PEEK[]")
	fw.waitSessionClosed(t, 5*time.Second)
}

// imapserver refuses an APPEND over the limit without reading its literal.
// Were LITERAL+ advertised, a mail app could send that literal at once and
// its bytes would run as commands. Without it, the literal is synchronizing
// and the refusal comes before any of it is sent.
func TestAppendLiterals(t *testing.T) {
	fw := newFakeWorker()
	p := startProxy(t, fw)
	c := p.dial(t)
	c.ok("l", "LOGIN a@example.com good")
	caps := strings.Join(c.ok("c", "CAPABILITY"), " ")

	// A message over the limit, with a line that looks like a command, sent
	// the way a mail app would given the capabilities.
	line := strings.Repeat("x", 998) + "\r\n"
	big := "Subject: big\r\n\r\nx1 DELETE Archive\r\n" + strings.Repeat(line, MaxMessageBytes/len(line)+1)
	if strings.Contains(caps, "LITERAL+") {
		c.send("a1 APPEND INBOX {%d+}", len(big))
		go func() { _, _ = io.WriteString(c.conn, big+"\r\nn NOOP\r\n") }()
	} else {
		c.send("a1 APPEND INBOX {%d}", len(big))
	}
	if l := c.line(); !strings.HasPrefix(l, "a1 NO [TOOBIG]") {
		t.Fatalf("oversized APPEND: %q", l)
	}
	if !strings.Contains(caps, "LITERAL+") {
		c.send("n NOOP")
	}
	for l := c.line(); !strings.HasPrefix(l, "n "); l = c.line() {
		if strings.HasPrefix(l, "x1 ") {
			t.Fatalf("the message text ran as a command: %q", l)
		}
	}
	if !strings.Contains(caps, " LITERAL-") || strings.Contains(caps, "LITERAL+") {
		t.Fatalf("capabilities: %s", caps)
	}
	if !strings.Contains(caps, fmt.Sprintf("APPENDLIMIT=%d", MaxMessageBytes)) {
		t.Fatalf("capabilities: %s", caps)
	}

	// Small literals may still be non-synchronizing (LITERAL-).
	msg := "Subject: hi\r\n\r\nx1 DELETE Archive\r\n"
	c.send("a2 APPEND INBOX {%d+}\r\n%s", len(msg), msg)
	if l := c.line(); !strings.HasPrefix(l, "a2 OK [APPENDUID 1 2]") {
		t.Fatalf("APPEND: %q", l)
	}
	if got := string(<-fw.appended); got != msg {
		t.Fatalf("appended %q", got)
	}
	c.ok("n2", "NOOP")
}

// sendLiteral sends an APPEND with a synchronizing literal of size bytes and
// waits for the go-ahead.
func (c *imapClient) sendLiteral(tag, mailbox string, size int) {
	c.t.Helper()
	c.send("%s APPEND %s {%d}", tag, mailbox, size)
	if l := c.line(); !strings.HasPrefix(l, "+") {
		c.t.Fatalf("APPEND %s: %q", mailbox, l)
	}
}

// writeSlowly sends msg in 32 KiB pieces with a pause after each.
func (c *imapClient) writeSlowly(msg string, pause time.Duration) {
	c.t.Helper()
	for len(msg) > 0 {
		n := min(len(msg), 32<<10)
		if _, err := io.WriteString(c.conn, msg[:n]); err != nil {
			c.t.Fatal(err)
		}
		msg = msg[n:]
		time.Sleep(pause)
	}
}

// The read deadline moves on with each chunk of an APPEND literal: a mail app
// uploading slowly but steadily gets its message stored, however long that
// takes, and one that stops sending is cut off.
func TestAppendDeadlineFollowsProgress(t *testing.T) {
	defer func(d time.Duration) { bodyChunkTimeout = d }(bodyChunkTimeout)
	bodyChunkTimeout = 300 * time.Millisecond

	fw := newFakeWorker()
	p := startProxy(t, fw)
	line := strings.Repeat("x", 78) + "\r\n"
	msg := "Subject: big\r\n\r\n" + strings.Repeat(line, (1<<20)/len(line))

	slow := p.dial(t)
	slow.selectInbox(fw)
	slow.sendLiteral("a", "INBOX", len(msg))
	start := time.Now()
	slow.writeSlowly(msg, 20*time.Millisecond)
	if d := time.Since(start); d < bodyChunkTimeout {
		t.Fatalf("the upload took %v, too fast to test the deadline", d)
	}
	slow.send("")
	l := slow.line()
	for strings.HasPrefix(l, "* ") {
		l = slow.line()
	}
	if !strings.HasPrefix(l, "a OK [APPENDUID 1 2]") {
		t.Fatalf("slow APPEND: %q", l)
	}
	select {
	case got := <-fw.appended:
		if string(got) != msg {
			t.Fatalf("stored %d bytes of %d", len(got), len(msg))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("nothing stored")
	}

	// To a folder that does not exist: the literal, already on its way, is
	// read and dropped, and the session goes on.
	slow.sendLiteral("m", "Nope", len(msg))
	slow.writeSlowly(msg, 20*time.Millisecond)
	slow.send("")
	if l := slow.line(); !strings.HasPrefix(l, "m NO [TRYCREATE]") {
		t.Fatalf("APPEND to a missing folder: %q", l)
	}
	slow.ok("n", "NOOP")
	slow.ok("o", "LOGOUT")
	fw.waitSessionClosed(t, 5*time.Second)

	stalled := p.dial(t)
	stalled.selectInbox(fw)
	stalled.sendLiteral("b", "INBOX", len(msg))
	stalled.writeSlowly(msg[:len(msg)/2], 0)
	stalled.waitClosed()
	fw.waitSessionClosed(t, 5*time.Second)
}

// When a client disconnects during IDLE, imapserver goes on to Poll and
// Close without waiting for Idle. Idle must stop its sync and let go of the
// session first; the race detector catches the overlap.
func TestIdleEndsBeforeTeardown(t *testing.T) {
	fw := newFakeWorker()
	var block atomic.Bool
	blocked := make(chan struct{})
	cancelled := make(chan bool, 1)
	fw.uidsHook = func(r *http.Request) {
		if !block.CompareAndSwap(true, false) {
			return
		}
		close(blocked)
		select {
		case <-r.Context().Done():
			cancelled <- true
		case <-time.After(2 * time.Second):
			cancelled <- false
		}
	}
	p := startProxy(t, fw)
	c := p.dial(t)
	sock := c.selectInbox(fw)
	c.ok("n", "NOOP")

	block.Store(true)
	c.send("i IDLE")
	if l := c.line(); !strings.HasPrefix(l, "+") {
		t.Fatalf("IDLE: %q", l)
	}
	// A change makes Idle sync; the Worker holds that sync.
	if err := sock.Write(context.Background(), websocket.MessageText, []byte(`{"type":"changed","folder_ids":[1]}`)); err != nil {
		t.Fatal(err)
	}
	select {
	case <-blocked:
	case <-time.After(5 * time.Second):
		t.Fatal("IDLE did not sync after a change")
	}
	c.conn.Close()

	fw.waitSessionClosed(t, 5*time.Second)
	if !<-cancelled {
		t.Error("the sync of the ended IDLE was not cancelled")
	}
	time.Sleep(50 * time.Millisecond)
	if logs := p.logs.String(); strings.Contains(logs, "panic") {
		t.Fatalf("logs: %s", logs)
	}
}

// When the Worker no longer accepts the login, the live-updates watcher stops
// trying, and an idling session ends at once.
func TestIdleEndsWhenLoginRevoked(t *testing.T) {
	fw := newFakeWorker()
	p := startProxy(t, fw)
	c := p.dial(t)
	sock := c.selectInbox(fw)
	c.ok("n", "NOOP")
	c.send("i IDLE")
	if l := c.line(); !strings.HasPrefix(l, "+") {
		t.Fatalf("IDLE: %q", l)
	}
	// Let IDLE finish any sync it starts with, so that only the watcher can
	// tell it about the revoked login (without it, IDLE would check again in
	// 15 seconds, as it does while the socket is down).
	time.Sleep(300 * time.Millisecond)
	fw.revoked.Store(true)
	sock.CloseNow()

	_ = c.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if l := c.line(); !strings.HasPrefix(l, "* BYE") {
		t.Fatalf("expected BYE, got %q", l)
	}
	c.waitClosed()
	// The login, then one renewal when the watcher reconnected.
	if n := fw.logins.Load(); n != 2 {
		t.Fatalf("%d logins", n)
	}
}
