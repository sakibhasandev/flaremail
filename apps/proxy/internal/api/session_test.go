package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// worker is a fake Worker: POST /v1/sessions plus whatever routes a test adds
// to mux. Logins fail with 401 once revoked is set.
type worker struct {
	mux     *http.ServeMux
	logins  atomic.Int32
	revoked atomic.Bool
}

func newWorker() *worker {
	w := &worker{mux: http.NewServeMux()}
	w.mux.HandleFunc("POST /v1/sessions", func(rw http.ResponseWriter, r *http.Request) {
		n := w.logins.Add(1)
		if w.revoked.Load() {
			rw.WriteHeader(401)
			fmt.Fprint(rw, `{"error":{"code":"unauthorized","message":"Invalid address or app password."}}`)
			return
		}
		_ = json.NewEncoder(rw).Encode(SessionResponse{
			Token:     fmt.Sprintf("fmp_%d", n),
			ExpiresAt: time.Now().Add(10 * time.Minute).UnixMilli(),
			Mailbox:   Mailbox{ID: "mbx_1"},
			Address:   "a@example.com",
		})
	})
	return w
}

// login starts the fake Worker and logs in to it.
func (w *worker) login(t *testing.T) *Session {
	t.Helper()
	srv := httptest.NewServer(w.mux)
	t.Cleanup(srv.Close)
	c, err := NewClient(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	s, err := c.Login(context.Background(), "a@example.com", "good", "192.0.2.1", "imap")
	if err != nil {
		t.Fatal(err)
	}
	return s
}

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

// slowBody is an APPEND literal arriving slowly from a mail app. It counts
// the reads that end after over is set.
type slowBody struct {
	left int
	over atomic.Bool
	late atomic.Int32
}

func (b *slowBody) Read(p []byte) (int, error) {
	time.Sleep(time.Millisecond)
	if b.over.Load() {
		b.late.Add(1)
	}
	if b.left == 0 {
		return 0, io.EOF
	}
	n := min(len(p), 4096, b.left)
	clear(p[:n])
	b.left -= n
	return n, nil
}

// The Worker can refuse an upload before reading it. The HTTP transport may
// then still be reading the body when Do returns, while imapserver drains
// the rest of the literal from the same connection: Append must not return
// until the transport is done with the body.
func TestAppendStopsReadingBodyWhenAnsweredEarly(t *testing.T) {
	w := newWorker()
	w.mux.HandleFunc("POST /v1/mailboxes/mbx_1/messages", func(rw http.ResponseWriter, r *http.Request) {
		rw.WriteHeader(413)
		fmt.Fprint(rw, `{"error":{"code":"payload_too_large","message":"Too big."}}`)
	})
	s := w.login(t)
	for range 5 {
		body := &slowBody{left: 8 << 20}
		_, err := s.Append(context.Background(), "1", nil, time.Time{}, body, int64(body.left))
		if Code(err) != "payload_too_large" {
			t.Fatalf("append: %v", err)
		}
		body.over.Store(true)
		time.Sleep(20 * time.Millisecond)
		if n := body.late.Load(); n > 0 {
			t.Fatalf("the HTTP transport was still reading the body after Append returned (%d reads)", n)
		}
	}
}

func TestRawGivesUpWhenTheWorkerStalls(t *testing.T) {
	defer func(d time.Duration) { rawStallTimeout = d }(rawStallTimeout)
	rawStallTimeout = 150 * time.Millisecond

	w := newWorker()
	w.mux.HandleFunc("GET /v1/mailboxes/mbx_1/messages/slow/raw", func(rw http.ResponseWriter, r *http.Request) {
		// Ten bytes, 50 ms apart: slow, but never stalled.
		for i := range 10 {
			fmt.Fprint(rw, i)
			rw.(http.Flusher).Flush()
			time.Sleep(50 * time.Millisecond)
		}
	})
	w.mux.HandleFunc("GET /v1/mailboxes/mbx_1/messages/stalled/raw", func(rw http.ResponseWriter, r *http.Request) {
		fmt.Fprint(rw, "partial")
		rw.(http.Flusher).Flush()
		select {
		case <-r.Context().Done():
		case <-time.After(10 * time.Second):
		}
	})
	s := w.login(t)

	read := func(id string) (string, error) {
		rc, err := s.Raw(context.Background(), id, 0, -1)
		if err != nil {
			t.Fatal(err)
		}
		defer rc.Close()
		b, err := io.ReadAll(rc)
		return string(b), err
	}
	if got, err := read("slow"); err != nil || got != "0123456789" {
		t.Fatalf("slow stream: %q, %v", got, err)
	}
	start := time.Now()
	got, err := read("stalled")
	if !errors.Is(err, errStalled) || got != "partial" {
		t.Fatalf("stalled stream: %q, %v", got, err)
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Fatalf("gave up after %v", d)
	}
}
