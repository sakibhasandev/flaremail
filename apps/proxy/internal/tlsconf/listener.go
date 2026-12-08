package tlsconf

import (
	"context"
	"crypto/tls"
	"errors"
	"log/slog"
	"net"
	"time"
)

// HandshakeTimeout bounds the TLS handshake on the implicit-TLS ports. The
// certificate lookup during a handshake does not wait for Let's Encrypt to
// issue the first certificate (see Provider.acmeCert), so the handshake's
// goroutine ends with it.
const HandshakeTimeout = 30 * time.Second

// Listen listens for implicit-TLS connections on addr. See NewListener.
func Listen(addr string, config *tls.Config, log *slog.Logger) (net.Listener, error) {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, err
	}
	return NewListener(ln, config, HandshakeTimeout, log), nil
}

// NewListener returns a listener whose Accept hands out *tls.Conn
// connections that have completed their handshake.
//
// With tls.Listen the handshake happens on the first read or write, without
// a deadline (servers set theirs for commands, not for the handshake), so a
// client that connects and sends nothing would hold a goroutine and a file
// descriptor forever. Here each handshake runs in its own goroutine, so one
// slow client does not hold up the others, and is given up after timeout.
// The connection has no deadline left once Accept returns it.
func NewListener(inner net.Listener, config *tls.Config, timeout time.Duration, log *slog.Logger) net.Listener {
	ctx, cancel := context.WithCancel(context.Background())
	l := &handshakeListener{
		Listener: inner,
		config:   config,
		timeout:  timeout,
		log:      log,
		ctx:      ctx,
		cancel:   cancel,
		ready:    make(chan net.Conn),
		failed:   make(chan error),
	}
	go l.acceptLoop()
	return l
}

type handshakeListener struct {
	net.Listener
	config  *tls.Config
	timeout time.Duration
	log     *slog.Logger

	ctx    context.Context // done once Close is called
	cancel context.CancelFunc
	ready  chan net.Conn
	failed chan error
}

func (l *handshakeListener) acceptLoop() {
	for {
		raw, err := l.Listener.Accept()
		if err != nil {
			// Pass every error on: the server decides whether to retry.
			select {
			case l.failed <- err:
			case <-l.ctx.Done():
				return
			}
			if errors.Is(err, net.ErrClosed) {
				return
			}
			continue
		}
		go l.handshake(raw)
	}
}

func (l *handshakeListener) handshake(raw net.Conn) {
	conn := tls.Server(raw, l.config)
	ctx, cancel := context.WithTimeout(l.ctx, l.timeout)
	err := conn.HandshakeContext(ctx)
	cancel()
	if err != nil {
		if l.log != nil {
			l.log.Debug("TLS handshake failed", "remote", raw.RemoteAddr().String(), "err", err)
		}
		raw.Close()
		return
	}
	select {
	case l.ready <- conn:
	case <-l.ctx.Done():
		conn.Close()
	}
}

func (l *handshakeListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.ready:
		return c, nil
	case err := <-l.failed:
		return nil, err
	case <-l.ctx.Done():
		return nil, net.ErrClosed
	}
}

func (l *handshakeListener) Close() error {
	l.cancel()
	return l.Listener.Close()
}
