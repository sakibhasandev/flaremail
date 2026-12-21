package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// fakeWorker answers /v1/sessions and a few mailbox routes.
func fakeWorker(t *testing.T, logins *atomic.Int32, rejectFirst bool) *httptest.Server {
	var rejected atomic.Bool
	raw := "0123456789abcdefghij"
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/sessions", func(w http.ResponseWriter, r *http.Request) {
		var req sessionRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.Password != "good" {
			w.WriteHeader(401)
			fmt.Fprint(w, `{"error":{"code":"unauthorized","message":"Invalid address or app password."}}`)
			return
		}
		if req.ClientIP != "192.0.2.1" || req.Protocol != "imap" {
			t.Errorf("session request = %+v", req)
		}
		n := logins.Add(1)
		_ = json.NewEncoder(w).Encode(SessionResponse{
			Token:     fmt.Sprintf("fmp_%d", n),
			ExpiresAt: time.Now().Add(10 * time.Minute).UnixMilli(),
			Mailbox:   Mailbox{ID: "mbx_1"},
			Address:   req.Address,
		})
	})
	mux.HandleFunc("GET /v1/mailboxes/mbx_1/folders", func(w http.ResponseWriter, r *http.Request) {
		if rejectFirst && !rejected.Swap(true) {
			w.WriteHeader(401)
			fmt.Fprint(w, `{"error":{"code":"unauthorized","message":"Invalid or expired token."}}`)
			return
		}
		if r.Header.Get("Authorization") == "" {
			t.Error("no bearer token")
		}
		fmt.Fprint(w, `{"items":[{"id":1,"name":"INBOX","role":"inbox","uid_validity":5,"uid_next":3,"total":2,"unseen":1,"size":10,"highest_modseq":4,"subscribed":true}],"next_cursor":null}`)
	})
	mux.HandleFunc("GET /v1/mailboxes/mbx_1/folders/9/uids", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(404)
		fmt.Fprint(w, `{"error":{"code":"not_found","message":"Folder not found."}}`)
	})
	mux.HandleFunc("GET /v1/mailboxes/mbx_1/messages/msg_1/raw", func(w http.ResponseWriter, r *http.Request) {
		// Ignores Range, like a server without range support.
		fmt.Fprint(w, raw)
	})
	mux.HandleFunc("GET /v1/mailboxes/mbx_1/messages/msg_2/raw", func(w http.ResponseWriter, r *http.Request) {
		var a, b int
		if _, err := fmt.Sscanf(r.Header.Get("Range"), "bytes=%d-%d", &a, &b); err != nil {
			t.Errorf("range = %q", r.Header.Get("Range"))
		}
		w.WriteHeader(206)
		fmt.Fprint(w, raw[a:b+1])
	})
	return httptest.NewServer(mux)
}

func TestLoginAndErrors(t *testing.T) {
	var logins atomic.Int32
	srv := fakeWorker(t, &logins, false)
	defer srv.Close()
	c, err := NewClient(srv.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := c.Login(ctx, "a@example.com", "bad", "192.0.2.1", "imap"); Code(err) != "unauthorized" || !IsUnauthorized(err) {
		t.Fatalf("bad password: %v", err)
	}
	s, err := c.Login(ctx, "a@example.com", "good", "192.0.2.1", "imap")
	if err != nil {
		t.Fatal(err)
	}
	if s.Mailbox().ID != "mbx_1" {
		t.Errorf("mailbox = %+v", s.Mailbox())
	}
	if _, err := s.FolderUIDs(ctx, "9"); Code(err) != "not_found" {
		t.Errorf("missing folder: %v", err)
	}
	folders, err := s.ListFolders(ctx)
	if err != nil || len(folders) != 1 || folders[0].Role != RoleInbox || folders[0].UIDValidity != 5 {
		t.Errorf("folders = %+v, %v", folders, err)
	}
}

func TestRetryAfter401(t *testing.T) {
	var logins atomic.Int32
	srv := fakeWorker(t, &logins, true)
	defer srv.Close()
	c, _ := NewClient(srv.URL)
	s, err := c.Login(context.Background(), "a@example.com", "good", "192.0.2.1", "imap")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.ListFolders(context.Background()); err != nil {
		t.Fatalf("after renewing: %v", err)
	}
	if logins.Load() != 2 {
		t.Errorf("logins = %d, want 2", logins.Load())
	}
}

func TestRawRanges(t *testing.T) {
	var logins atomic.Int32
	srv := fakeWorker(t, &logins, false)
	defer srv.Close()
	c, _ := NewClient(srv.URL)
	s, _ := c.Login(context.Background(), "a@example.com", "good", "192.0.2.1", "imap")
	read := func(id string, start, end int64) string {
		rc, err := s.Raw(context.Background(), id, start, end)
		if err != nil {
			t.Fatal(err)
		}
		defer rc.Close()
		b, _ := io.ReadAll(rc)
		return string(b)
	}
	if got := read("msg_2", 3, 7); got != "3456" {
		t.Errorf("206 range = %q", got)
	}
	if got := read("msg_1", 3, 7); got != "3456" {
		t.Errorf("ignored range = %q", got)
	}
	if got := read("msg_1", 15, -1); got != "fghij" {
		t.Errorf("open range = %q", got)
	}
	if got := read("msg_1", 5, 5); got != "" {
		t.Errorf("empty range = %q", got)
	}
}

func TestErrorWithoutJSON(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "bad gateway", 502)
	}))
	defer srv.Close()
	c, _ := NewClient(srv.URL)
	_, err := c.Login(context.Background(), "a@example.com", "x", "", "smtp")
	if Code(err) != "internal" || !strings.Contains(err.Error(), "502") {
		t.Errorf("err = %v", err)
	}
	if _, err := NewClient("mailapi.example.com"); err == nil {
		t.Error("a URL without scheme should be refused")
	}
}

// The Worker always answers errors with its JSON body. A 4xx without one
// comes from something in front of it, such as a WAF rule, and must not
// pass for the Worker refusing the login.
func TestErrorsInFrontOfTheWorker(t *testing.T) {
	cases := []struct {
		status       int
		body         string
		code         string
		intercepted  bool
		unauthorized bool
	}{
		{403, "<html>Sorry, you have been blocked</html>", CodeIntercepted, true, false},
		{401, "Unauthorized", CodeIntercepted, true, false},
		{400, "", CodeIntercepted, true, false},
		{404, "Not Found", CodeIntercepted, true, false},
		{409, "", CodeIntercepted, true, false},
		{413, "<html>Too large</html>", "payload_too_large", false, false},
		{429, "<html>Rate limited</html>", "rate_limited", false, false},
		{503, "", "internal", false, false},
		// The Worker's own answers keep their codes.
		{403, `{"error":{"code":"forbidden","message":"Mailbox disabled."}}`, "forbidden", false, false},
		{401, `{"error":{"code":"unauthorized","message":"Invalid address or app password."}}`, "unauthorized", false, true},
		{400, `{"error":{"code":"bad_request","message":"Invalid address."}}`, "bad_request", false, false},
	}
	for _, c := range cases {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cf-Ray", "8f00000000000000-AMS")
			w.WriteHeader(c.status)
			fmt.Fprint(w, c.body)
		}))
		cl, _ := NewClient(srv.URL)
		_, err := cl.Login(context.Background(), "a@example.com", "x", "", "imap")
		srv.Close()
		status, intercepted := Intercepted(err)
		if Code(err) != c.code || intercepted != c.intercepted || IsUnauthorized(err) != c.unauthorized {
			t.Errorf("%d %q: code %q, intercepted %v, unauthorized %v", c.status, c.body, Code(err), intercepted, IsUnauthorized(err))
		}
		if intercepted && (status != c.status || !strings.Contains(err.Error(), "Ray ID 8f00000000000000-AMS")) {
			t.Errorf("%d: status %d, error %q", c.status, status, err)
		}
	}
	if _, ok := Intercepted(errors.New("connection refused")); ok {
		t.Error("a network error is not an intercepted answer")
	}
}
