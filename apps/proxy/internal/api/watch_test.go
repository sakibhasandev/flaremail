package api

import (
	"context"
	"fmt"
	"net/http"
	"sync/atomic"
	"testing"
	"time"
)

// shortRetries makes the watcher retry within milliseconds, except after a
// rate limit.
func shortRetries(t *testing.T) {
	first, most, limited := retryFirst, retryMax, retryLimited
	retryFirst, retryMax, retryLimited = time.Millisecond, 5*time.Millisecond, time.Hour
	t.Cleanup(func() { retryFirst, retryMax, retryLimited = first, most, limited })
}

func TestWatcherStopsWhenLoginRevoked(t *testing.T) {
	shortRetries(t)
	w := newWorker()
	var dials atomic.Int32
	w.mux.HandleFunc("GET /v1/mailboxes/mbx_1/events", func(rw http.ResponseWriter, r *http.Request) {
		dials.Add(1)
		rw.WriteHeader(401)
	})
	s := w.login(t)
	w.revoked.Store(true)

	watch := s.Watch(quiet)
	defer watch.Close()
	select {
	case <-watch.Notify():
	case <-time.After(5 * time.Second):
		t.Fatal("the watcher did not report that it stopped")
	}
	if err := watch.Err(); !IsUnauthorized(err) {
		t.Fatalf("Err() = %v", err)
	}
	if live, _ := watch.Stamp(1); live {
		t.Fatal("a stopped watcher says it is live")
	}
	time.Sleep(100 * time.Millisecond)
	// The first login, then one renewal when the socket was refused.
	if n, d := w.logins.Load(), dials.Load(); n != 2 || d != 1 {
		t.Fatalf("%d logins and %d connection attempts; a revoked login must not be retried", n, d)
	}
}

// A socket refused with the Worker's JSON error keeps its code; a bare 401
// from something in front of the Worker does not end the session, as a
// revoked login would.
func TestWatcherErrorsFromTheAnswer(t *testing.T) {
	shortRetries(t)
	w := newWorker()
	var dials atomic.Int32
	w.mux.HandleFunc("GET /v1/mailboxes/mbx_1/events", func(rw http.ResponseWriter, r *http.Request) {
		if dials.Add(1) == 1 {
			rw.WriteHeader(403)
			fmt.Fprint(rw, `{"error":{"code":"forbidden","message":"No."}}`)
			return
		}
		rw.WriteHeader(401)
		fmt.Fprint(rw, "<html>blocked</html>")
	})
	s := w.login(t)
	if _, err := s.DialEvents(context.Background()); Code(err) != "forbidden" {
		t.Fatalf("JSON refusal: %v", err)
	}
	_, err := s.DialEvents(context.Background())
	if _, ok := Intercepted(err); !ok || IsUnauthorized(err) {
		t.Fatalf("bare 401: %v", err)
	}

	watch := s.Watch(quiet)
	defer watch.Close()
	deadline := time.Now().Add(5 * time.Second)
	for dials.Load() < 6 {
		if time.Now().After(deadline) {
			t.Fatalf("only %d connection attempts", dials.Load())
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err := watch.Err(); err != nil {
		t.Fatalf("Err() = %v", err)
	}
}

func TestWatcherWaitsWhenRateLimited(t *testing.T) {
	shortRetries(t)
	w := newWorker()
	var dials atomic.Int32
	w.mux.HandleFunc("GET /v1/mailboxes/mbx_1/events", func(rw http.ResponseWriter, r *http.Request) {
		if dials.Add(1) == 1 {
			rw.WriteHeader(429)
			return
		}
		rw.WriteHeader(503)
	})
	s := w.login(t)

	watch := s.Watch(quiet)
	time.Sleep(150 * time.Millisecond)
	if d := dials.Load(); d != 1 {
		t.Fatalf("%d connection attempts within 150ms of a rate limit", d)
	}
	if err := watch.Err(); err != nil {
		t.Fatalf("Err() = %v; a rate limit is not the end", err)
	}
	done := make(chan struct{})
	go func() { watch.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Close did not interrupt the wait")
	}
}

func TestWatcherRetriesOtherErrors(t *testing.T) {
	shortRetries(t)
	w := newWorker()
	var dials atomic.Int32
	w.mux.HandleFunc("GET /v1/mailboxes/mbx_1/events", func(rw http.ResponseWriter, r *http.Request) {
		dials.Add(1)
		rw.WriteHeader(503)
		fmt.Fprint(rw, "unavailable")
	})
	s := w.login(t)
	watch := s.Watch(quiet)
	defer watch.Close()
	deadline := time.Now().Add(5 * time.Second)
	for dials.Load() < 3 {
		if time.Now().After(deadline) {
			t.Fatalf("only %d connection attempts", dials.Load())
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err := watch.Err(); err != nil {
		t.Fatalf("Err() = %v", err)
	}
}
