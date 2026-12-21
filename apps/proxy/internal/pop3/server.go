// Package pop3 serves POP3 (RFC 1939, with UIDL, TOP and CAPA) over
// implicit TLS. It shows only the inbox; the message list is fixed at login,
// and DELE moves messages to Trash when the session ends with QUIT.
package pop3

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
	"github.com/flaremail/flaremail/apps/proxy/internal/uidset"
)

// idleTimeout is RFC 1939's autologout timer (at least 10 minutes).
const idleTimeout = 10 * time.Minute

// writeTimeout is how long the client may take to accept each write. The
// deadline moves on with every write, so a large RETR on a slow link can take
// as long as it needs while a client that stops reading is cut off.
var writeTimeout = 5 * time.Minute

// Server is a POP3 server. Listeners passed to Serve must hand out TLS
// connections; the server never accepts a password on a plain connection.
type Server struct {
	API *api.Client
	Log *slog.Logger

	mu        sync.Mutex
	listeners map[net.Listener]struct{}
	conns     map[net.Conn]struct{}
	closed    bool
	wg        sync.WaitGroup
}

// Serve accepts connections until the listener is closed.
func (s *Server) Serve(ln net.Listener) error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return net.ErrClosed
	}
	if s.listeners == nil {
		s.listeners = map[net.Listener]struct{}{}
		s.conns = map[net.Conn]struct{}{}
	}
	s.listeners[ln] = struct{}{}
	s.mu.Unlock()
	var delay time.Duration
	for {
		nc, err := ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return nil
			}
			if retryAccept(err) {
				delay = max(5*time.Millisecond, min(delay*2, time.Second))
				s.Log.Warn("pop3: accept failed", "err", err, "retry_in", delay)
				time.Sleep(delay)
				continue
			}
			return err
		}
		delay = 0
		s.mu.Lock()
		if s.closed {
			// Close ran while this connection was being accepted.
			s.mu.Unlock()
			nc.Close()
			return nil
		}
		s.conns[nc] = struct{}{}
		s.wg.Add(1)
		s.mu.Unlock()
		go func() {
			defer func() {
				nc.Close()
				s.mu.Lock()
				delete(s.conns, nc)
				s.mu.Unlock()
				s.wg.Done()
			}()
			s.handle(nc)
		}()
	}
}

// retryAccept reports whether an Accept error passes, as net/http treats
// it: a timeout, running out of file descriptors, or a connection that was
// reset before it could be accepted.
func retryAccept(err error) bool {
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return true
	}
	for _, errno := range []syscall.Errno{syscall.EMFILE, syscall.ENFILE, syscall.ECONNABORTED, syscall.ECONNRESET, syscall.EINTR} {
		if errors.Is(err, errno) {
			return true
		}
	}
	return false
}

// Close closes the listeners and every open connection.
func (s *Server) Close() error {
	s.mu.Lock()
	s.closed = true
	for ln := range s.listeners {
		ln.Close()
	}
	for c := range s.conns {
		c.Close()
	}
	s.mu.Unlock()
	s.wg.Wait()
	return nil
}

type message struct {
	id        string
	uid       uint32
	size      int64
	deleted   bool
	retrieved bool
}

type conn struct {
	srv *Server
	nc  net.Conn
	br  *bufio.Reader
	bw  *bufio.Writer
	log *slog.Logger
	ip  string

	user    string
	sess    *api.Session
	inbox   int64
	valid   uint32
	msgs    []message
	authBad int
}

func (s *Server) handle(nc net.Conn) {
	ip := remoteIP(nc.RemoteAddr())
	c := &conn{
		srv: s,
		nc:  nc,
		br:  bufio.NewReader(nc),
		bw:  bufio.NewWriter(deadlineWriter{nc}),
		log: s.Log.With("proto", "pop3", "ip", ip),
		ip:  ip,
	}
	if err := c.reply(true, "flaremail POP3 ready"); err != nil {
		return
	}
	for {
		_ = nc.SetReadDeadline(time.Now().Add(idleTimeout))
		line, err := readLine(c.br)
		if err != nil {
			if errors.Is(err, errLineTooLong) {
				_ = c.reply(false, "Line too long")
			}
			return
		}
		quit, err := c.dispatch(parseCommand(line))
		if err != nil || quit {
			return
		}
	}
}

func remoteIP(addr net.Addr) string {
	if tcp, ok := addr.(*net.TCPAddr); ok {
		return tcp.IP.String()
	}
	if addr == nil {
		return ""
	}
	host, _, err := net.SplitHostPort(addr.String())
	if err != nil {
		return addr.String()
	}
	return host
}

// writeChunk is the most written under one deadline. bufio passes on
// writes larger than its buffer (such as TOP's whole answer) in one call.
const writeChunk = 32 * 1024

// deadlineWriter writes in chunks, each with a fresh write deadline.
type deadlineWriter struct{ nc net.Conn }

func (w deadlineWriter) Write(p []byte) (int, error) {
	written := 0
	for len(p) > 0 {
		_ = w.nc.SetWriteDeadline(time.Now().Add(writeTimeout))
		n, err := w.nc.Write(p[:min(len(p), writeChunk)])
		written += n
		if err != nil {
			return written, err
		}
		p = p[n:]
	}
	return written, nil
}

func (c *conn) flush() error {
	return c.bw.Flush()
}

// reply writes a one-line +OK or -ERR response.
func (c *conn) reply(ok bool, text string) error {
	status := "+OK"
	if !ok {
		status = "-ERR"
	}
	if text != "" {
		status += " " + text
	}
	c.bw.WriteString(status + "\r\n")
	return c.flush()
}

// multi writes a +OK response followed by lines and the terminating ".".
func (c *conn) multi(text string, lines []string) error {
	c.bw.WriteString("+OK " + text + "\r\n")
	d := newDotWriter(c.bw)
	for _, l := range lines {
		io.WriteString(d, l+"\r\n")
	}
	d.Close()
	return c.flush()
}

var capabilities = []string{
	"USER",
	"SASL PLAIN",
	"TOP",
	"UIDL",
	"RESP-CODES",
	"AUTH-RESP-CODE",
	"PIPELINING",
	"EXPIRE NEVER",
	"IMPLEMENTATION flaremail",
}

func (c *conn) ctx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 5*time.Minute)
}

// dispatch runs one command and reports whether the session is over.
func (c *conn) dispatch(cmd command) (bool, error) {
	if cmd.name == "QUIT" {
		return true, c.quit()
	}
	if cmd.name == "CAPA" {
		return false, c.multi("Capability list follows", capabilities)
	}
	if cmd.name == "NOOP" && c.sess != nil {
		return false, c.reply(true, "")
	}
	if c.sess == nil {
		return c.authorization(cmd)
	}
	return false, c.transaction(cmd)
}

// ---------------------------------------------------------------- authorization

func (c *conn) authorization(cmd command) (bool, error) {
	switch cmd.name {
	case "USER":
		if cmd.rest == "" {
			return false, c.reply(false, "USER needs an email address")
		}
		c.user = cmd.rest
		return false, c.reply(true, "Send the app password with PASS")
	case "PASS":
		if c.user == "" {
			return false, c.reply(false, "Send USER first")
		}
		user := c.user
		c.user = ""
		return c.login(user, cmd.rest)
	case "AUTH":
		return c.auth(cmd)
	case "APOP", "STLS":
		return false, c.reply(false, "Not supported")
	default:
		return false, c.reply(false, "Log in first")
	}
}

func (c *conn) auth(cmd command) (bool, error) {
	if len(cmd.args) == 0 {
		// RFC 5034: list the mechanisms.
		return false, c.multi("Mechanisms follow", []string{"PLAIN"})
	}
	if !strings.EqualFold(cmd.args[0], "PLAIN") {
		return false, c.reply(false, "Only AUTH PLAIN is supported")
	}
	encoded := ""
	if len(cmd.args) > 1 {
		encoded = cmd.args[1]
	} else {
		c.bw.WriteString("+ \r\n")
		if err := c.flush(); err != nil {
			return true, err
		}
		line, err := readLine(c.br)
		if err != nil {
			return true, err
		}
		encoded = strings.TrimSpace(line)
	}
	if encoded == "*" {
		return false, c.reply(false, "AUTH cancelled")
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return false, c.reply(false, "Invalid base64")
	}
	parts := bytes.Split(raw, []byte{0})
	if len(parts) != 3 {
		return false, c.reply(false, "Invalid PLAIN response")
	}
	identity, user, pass := string(parts[0]), string(parts[1]), string(parts[2])
	if identity != "" && identity != user {
		return false, c.reply(false, "[AUTH] Logging in as another user is not supported")
	}
	return c.login(user, pass)
}

func (c *conn) login(user, pass string) (bool, error) {
	ctx, cancel := c.ctx()
	defer cancel()
	sess, err := c.srv.API.Login(ctx, user, pass, c.ip, "pop3")
	if err != nil {
		if status, ok := api.Intercepted(err); ok {
			c.log.Error("login refused in front of the API: check the WAF and IP access rules of the API's hostname", "address", user, "status", status, "err", err)
			return false, c.reply(false, "[SYS/TEMP] The mail service is unavailable, try again later")
		}
		switch api.Code(err) {
		case "unauthorized", "bad_request", "forbidden":
			c.log.Info("login failed", "address", user)
			c.authBad++
			time.Sleep(time.Second)
			if c.authBad >= 3 {
				_ = c.reply(false, "[AUTH] Invalid address or app password")
				return true, nil
			}
			return false, c.reply(false, "[AUTH] Invalid address or app password")
		case "rate_limited":
			c.log.Warn("login throttled", "address", user)
			return false, c.reply(false, "[SYS/TEMP] Too many failed logins, try again later")
		}
		c.log.Error("login error", "address", user, "err", err)
		return false, c.reply(false, "[SYS/TEMP] The mail service is unavailable, try again later")
	}
	c.log = c.log.With("address", sess.Address())
	if err := c.loadInbox(ctx, sess); err != nil {
		c.log.Error("listing inbox failed", "err", err)
		return false, c.reply(false, "[SYS/TEMP] Could not read the inbox, try again later")
	}
	c.sess = sess
	var total int64
	for _, m := range c.msgs {
		total += m.size
	}
	c.log.Info("login", "messages", len(c.msgs))
	return false, c.reply(true, fmt.Sprintf("%d messages (%d octets)", len(c.msgs), total))
}

// loadInbox fixes the message list for the session.
func (c *conn) loadInbox(ctx context.Context, sess *api.Session) error {
	fu, err := sess.FolderUIDs(ctx, api.RoleInbox)
	if err != nil {
		return err
	}
	c.inbox, c.valid = fu.FolderID, fu.UIDValidity
	c.msgs = nil
	if fu.UIDs == "" {
		return nil
	}
	err = sess.FetchEach(ctx, api.FetchQuery{Folder: api.FolderRef(fu.FolderID), UIDs: fu.UIDs, Limit: 5000}, func(page []api.Message) error {
		for _, m := range page {
			c.msgs = append(c.msgs, message{id: m.ID, uid: m.UID, size: m.Size})
		}
		return nil
	})
	return err
}

// ---------------------------------------------------------------- transaction

// msg returns the message numbered by arg, or an error text.
func (c *conn) msg(arg string) (*message, string) {
	n, err := strconv.Atoi(arg)
	if err != nil || n < 1 || n > len(c.msgs) {
		return nil, "No such message"
	}
	m := &c.msgs[n-1]
	if m.deleted {
		return nil, "Message " + arg + " is deleted"
	}
	return m, ""
}

func (c *conn) uidl(m *message) string {
	return fmt.Sprintf("%d.%d", c.valid, m.uid)
}

func (c *conn) transaction(cmd command) error {
	switch cmd.name {
	case "STAT":
		n, total := 0, int64(0)
		for _, m := range c.msgs {
			if !m.deleted {
				n++
				total += m.size
			}
		}
		return c.reply(true, fmt.Sprintf("%d %d", n, total))
	case "LIST", "UIDL":
		value := func(m *message) string {
			if cmd.name == "LIST" {
				return strconv.FormatInt(m.size, 10)
			}
			return c.uidl(m)
		}
		if len(cmd.args) > 0 {
			m, problem := c.msg(cmd.args[0])
			if m == nil {
				return c.reply(false, problem)
			}
			return c.reply(true, cmd.args[0]+" "+value(m))
		}
		var lines []string
		for i := range c.msgs {
			if !c.msgs[i].deleted {
				lines = append(lines, strconv.Itoa(i+1)+" "+value(&c.msgs[i]))
			}
		}
		return c.multi("Listing follows", lines)
	case "RETR":
		if len(cmd.args) != 1 {
			return c.reply(false, "RETR needs a message number")
		}
		m, problem := c.msg(cmd.args[0])
		if m == nil {
			return c.reply(false, problem)
		}
		return c.retr(m)
	case "TOP":
		if len(cmd.args) != 2 {
			return c.reply(false, "TOP needs a message number and a line count")
		}
		m, problem := c.msg(cmd.args[0])
		if m == nil {
			return c.reply(false, problem)
		}
		n, err := strconv.Atoi(cmd.args[1])
		if err != nil || n < 0 {
			return c.reply(false, "Invalid line count")
		}
		return c.top(m, n)
	case "DELE":
		if len(cmd.args) != 1 {
			return c.reply(false, "DELE needs a message number")
		}
		m, problem := c.msg(cmd.args[0])
		if m == nil {
			return c.reply(false, problem)
		}
		m.deleted = true
		return c.reply(true, "Message "+cmd.args[0]+" deleted")
	case "RSET":
		for i := range c.msgs {
			c.msgs[i].deleted = false
		}
		return c.reply(true, "")
	case "USER", "PASS", "AUTH":
		return c.reply(false, "Already logged in")
	default:
		return c.reply(false, "Unknown command")
	}
}

// retr streams a whole message. It has no overall time limit: the stream
// fails when the Worker stalls, and the connection when the client does.
func (c *conn) retr(m *message) error {
	rc, err := c.sess.Raw(context.Background(), m.id, 0, -1)
	if err != nil {
		return c.apiFailure(err)
	}
	defer rc.Close()
	c.bw.WriteString(fmt.Sprintf("+OK %d octets\r\n", m.size))
	d := newDotWriter(c.bw)
	if _, err := io.Copy(d, rc); err != nil {
		// The response cannot be completed; drop the connection.
		c.log.Error("RETR transfer failed", "err", err)
		return err
	}
	if err := d.Close(); err != nil {
		return err
	}
	m.retrieved = true
	return c.flush()
}

// topPrefetch is how much of a message TOP reads first; most headers fit.
const topPrefetch = 64 * 1024

// top sends a message's header and its first n body lines.
func (c *conn) top(m *message, n int) error {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	var out bytes.Buffer
	tw := &topWriter{w: &out, n: n}
	// A message has at most one line per byte; clamping first keeps the
	// estimate from overflowing for huge counts.
	end := min(m.size, topPrefetch+min(int64(n), m.size)*1024)
	read := func(start, end int64) error {
		rc, err := c.sess.Raw(ctx, m.id, start, end)
		if err != nil {
			return err
		}
		defer rc.Close()
		_, err = io.Copy(tw, rc)
		if errors.Is(err, errTopDone) {
			return nil
		}
		return err
	}
	err := read(0, end)
	if err == nil && !tw.done() && end < m.size {
		// Not enough in the first part: read on from where it stopped.
		err = read(end, -1)
	}
	if err != nil {
		return c.apiFailure(err)
	}
	c.bw.WriteString("+OK\r\n")
	d := newDotWriter(c.bw)
	d.Write(out.Bytes())
	d.Close()
	return c.flush()
}

func (c *conn) apiFailure(err error) error {
	if api.Code(err) == "not_found" {
		return c.reply(false, "The message no longer exists")
	}
	c.log.Error("API call failed", "err", err)
	return c.reply(false, "[SYS/TEMP] The mail service is unavailable, try again later")
}

// quit ends the session. After a login this is the UPDATE state: retrieved
// messages are marked seen and deleted ones are moved to Trash.
func (c *conn) quit() error {
	if c.sess == nil {
		return c.reply(true, "Bye")
	}
	var seen, deleted []uint32
	for _, m := range c.msgs {
		if m.retrieved {
			seen = append(seen, m.uid)
		}
		if m.deleted {
			deleted = append(deleted, m.uid)
		}
	}
	ctx, cancel := c.ctx()
	defer cancel()
	ok := true
	if len(seen) > 0 {
		_, err := c.sess.Batch(ctx, api.BatchRequest{
			Action:   api.BatchFlags,
			FolderID: c.inbox,
			UIDs:     uidset.Format(seen),
			Flags:    &api.FlagChange{Add: []string{`\Seen`}},
		})
		if err != nil {
			c.log.Warn("marking retrieved messages seen failed", "err", err)
		}
	}
	if len(deleted) > 0 {
		trash, err := c.sess.GetFolder(ctx, api.RoleTrash)
		if err == nil {
			_, err = c.sess.Batch(ctx, api.BatchRequest{
				Action:     api.BatchMove,
				FolderID:   c.inbox,
				UIDs:       uidset.Format(deleted),
				ToFolderID: trash.ID,
			})
		}
		if err != nil {
			c.log.Error("moving deleted messages to Trash failed", "err", err)
			ok = false
		}
	}
	c.log.Info("logout", "deleted", len(deleted), "retrieved", len(seen))
	if !ok {
		return c.reply(false, "[SYS/TEMP] Some deleted messages were not removed")
	}
	if len(deleted) == 0 {
		return c.reply(true, "Bye")
	}
	return c.reply(true, fmt.Sprintf("Bye (%d moved to Trash)", len(deleted)))
}
