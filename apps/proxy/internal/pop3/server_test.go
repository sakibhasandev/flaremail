package pop3

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
)

// fakeWorker serves an inbox with one message of the given body.
func fakeWorker(t *testing.T, body []byte) *api.Client {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/sessions", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(api.SessionResponse{
			Token:     "fmp_1",
			ExpiresAt: time.Now().Add(time.Hour).UnixMilli(),
			Mailbox:   api.Mailbox{ID: "mbx_1"},
			Address:   "a@example.com",
		})
	})
	mux.HandleFunc("GET /v1/mailboxes/mbx_1/folders/inbox/uids", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"folder_id":1,"uid_validity":1,"uid_next":2,"highest_modseq":1,"total":1,"unseen":1,"first_unseen_uid":1,"uids":"1"}`)
	})
	mux.HandleFunc("GET /v1/mailboxes/mbx_1/messages", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"items":[{"id":"msg_1","folder_id":1,"uid":1,"modseq":1,"flags":[],"received_at":0,"size":%d}],"next_cursor":null}`, len(body))
	})
	mux.HandleFunc("GET /v1/mailboxes/mbx_1/messages/msg_1/raw", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(body)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	c, err := api.NewClient(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

// The write deadline moves on with each write: a RETR that takes longer than
// one deadline completes while data flows, even when the client was idle
// for longer than that before asking.
func TestRetrSlowClient(t *testing.T) {
	defer func(d time.Duration) { writeTimeout = d }(writeTimeout)
	writeTimeout = 200 * time.Millisecond

	line := strings.Repeat("x", 78) + "\r\n"
	body := []byte(strings.Repeat(line, (8<<20)/len(line)))
	srv := &Server{API: fakeWorker(t, body), Log: quiet}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	conn, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
	r := bufio.NewReader(conn)
	expect := func(prefix string) {
		t.Helper()
		l, err := r.ReadString('\n')
		if err != nil || !strings.HasPrefix(l, prefix) {
			t.Fatalf("got %q, %v; want %s", l, err, prefix)
		}
	}
	expect("+OK")
	fmt.Fprint(conn, "USER a@example.com\r\n")
	expect("+OK")
	fmt.Fprint(conn, "PASS good\r\n")
	expect("+OK 1 messages")
	time.Sleep(2 * writeTimeout)

	fmt.Fprint(conn, "RETR 1\r\n")
	expect(fmt.Sprintf("+OK %d octets", len(body)))
	start := time.Now()
	buf := make([]byte, 128<<10)
	for left := len(body); left > 0; {
		n, err := io.ReadFull(r, buf[:min(len(buf), left)])
		if err != nil {
			t.Fatalf("after %d bytes: %v", len(body)-left, err)
		}
		left -= n
		time.Sleep(10 * time.Millisecond)
	}
	expect(".")
	if d := time.Since(start); d < writeTimeout {
		t.Fatalf("the transfer took %v, too fast to test the deadline", d)
	}
	fmt.Fprint(conn, "QUIT\r\n")
	expect("+OK")
}

// blockingListener hands out connections pushed to it. Its Close does not
// end a pending Accept, so a connection can arrive after Server.Close.
type blockingListener struct {
	conns     chan net.Conn
	accepting chan struct{}
}

func (l *blockingListener) Accept() (net.Conn, error) {
	l.accepting <- struct{}{}
	c, ok := <-l.conns
	if !ok {
		return nil, net.ErrClosed
	}
	return c, nil
}

func (l *blockingListener) Close() error   { return nil }
func (l *blockingListener) Addr() net.Addr { return &net.TCPAddr{} }

func TestConnectionAcceptedDuringClose(t *testing.T) {
	srv := &Server{Log: quiet}
	ln := &blockingListener{conns: make(chan net.Conn), accepting: make(chan struct{}, 2)}
	served := make(chan error, 1)
	go func() { served <- srv.Serve(ln) }()
	<-ln.accepting
	if err := srv.Close(); err != nil {
		t.Fatal(err)
	}

	server, client := net.Pipe()
	defer client.Close()
	ln.conns <- server
	_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
	if line, err := bufio.NewReader(client).ReadString('\n'); err != io.EOF {
		t.Fatalf("a connection accepted during Close was served: %q, %v", line, err)
	}
	select {
	case err := <-served:
		if err != nil {
			t.Fatalf("Serve: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not return after Close")
	}
}

// scriptedListener fails Accept with each of errs in turn, then hands out
// conn, then reports itself closed.
type scriptedListener struct {
	errs []error
	conn net.Conn
}

func (l *scriptedListener) Accept() (net.Conn, error) {
	if len(l.errs) > 0 {
		err := l.errs[0]
		l.errs = l.errs[1:]
		return nil, err
	}
	if c := l.conn; c != nil {
		l.conn = nil
		return c, nil
	}
	return nil, net.ErrClosed
}

func (l *scriptedListener) Close() error   { return nil }
func (l *scriptedListener) Addr() net.Addr { return &net.TCPAddr{} }

// Running out of file descriptors is passing: Serve waits and accepts again
// instead of stopping the POP3 service.
func TestServeRetriesTemporaryAcceptErrors(t *testing.T) {
	acceptErr := func(errno syscall.Errno) error {
		return &net.OpError{Op: "accept", Net: "tcp", Err: os.NewSyscallError("accept", errno)}
	}
	server, client := net.Pipe()
	defer client.Close()
	ln := &scriptedListener{errs: []error{acceptErr(syscall.EMFILE), acceptErr(syscall.ENFILE)}, conn: server}
	srv := &Server{Log: quiet}
	served := make(chan error, 1)
	go func() { served <- srv.Serve(ln) }()
	defer srv.Close()

	_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
	if line, err := bufio.NewReader(client).ReadString('\n'); err != nil || !strings.HasPrefix(line, "+OK") {
		t.Fatalf("greeting after EMFILE: %q, %v", line, err)
	}
	client.Close()
	if err := <-served; err != nil {
		t.Fatalf("Serve: %v", err)
	}

	// Other errors still end Serve.
	failure := acceptErr(syscall.EINVAL)
	if err := (&Server{Log: quiet}).Serve(&scriptedListener{errs: []error{failure}}); !errors.Is(err, syscall.EINVAL) {
		t.Fatalf("Serve after EINVAL: %v", err)
	}
}

// recordingConn records the writes made to it and the deadline before each.
type recordingConn struct {
	net.Conn
	deadlineSet bool
	writes      []int
}

func (c *recordingConn) SetWriteDeadline(time.Time) error {
	c.deadlineSet = true
	return nil
}

func (c *recordingConn) Write(p []byte) (int, error) {
	if !c.deadlineSet {
		return 0, errors.New("write without a fresh deadline")
	}
	c.deadlineSet = false
	c.writes = append(c.writes, len(p))
	return len(p), nil
}

// A large write (TOP's answer goes out in one) is split into pieces, each
// with its own deadline, so a slow but steady client is not cut off.
func TestDeadlineWriterChunks(t *testing.T) {
	nc := &recordingConn{}
	n, err := deadlineWriter{nc}.Write(make([]byte, 100<<10))
	if err != nil || n != 100<<10 {
		t.Fatalf("wrote %d, %v", n, err)
	}
	want := []int{writeChunk, writeChunk, writeChunk, 100<<10 - 3*writeChunk}
	if !slices.Equal(nc.writes, want) {
		t.Fatalf("writes %v, want %v", nc.writes, want)
	}
}
