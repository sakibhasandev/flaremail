package imapbackend

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
)

// Each failed login waits, and the third ends the connection, so one
// connection cannot try passwords as fast as it can send them.
func TestFailedLoginsAreSlowedAndCapped(t *testing.T) {
	defer func(d time.Duration) { failedLoginDelay = d }(failedLoginDelay)
	failedLoginDelay = 100 * time.Millisecond

	fw := newFakeWorker()
	fw.revoked.Store(true) // Every login is refused.
	p := startProxy(t, fw)
	c := p.dial(t)
	for i := 1; i <= maxFailedLogins-1; i++ {
		start := time.Now()
		c.send("l%d LOGIN a@example.com wrong", i)
		if l := c.line(); !strings.HasPrefix(l, fmt.Sprintf("l%d NO [AUTHENTICATIONFAILED]", i)) {
			t.Fatalf("login %d: %q", i, l)
		}
		if d := time.Since(start); d < failedLoginDelay {
			t.Fatalf("login %d was refused after %v", i, d)
		}
	}
	c.send("l%d LOGIN a@example.com wrong", maxFailedLogins)
	if l := c.line(); !strings.HasPrefix(l, "* BYE Too many failed logins") {
		t.Fatalf("login %d: %q", maxFailedLogins, l)
	}
	c.waitClosed()
	if n := fw.logins.Load(); n != maxFailedLogins {
		t.Fatalf("%d logins reached the Worker", n)
	}
}

// AUTHENTICATE PLAIN ends as LOGIN does. imapserver once held its response
// lock while the session's Login ran, so the BYE of the third failure waited
// on that lock forever: nothing was written, the connection never closed and
// its place in the connection limit was never given back.
func TestFailedAuthenticateIsCappedLikeLogin(t *testing.T) {
	defer func(d time.Duration) { failedLoginDelay = d }(failedLoginDelay)
	failedLoginDelay = 50 * time.Millisecond
	plain := base64.StdEncoding.EncodeToString([]byte("\x00a@example.com\x00wrong"))

	// attempt sends AUTHENTICATE PLAIN and returns the server's answer.
	forms := map[string]func(c *imapClient, tag string) string{
		"with an initial response": func(c *imapClient, tag string) string {
			c.send("%s AUTHENTICATE PLAIN %s", tag, plain)
			return c.line()
		},
		"after a continuation request": func(c *imapClient, tag string) string {
			c.send("%s AUTHENTICATE PLAIN", tag)
			if l := c.line(); !strings.HasPrefix(l, "+") {
				c.t.Fatalf("continuation request: %q", l)
			}
			c.send("%s", plain)
			return c.line()
		},
	}
	for name, attempt := range forms {
		t.Run(name, func(t *testing.T) {
			fw := newFakeWorker()
			fw.revoked.Store(true) // Every login is refused.
			p := startProxy(t, fw)
			c := p.dial(t)
			for i := 1; i <= maxFailedLogins-1; i++ {
				tag := fmt.Sprintf("a%d", i)
				if l := attempt(c, tag); !strings.HasPrefix(l, tag+" NO [AUTHENTICATIONFAILED]") {
					t.Fatalf("attempt %d: %q", i, l)
				}
			}
			if l := attempt(c, fmt.Sprintf("a%d", maxFailedLogins)); !strings.HasPrefix(l, "* BYE Too many failed logins") {
				t.Fatalf("attempt %d: %q", maxFailedLogins, l)
			}
			c.waitClosed()
			if n := fw.logins.Load(); n != maxFailedLogins {
				t.Fatalf("%d logins reached the Worker", n)
			}
		})
	}
}

func TestAuthenticatePlainSignsIn(t *testing.T) {
	fw := newFakeWorker()
	p := startProxy(t, fw)
	c := p.dial(t)
	c.send("a AUTHENTICATE PLAIN")
	if l := c.line(); !strings.HasPrefix(l, "+") {
		t.Fatalf("continuation request: %q", l)
	}
	c.send("%s", base64.StdEncoding.EncodeToString([]byte("\x00a@example.com\x00good")))
	if l := c.line(); !strings.HasPrefix(l, "a OK") {
		t.Fatalf("AUTHENTICATE: %q", l)
	}
	c.ok("s", "SELECT INBOX")
}

// A login refused by something in front of the Worker, such as a WAF rule,
// is the service being unavailable, not a wrong password: Admin, Mail apps,
// Test the proxy tells the two apart by AUTHENTICATIONFAILED and UNAVAILABLE.
func TestLoginRefusedInFrontOfTheWorker(t *testing.T) {
	blocked := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cf-Ray", "8f00000000000000-AMS")
		w.WriteHeader(http.StatusForbidden)
		fmt.Fprint(w, "<html>Sorry, you have been blocked</html>")
	}))
	t.Cleanup(blocked.Close)
	p := startProxyAt(t, blocked.URL)
	c := p.dial(t)
	for i := range maxFailedLogins + 1 {
		c.send("l%d LOGIN a@example.com good", i)
		if l := c.line(); !strings.HasPrefix(l, fmt.Sprintf("l%d NO [UNAVAILABLE]", i)) {
			t.Fatalf("login %d: %q", i, l)
		}
	}
	c.ok("n", "NOOP") // Not counted as failed logins.
	logs := p.logs.String()
	if !strings.Contains(logs, "level=ERROR") || !strings.Contains(logs, "status=403") || !strings.Contains(logs, "8f00000000000000-AMS") {
		t.Fatalf("logs: %s", logs)
	}
}

// A keyword go-imap cannot write used to cut a FETCH response off mid-line,
// which broke the folder for every mail app. Such keywords are left out.
func TestFetchLeavesOutUnwritableFlags(t *testing.T) {
	flags := []string{`\Seen`, "$Label1", "café", "€uro", "a\u0085b", "two words", `x\y`}
	// Every keyword of one character up to U+07FF, plus a few longer ones:
	// none may break the response.
	for r := rune(0x21); r < 0x800; r++ {
		flags = append(flags, "k"+string(r))
	}
	data, _ := json.Marshal(flags)
	fw := newFakeWorker()
	fw.flags = string(data)
	p := startProxy(t, fw)
	c := p.dial(t)
	c.selectInbox(fw)
	lines := c.ok("f", "FETCH 1 (UID FLAGS)")
	if len(lines) != 1 || !strings.HasPrefix(lines[0], `* 1 FETCH (UID 1 FLAGS (\Seen $Label1 café k`) || !strings.HasSuffix(lines[0], "))") {
		t.Fatalf("FETCH: %q", lines)
	}
	for _, bad := range []string{"€uro", "a\u0085b", "two", `x\y`, "k\u0085", "k(", "k*"} {
		if strings.Contains(lines[0], " "+bad) {
			t.Errorf("FETCH wrote %q", bad)
		}
	}
	// STORE answers with the flags the Worker returns.
	lines = c.ok("s", `STORE 1 +FLAGS (\Flagged)`)
	if len(lines) != 1 || !strings.HasPrefix(lines[0], `* 1 FETCH (FLAGS (\Seen $Label1 café k`) || !strings.HasSuffix(lines[0], "))") {
		t.Fatalf("STORE: %q", lines)
	}
}

func TestWritableFlag(t *testing.T) {
	in := []string{`\Seen`, `\*`, "", `\`, "$Forwarded", "café", "€uro", "a\u0085b", "a b", "a]", "a%", `a"b`, `a\b`, "a\x7f", "a\tb", "日本"}
	got := toIMAPFlags(in)
	// "日本" is E6 97 A5 E6 9C AC: 0x97 is a C1 control byte to go-imap.
	want := []imap.Flag{`\Seen`, `\`, "$Forwarded", "café"}
	if !slices.Equal(got, want) {
		t.Fatalf("toIMAPFlags(%q) = %q, want %q", in, got, want)
	}
}
