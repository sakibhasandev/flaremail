package smtpbackend

import (
	"errors"
	"testing"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
)

func TestSendError(t *testing.T) {
	cases := []struct {
		err  error
		code int
	}{
		{&api.Error{Status: 429, Code: "rate_limited"}, 451},
		{&api.Error{Status: 429, Code: "send_limit_reached"}, 452},
		{&api.Error{Status: 429, Code: "cloudflare_limit_reached"}, 452},
		{&api.Error{Status: 422, Code: "recipient_suppressed"}, 550},
		{&api.Error{Status: 403, Code: "sender_not_allowed"}, 550},
		{&api.Error{Status: 413, Code: "payload_too_large"}, 552},
		{&api.Error{Status: 400, Code: "bad_request"}, 554},
		{&api.Error{Status: 502, Code: "sending_failed"}, 451},
		{&api.Error{Status: 503, Code: "something_new"}, 451},
		{&api.Error{Status: 418, Code: "something_new"}, 554},
		{errors.New("connection refused"), 451},
		// The first send with this Idempotency-Key is still in progress.
		{&api.Error{Status: 409, Code: "conflict"}, 451},
		// Refused in front of the Worker, which never saw the message.
		{&api.Error{Status: 403, Code: api.CodeIntercepted}, 451},
		{&api.Error{Status: 400, Code: api.CodeIntercepted}, 451},
	}
	for _, c := range cases {
		got := sendError(c.err)
		if got.Code != c.code {
			t.Errorf("%v: code %d, want %d", c.err, got.Code, c.code)
		}
		if (got.Code >= 500) != (got.EnhancedCode[0] == 5) {
			t.Errorf("%v: enhanced code %v does not match %d", c.err, got.EnhancedCode, got.Code)
		}
	}
	if got := sendError(&api.Error{Status: 403, Code: "sender_not_allowed", Message: "x@y is not an address of this mailbox."}); got.Message != "Sender not allowed: x@y is not an address of this mailbox." {
		t.Errorf("message = %q", got.Message)
	}
}

func TestLoginServer(t *testing.T) {
	var gotUser, gotPass string
	auth := func(u, p string) error { gotUser, gotPass = u, p; return nil }

	s := newLoginServer(auth)
	ch, done, err := s.Next(nil)
	if string(ch) != "Username:" || done || err != nil {
		t.Fatalf("step 1: %q %v %v", ch, done, err)
	}
	ch, done, err = s.Next([]byte("alice@example.com"))
	if string(ch) != "Password:" || done || err != nil {
		t.Fatalf("step 2: %q %v %v", ch, done, err)
	}
	if _, done, err = s.Next([]byte("secret pw")); !done || err != nil {
		t.Fatalf("step 3: %v %v", done, err)
	}
	if gotUser != "alice@example.com" || gotPass != "secret pw" {
		t.Errorf("got %q %q", gotUser, gotPass)
	}

	// With the username as an initial response.
	s = newLoginServer(auth)
	if ch, _, _ := s.Next([]byte("bob@example.com")); string(ch) != "Password:" {
		t.Fatalf("initial response: %q", ch)
	}
	if _, done, _ := s.Next([]byte("pw")); !done || gotUser != "bob@example.com" {
		t.Errorf("initial response login: %v %q", done, gotUser)
	}
}
