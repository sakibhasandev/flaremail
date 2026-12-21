package connlimit

import (
	"bytes"
	"crypto/tls"
	"io"
	"log/slog"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/flaremail/flaremail/apps/proxy/internal/testcert"
	"github.com/flaremail/flaremail/apps/proxy/internal/tlsconf"
)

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

// serve listens through l and passes on every connection it accepts.
func serve(t *testing.T, l *Limiter) (addr string, accepted <-chan net.Conn) {
	t.Helper()
	inner, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln := l.Listener(inner)
	t.Cleanup(func() { ln.Close() })
	ch := make(chan net.Conn, 16)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			t.Cleanup(func() { c.Close() })
			ch <- c
		}
	}()
	return inner.Addr().String(), ch
}

func dial(t *testing.T, addr string) net.Conn {
	t.Helper()
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func accept(t *testing.T, accepted <-chan net.Conn) net.Conn {
	t.Helper()
	select {
	case c := <-accepted:
		return c
	case <-time.After(5 * time.Second):
		t.Fatal("a connection within the limits was not accepted")
		return nil
	}
}

// refused checks that the server closed c without handing it out.
func refused(t *testing.T, c net.Conn, accepted <-chan net.Conn) {
	t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	if n, err := c.Read(make([]byte, 1)); n != 0 || err == nil {
		t.Fatalf("over the limit: read %d, %v", n, err)
	} else if ne, ok := err.(net.Error); ok && ne.Timeout() {
		t.Fatal("a connection over the limit was left open")
	}
	select {
	case <-accepted:
		t.Fatal("a connection over the limit was handed out")
	default:
	}
}

func TestPerIPLimit(t *testing.T) {
	logs := &syncBuffer{}
	l := New(0, 2, slog.New(slog.NewTextHandler(logs, nil)))
	addr, accepted := serve(t, l)

	dial(t, addr)
	dial(t, addr)
	first := accept(t, accepted)
	accept(t, accepted)
	refused(t, dial(t, addr), accepted)
	refused(t, dial(t, addr), accepted)
	if s := logs.String(); strings.Count(s, "too many connections") != 1 || !strings.Contains(s, "limit=per_ip") || !strings.Contains(s, "ip=127.0.0.1") {
		t.Fatalf("logs: %s", s)
	}

	// Closing a connection gives its place back, once.
	first.Close()
	first.Close()
	dial(t, addr)
	accept(t, accepted)
	refused(t, dial(t, addr), accepted)
}

func TestTotalLimit(t *testing.T) {
	l := New(1, 0, slog.New(slog.NewTextHandler(io.Discard, nil)))
	addr, accepted := serve(t, l)
	dial(t, addr)
	c := accept(t, accepted)
	refused(t, dial(t, addr), accepted)
	c.Close()
	dial(t, addr)
	accept(t, accepted)
}

func TestNoLimits(t *testing.T) {
	l := New(0, 0, nil)
	for range 1000 {
		if !l.acquire("192.0.2.1") {
			t.Fatal("refused without limits")
		}
	}
}

func TestClientKey(t *testing.T) {
	cases := map[string]net.Addr{
		"192.0.2.1":         &net.TCPAddr{IP: net.ParseIP("192.0.2.1"), Port: 1},
		"192.0.2.2":         &net.TCPAddr{IP: net.ParseIP("::ffff:192.0.2.2"), Port: 1},
		"2001:db8:1:2::/64": &net.TCPAddr{IP: net.ParseIP("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), Port: 1},
		"2001:db8:1:3::/64": &net.UDPAddr{IP: net.ParseIP("2001:db8:1:3::1"), Port: 1},
		"":                  nil,
	}
	for want, addr := range cases {
		if got := clientKey(addr); got != want {
			t.Errorf("clientKey(%v) = %q, want %q", addr, got, want)
		}
	}
	// One client's IPv6 addresses count together.
	l := New(0, 1, nil)
	if !l.acquire(clientKey(&net.TCPAddr{IP: net.ParseIP("2001:db8::1")})) || l.acquire(clientKey(&net.TCPAddr{IP: net.ParseIP("2001:db8::2")})) {
		t.Fatal("addresses in one /64 were counted apart")
	}
}

// The proxy puts the limiter beneath TLS: a client stalling its handshake
// holds a place, and the servers still get *tls.Conn, which they check to
// allow logins.
func TestBeneathTLS(t *testing.T) {
	serverTLS, clientTLS := testcert.Configs(t)
	inner, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln := tlsconf.NewListener(New(0, 1, nil).Listener(inner), serverTLS, 300*time.Millisecond, nil)
	t.Cleanup(func() { ln.Close() })
	accepted := make(chan net.Conn, 4)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			t.Cleanup(func() { c.Close() })
			accepted <- c
		}
	}()
	addr := inner.Addr().String()

	// Holds the address's one place, saying nothing. Connections are
	// counted in the order they are accepted, so it comes first.
	silent := dial(t, addr)
	if _, err := tls.Dial("tcp", addr, clientTLS); err == nil {
		t.Fatal("a TLS connection over the limit was accepted")
	}
	// The place comes back once the server sees the close.
	silent.Close()
	var c *tls.Conn
	for deadline := time.Now().Add(5 * time.Second); c == nil; time.Sleep(20 * time.Millisecond) {
		if c, err = tls.Dial("tcp", addr, clientTLS); err != nil && time.Now().After(deadline) {
			t.Fatalf("after the place was given back: %v", err)
		}
	}
	defer c.Close()
	if _, ok := accept(t, accepted).(*tls.Conn); !ok {
		t.Fatal("the server did not get a *tls.Conn")
	}
}
