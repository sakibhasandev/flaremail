package tlsconf

import (
	"bufio"
	"crypto/tls"
	"errors"
	"net"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/acme"

	"github.com/flaremail/flaremail/apps/proxy/internal/testcert"
)

func TestWarmRetry(t *testing.T) {
	if got := warmRetry(0); got != time.Minute {
		t.Fatalf("first wait %v", got)
	}
	prev := time.Duration(0)
	for attempt := range 200 {
		wait := warmRetry(attempt)
		if wait <= 0 || wait > time.Hour || wait < prev {
			t.Fatalf("attempt %d: wait %v after %v", attempt, wait, prev)
		}
		prev = wait
	}
	if prev != time.Hour {
		t.Fatalf("longest wait %v", prev)
	}
}

func TestListenerDropsSilentClients(t *testing.T) {
	serverTLS, clientTLS := testcert.Configs(t)
	inner, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	const timeout = 200 * time.Millisecond
	ln := NewListener(inner, serverTLS, timeout, nil)
	defer ln.Close()
	addr := ln.Addr().String()

	// A client that connects and never starts the handshake.
	silent, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()

	// It does not hold up the next client.
	accepted := make(chan net.Conn, 1)
	go func() {
		if c, err := ln.Accept(); err == nil {
			accepted <- c
		}
	}()
	client, err := tls.Dial("tcp", addr, clientTLS)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	var server net.Conn
	select {
	case server = <-accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("Accept did not return the TLS client")
	}
	defer server.Close()
	if tc, ok := server.(*tls.Conn); !ok || !tc.ConnectionState().HandshakeComplete {
		t.Fatalf("Accept returned %T without a completed handshake", server)
	}

	// The silent client is dropped once the handshake times out.
	_ = silent.SetReadDeadline(time.Now().Add(5 * time.Second))
	var ne net.Error
	if _, err := silent.Read(make([]byte, 1)); err == nil || errors.As(err, &ne) && ne.Timeout() {
		t.Fatalf("the silent client was not dropped: %v", err)
	}

	// The accepted connection has no deadline left from the handshake.
	time.Sleep(2 * timeout)
	go func() { _, _ = server.Write([]byte("hello\n")) }()
	_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
	if line, err := bufio.NewReader(client).ReadString('\n'); err != nil || line != "hello\n" {
		t.Fatalf("after the handshake: %q, %v", line, err)
	}
}

func TestListenerClose(t *testing.T) {
	serverTLS, _ := testcert.Configs(t)
	inner, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln := NewListener(inner, serverTLS, time.Minute, nil)
	// A handshake in progress when the listener closes.
	silent, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()
	time.Sleep(50 * time.Millisecond)

	errc := make(chan error, 1)
	go func() {
		_, err := ln.Accept()
		errc <- err
	}()
	if err := ln.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-errc:
		if !errors.Is(err, net.ErrClosed) {
			t.Fatalf("Accept after Close: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Accept did not return after Close")
	}
	_ = silent.SetReadDeadline(time.Now().Add(5 * time.Second))
	var ne net.Error
	if _, err := silent.Read(make([]byte, 1)); err == nil || errors.As(err, &ne) && ne.Timeout() {
		t.Fatalf("the pending handshake was not ended by Close: %v", err)
	}
}

func TestACMECertFailsFastWhileObtaining(t *testing.T) {
	issued := &tls.Certificate{}
	release := make(chan struct{})
	var calls atomic.Int32
	p := &Provider{fetch: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
		calls.Add(1)
		if hello.ServerName == "warm" {
			<-release // Let's Encrypt taking its time
		}
		return issued, nil
	}}
	p.getCert = func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
		return p.acmeCert(hello, false)
	}

	warmed := make(chan error, 1)
	go func() {
		_, err := p.acmeCert(&tls.ClientHelloInfo{ServerName: "warm"}, true)
		warmed <- err
	}()
	for calls.Load() == 0 {
		time.Sleep(time.Millisecond)
	}

	// A handshake while the certificate is being obtained fails at once.
	done := make(chan error, 1)
	go func() {
		_, err := p.getCert(&tls.ClientHelloInfo{ServerName: "client"})
		done <- err
	}()
	select {
	case err := <-done:
		if !errors.Is(err, errCertPending) {
			t.Fatalf("handshake during issuance: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("handshake waited for the issuance")
	}
	// A TLS-ALPN-01 challenge lookup still goes through.
	if _, err := p.getCert(&tls.ClientHelloInfo{ServerName: "client", SupportedProtos: []string{acme.ALPNProto}}); err != nil {
		t.Fatalf("challenge lookup: %v", err)
	}

	close(release)
	if err := <-warmed; err != nil {
		t.Fatal(err)
	}
	// Once there is a certificate, lookups go to autocert, even concurrent ones.
	p.obtaining.Lock()
	defer p.obtaining.Unlock()
	if cert, err := p.getCert(&tls.ClientHelloInfo{ServerName: "client"}); err != nil || cert != issued {
		t.Fatalf("after issuance: %v, %v", cert, err)
	}
}
