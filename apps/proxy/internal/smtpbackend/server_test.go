package smtpbackend

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
	"github.com/flaremail/flaremail/apps/proxy/internal/testcert"
)

// sent is one request to the fake Worker's send route.
type sent struct {
	key  string
	rcpt []string
	raw  string
}

// fakeWorker logs in with the password "good" and records sends. answer, if
// set, answers a send instead of the default success.
type fakeWorker struct {
	answer func(w http.ResponseWriter, s sent) bool

	mu    sync.Mutex
	sends []sent
	// blocked makes POST /v1/sessions answer as a WAF rule would.
	blocked bool
}

func (fw *fakeWorker) sent() []sent {
	fw.mu.Lock()
	defer fw.mu.Unlock()
	return append([]sent(nil), fw.sends...)
}

func (fw *fakeWorker) start(t *testing.T) *api.Client {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/sessions", func(w http.ResponseWriter, r *http.Request) {
		fw.mu.Lock()
		blocked := fw.blocked
		fw.mu.Unlock()
		if blocked {
			w.WriteHeader(403)
			fmt.Fprint(w, "<html>Sorry, you have been blocked</html>")
			return
		}
		var req struct{ Password string }
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.Password != "good" {
			w.WriteHeader(401)
			fmt.Fprint(w, `{"error":{"code":"unauthorized","message":"Invalid address or app password."}}`)
			return
		}
		_ = json.NewEncoder(w).Encode(api.SessionResponse{
			Token:     "fmp_1",
			ExpiresAt: time.Now().Add(time.Hour).UnixMilli(),
			Mailbox:   api.Mailbox{ID: "mbx_1"},
			Address:   "a@example.com",
		})
	})
	mux.HandleFunc("POST /v1/mailboxes/mbx_1/send", func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		s := sent{key: r.Header.Get("Idempotency-Key"), rcpt: r.URL.Query()["rcpt"], raw: string(raw)}
		fw.mu.Lock()
		fw.sends = append(fw.sends, s)
		fw.mu.Unlock()
		if fw.answer != nil && fw.answer(w, s) {
			return
		}
		fmt.Fprint(w, `{"outbound_id":1,"cloudflare_message_ids":["cf_1"],"dropped":[],"sent_copy":null}`)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	c, err := api.NewClient(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	return c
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

// startProxy runs the submission server against fw on an implicit-TLS
// listener (port 465). Set readTimeout first.
func startProxy(t *testing.T, fw *fakeWorker) *proxy {
	t.Helper()
	serverTLS, clientTLS := testcert.Configs(t)
	logs := &syncBuffer{}
	srv := (&Backend{API: fw.start(t), Log: slog.New(slog.NewTextHandler(logs, nil))}).NewServer("localhost", serverTLS)
	ln, err := tls.Listen("tcp", "127.0.0.1:0", serverTLS)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return &proxy{addr: ln.Addr().String(), client: clientTLS, logs: logs}
}

func (p *proxy) dial(t *testing.T) (*smtp.Client, *tls.Conn) {
	t.Helper()
	conn, err := tls.Dial("tcp", p.addr, p.client)
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
	c := smtp.NewClient(conn)
	t.Cleanup(func() { c.Close() })
	return c, conn
}

// login dials and logs in as a@example.com.
func (p *proxy) login(t *testing.T) *smtp.Client {
	t.Helper()
	c, _ := p.dial(t)
	if err := c.Auth(sasl.NewPlainClient("", "a@example.com", "good")); err != nil {
		t.Fatal(err)
	}
	return c
}

func message(id string) string {
	header := "From: a@example.com\r\nTo: b@example.com\r\nSubject: hi\r\n"
	if id != "" {
		header += "Message-ID: <" + id + "@example.com>\r\n"
	}
	return header + "\r\nHello.\r\n"
}

// send runs one transaction and returns the reply to the end of the data.
func send(t *testing.T, c *smtp.Client, rcpt []string, msg string) error {
	t.Helper()
	if err := c.Mail("a@example.com", nil); err != nil {
		t.Fatal(err)
	}
	for _, r := range rcpt {
		if err := c.Rcpt(r, nil); err != nil {
			t.Fatal(err)
		}
	}
	w, err := c.Data()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(w, msg); err != nil {
		t.Fatal(err)
	}
	return w.Close()
}

// go-smtp sets the read deadline once per command line, so a message that
// took longer than readTimeout to upload used to fail however steadily it
// arrived. The deadline now follows the data: a slow but steady upload is
// sent, and one that stops is cut off, without the rest of it being read as
// commands.
func TestDataDeadlineFollowsProgress(t *testing.T) {
	defer func(d time.Duration) { readTimeout = d }(readTimeout)
	readTimeout = 300 * time.Millisecond

	fw := &fakeWorker{}
	p := startProxy(t, fw)
	line := strings.Repeat("x", 78) + "\r\n"
	msg := message("slow") + strings.Repeat(line, (1<<20)/len(line))

	c := p.login(t)
	if err := c.Mail("a@example.com", nil); err != nil {
		t.Fatal(err)
	}
	if err := c.Rcpt("b@example.com", nil); err != nil {
		t.Fatal(err)
	}
	w, err := c.Data()
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	for rest := msg; len(rest) > 0; {
		n := min(len(rest), 32<<10)
		if _, err := io.WriteString(w, rest[:n]); err != nil {
			t.Fatal(err)
		}
		rest = rest[n:]
		time.Sleep(20 * time.Millisecond)
	}
	if err := w.Close(); err != nil {
		t.Fatalf("slow upload: %v", err)
	}
	if d := time.Since(start); d < 2*readTimeout {
		t.Fatalf("the upload took %v, too fast to test the deadline", d)
	}
	if s := fw.sent(); len(s) != 1 || s[0].raw != msg {
		t.Fatalf("%d sends", len(s))
	}

	// A client that stops mid-message: the connection ends with nothing
	// sent, and no reply to the rest of the message as commands.
	stalled, conn := p.dial(t)
	if err := stalled.Auth(sasl.NewPlainClient("", "a@example.com", "good")); err != nil {
		t.Fatal(err)
	}
	if err := stalled.Mail("a@example.com", nil); err != nil {
		t.Fatal(err)
	}
	if err := stalled.Rcpt("b@example.com", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := stalled.Data(); err != nil {
		t.Fatal(err)
	}
	// Written straight to the connection: the client's writer buffers.
	if _, err := io.WriteString(conn, msg[:len(msg)/2]); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * readTimeout)
	_, _ = io.WriteString(conn, "\r\nRSET\r\nNOOP\r\n")
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if rest, err := io.ReadAll(conn); len(rest) > 0 || isTimeout(err) {
		t.Fatalf("after a stalled upload: %q, %v", rest, err)
	}
	if n := len(fw.sent()); n != 1 {
		t.Fatalf("%d sends after the stalled upload", n)
	}
	if logs := p.logs.String(); !strings.Contains(logs, "message upload stalled") {
		t.Fatalf("logs: %s", logs)
	}
}

func isTimeout(err error) bool {
	var ne interface{ Timeout() bool }
	return errors.As(err, &ne) && ne.Timeout()
}

// A mail app that lost the reply to a message sends it again; the Worker must
// see the same Idempotency-Key to send it only once. While the first attempt
// is still being sent, the Worker answers 409, which must make the app try
// again later rather than bounce the message.
func TestResendKeepsIdempotencyKey(t *testing.T) {
	fw := &fakeWorker{}
	var mu sync.Mutex
	seen := map[string]bool{}
	fw.answer = func(w http.ResponseWriter, s sent) bool {
		mu.Lock()
		defer mu.Unlock()
		if seen[s.key] {
			w.WriteHeader(409)
			fmt.Fprint(w, `{"error":{"code":"conflict","message":"A request with this Idempotency-Key is still being processed."}}`)
			return true
		}
		seen[s.key] = true
		return false
	}
	p := startProxy(t, fw)

	if err := send(t, p.login(t), []string{"b@example.com", "C@example.com"}, message("one")); err != nil {
		t.Fatal(err)
	}
	// Again on a new connection, as after a lost reply, with the recipients
	// in another order and case.
	err := send(t, p.login(t), []string{"c@example.com", "b@example.com"}, message("one"))
	var smtpErr *smtp.SMTPError
	if !errors.As(err, &smtpErr) || smtpErr.Code != 451 {
		t.Fatalf("resend while the first is in progress: %v", err)
	}
	// Another message, or the same one to other recipients, is new.
	c := p.login(t)
	if err := send(t, c, []string{"b@example.com", "c@example.com"}, message("two")); err != nil {
		t.Fatal(err)
	}
	if err := send(t, c, []string{"b@example.com"}, message("one")); err != nil {
		t.Fatal(err)
	}
	// Without a Message-ID, two identical messages may both be meant.
	if err := send(t, c, []string{"b@example.com"}, message("")); err != nil {
		t.Fatal(err)
	}
	if err := send(t, c, []string{"b@example.com"}, message("")); err != nil {
		t.Fatal(err)
	}

	s := fw.sent()
	if len(s) != 6 {
		t.Fatalf("%d sends", len(s))
	}
	if s[0].key != s[1].key || !strings.HasPrefix(s[0].key, "smtp-") {
		t.Errorf("resend keys %q and %q", s[0].key, s[1].key)
	}
	// The other four are all new, the last two included.
	keys := map[string]bool{s[0].key: true}
	for i, x := range s[2:] {
		if keys[x.key] {
			t.Errorf("send %d reused key %q", i+2, x.key)
		}
		keys[x.key] = true
	}
}

func TestIdempotencyKey(t *testing.T) {
	raw := []byte(message("k"))
	a := idempotencyKey([]string{"b@example.com", "c@example.com"}, raw)
	if b := idempotencyKey([]string{"C@example.com", "b@example.com"}, raw); a != b {
		t.Errorf("recipient order or case changed the key: %q, %q", a, b)
	}
	if len(a) > 200 {
		t.Errorf("key %q is longer than the Worker keeps", a)
	}
	for _, other := range []string{
		idempotencyKey([]string{"b@example.com"}, raw),
		idempotencyKey([]string{"b@example.com", "c@example.com"}, append(raw, 'x')),
		idempotencyKey([]string{"b@example.comc@example.com"}, raw),
	} {
		if other == a {
			t.Errorf("different sends share the key %q", a)
		}
	}
}

func TestHasMessageID(t *testing.T) {
	cases := map[string]bool{
		"Message-ID: <1@x>\r\n\r\nbody":                 true,
		"Subject: a\r\nmessage-id:<1@x>\r\n\r\n":        true,
		"Subject: a\nMESSAGE-ID: <1@x>\n\nbody":         true,
		"Subject: a\r\nMessage-ID:   \r\n\r\nbody":      false,
		"Subject: a\r\n\r\nMessage-ID: <1@x>\r\n":       false,
		"Subject: a\r\nX-Message-ID: <1@x>\r\n\r\nbody": false,
		"": false,
	}
	for raw, want := range cases {
		if got := hasMessageID([]byte(raw)); got != want {
			t.Errorf("%q: %v, want %v", raw, got, want)
		}
	}
}

func TestLogin(t *testing.T) {
	defer func(d time.Duration) { failedLoginDelay = d }(failedLoginDelay)
	failedLoginDelay = 100 * time.Millisecond

	fw := &fakeWorker{}
	p := startProxy(t, fw)
	c, _ := p.dial(t)
	start := time.Now()
	err := c.Auth(sasl.NewPlainClient("", "a@example.com", "bad"))
	var smtpErr *smtp.SMTPError
	if !errors.As(err, &smtpErr) || smtpErr.Code != 535 {
		t.Fatalf("wrong password: %v", err)
	}
	if d := time.Since(start); d < failedLoginDelay {
		t.Fatalf("a failed login was answered after %v", d)
	}

	// Refused in front of the Worker: not a wrong password.
	fw.mu.Lock()
	fw.blocked = true
	fw.mu.Unlock()
	c, _ = p.dial(t)
	err = c.Auth(sasl.NewPlainClient("", "a@example.com", "good"))
	if !errors.As(err, &smtpErr) || smtpErr.Code != 454 {
		t.Fatalf("blocked login: %v", err)
	}
	if logs := p.logs.String(); !strings.Contains(logs, "level=ERROR") || !strings.Contains(logs, "status=403") {
		t.Fatalf("logs: %s", logs)
	}
}

// rawSession speaks SMTP by hand up to DATA, for checks the client hides.
func rawSession(t *testing.T, p *proxy) (*tls.Conn, *bufio.Reader) {
	t.Helper()
	conn, err := tls.Dial("tcp", p.addr, p.client)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
	r := bufio.NewReader(conn)
	reply := func(cmd, want string) {
		t.Helper()
		if cmd != "" {
			fmt.Fprintf(conn, "%s\r\n", cmd)
		}
		for {
			l, err := r.ReadString('\n')
			if err != nil {
				t.Fatalf("%s: %v", cmd, err)
			}
			if len(l) < 4 || l[3] != '-' {
				if !strings.HasPrefix(l, want) {
					t.Fatalf("%s: %q", cmd, l)
				}
				return
			}
		}
	}
	reply("", "220")
	reply("EHLO test", "250")
	reply("AUTH PLAIN "+base64.StdEncoding.EncodeToString([]byte("\x00a@example.com\x00good")), "235")
	reply("MAIL FROM:<a@example.com>", "250")
	reply("RCPT TO:<b@example.com>", "250")
	reply("DATA", "354")
	return conn, r
}

// A send refused in front of the Worker is a temporary failure, and the
// operator is told why.
func TestSendIntercepted(t *testing.T) {
	fw := &fakeWorker{answer: func(w http.ResponseWriter, s sent) bool {
		w.Header().Set("Cf-Ray", "8f00000000000000-AMS")
		w.WriteHeader(403)
		fmt.Fprint(w, "<html>Sorry, you have been blocked</html>")
		return true
	}}
	p := startProxy(t, fw)
	conn, r := rawSession(t, p)
	fmt.Fprint(conn, message("blocked")+".\r\n")
	if l, err := r.ReadString('\n'); err != nil || !strings.HasPrefix(l, "451 4.4.1") {
		t.Fatalf("send: %q, %v", l, err)
	}
	if logs := p.logs.String(); !strings.Contains(logs, "status=403") || !strings.Contains(logs, "8f00000000000000-AMS") {
		t.Fatalf("logs: %s", logs)
	}
}
