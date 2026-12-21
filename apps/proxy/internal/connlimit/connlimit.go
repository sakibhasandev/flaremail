// Package connlimit caps the number of open connections, in total and per
// client address, across the mail listeners.
//
// Each connection holds memory and a file descriptor until it closes, and
// before login SMTP and POP3 wait up to 10 minutes for a command, so without
// a cap one address could open connections until the host runs out. A
// connection over a limit is closed as soon as it is accepted, before the TLS
// handshake, and the mail app tries again later.
package connlimit

import (
	"log/slog"
	"net"
	"sync"
	"time"
)

// Limiter counts open connections. A zero limit means no limit.
type Limiter struct {
	maxTotal, maxPerIP int
	log                *slog.Logger

	mu      sync.Mutex
	total   int
	perIP   map[string]int
	refused int       // since the last warning
	warned  time.Time // when the last warning was logged
}

// warnEvery spaces out the warnings about refused connections, so a flood
// does not flood the log too.
const warnEvery = time.Minute

// New returns a limiter for at most maxTotal connections, and at most
// maxPerIP from one client address (one /64 for IPv6).
func New(maxTotal, maxPerIP int, log *slog.Logger) *Limiter {
	return &Limiter{maxTotal: maxTotal, maxPerIP: maxPerIP, log: log, perIP: map[string]int{}}
}

// Listener returns a listener whose Accept closes connections over the
// limits at once and counts the others until they are closed. Wrap the plain
// TCP listener, beneath any TLS: servers look for *tls.Conn to tell whether a
// connection is encrypted.
func (l *Limiter) Listener(ln net.Listener) net.Listener {
	return &listener{Listener: ln, l: l}
}

// acquire counts a connection from key, unless that would go over a limit.
func (l *Limiter) acquire(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	reason := ""
	switch {
	case l.maxTotal > 0 && l.total >= l.maxTotal:
		reason = "total"
	case l.maxPerIP > 0 && l.perIP[key] >= l.maxPerIP:
		reason = "per_ip"
	default:
		l.total++
		l.perIP[key]++
		return true
	}
	l.refused++
	if now := time.Now(); now.Sub(l.warned) >= warnEvery && l.log != nil {
		l.log.Warn("too many connections: refusing new ones", "limit", reason, "ip", key,
			"open", l.total, "open_from_ip", l.perIP[key], "max", l.maxTotal, "max_per_ip", l.maxPerIP,
			"refused", l.refused)
		l.warned = now
		l.refused = 0
	}
	return false
}

func (l *Limiter) release(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.total--
	if l.perIP[key] <= 1 {
		delete(l.perIP, key)
	} else {
		l.perIP[key]--
	}
}

// clientKey is the address a connection is counted under: the IP address,
// or for IPv6 its /64, which one client usually has to itself.
func clientKey(addr net.Addr) string {
	var ip net.IP
	switch a := addr.(type) {
	case *net.TCPAddr:
		ip = a.IP
	default:
		if addr == nil {
			return ""
		}
		host, _, err := net.SplitHostPort(addr.String())
		if err != nil {
			return addr.String()
		}
		ip = net.ParseIP(host)
		if ip == nil {
			return host
		}
	}
	if ip4 := ip.To4(); ip4 != nil {
		return ip4.String()
	}
	return ip.Mask(net.CIDRMask(64, 128)).String() + "/64"
}

type listener struct {
	net.Listener
	l *Limiter
}

func (ln *listener) Accept() (net.Conn, error) {
	for {
		c, err := ln.Listener.Accept()
		if err != nil {
			return nil, err
		}
		key := clientKey(c.RemoteAddr())
		if !ln.l.acquire(key) {
			c.Close()
			continue
		}
		return &conn{Conn: c, l: ln.l, key: key}, nil
	}
}

// conn gives its place back when it is closed, once.
type conn struct {
	net.Conn
	l    *Limiter
	key  string
	once sync.Once
}

func (c *conn) Close() error {
	err := c.Conn.Close()
	c.once.Do(func() { c.l.release(c.key) })
	return err
}
