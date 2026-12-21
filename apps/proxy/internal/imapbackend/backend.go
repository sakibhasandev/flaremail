// Package imapbackend serves IMAP4rev1 (with IDLE, UIDPLUS, MOVE,
// SPECIAL-USE, CONDSTORE and QRESYNC) by turning each command into calls to
// the flaremail API.
//
// A session keeps only per-connection state in memory: the login, the
// selected folder and the client's view of its UIDs (sequence numbers).
package imapbackend

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"sync"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
)

// MaxMessageBytes is the largest message the Worker accepts.
const MaxMessageBytes = 25 * 1024 * 1024

// Backend creates IMAP sessions that use the API.
type Backend struct {
	API *api.Client
	Log *slog.Logger
}

// Caps are the capabilities the server advertises (IDLE, ENABLE, UNSELECT,
// SASL-IR and LITERAL- are added by imapserver).
//
// LITERAL+ is left out on purpose. imapserver refuses an APPEND over
// AppendLimit (and any other literal it will not take) without reading it, so
// the bytes of a non-synchronizing literal that follows would be run as
// commands. With LITERAL- only, mail apps send literals over 4096 bytes as
// synchronizing literals, and wait for the go-ahead that a refusal never sends.
var Caps = imap.CapSet{
	imap.CapIMAP4rev1:    {},
	imap.CapNamespace:    {},
	imap.CapUIDPlus:      {},
	imap.CapMove:         {},
	imap.CapSpecialUse:   {},
	imap.CapChildren:     {},
	imap.CapListExtended: {},
	imap.CapListStatus:   {},
	imap.CapStatusSize:   {},
	imap.CapCondStore:    {},
	imap.CapQResync:      {},
}

// NewServer returns an IMAP server. Connections must already be TLS
// (implicit TLS on port 993): logins are refused on plain connections.
func (b *Backend) NewServer() *imapserver.Server {
	return imapserver.New(&imapserver.Options{
		NewSession: func(conn *imapserver.Conn) (imapserver.Session, *imapserver.GreetingData, error) {
			return b.newSession(conn), nil, nil
		},
		Caps:   Caps,
		Logger: slog.NewLogLogger(b.Log.Handler(), slog.LevelWarn),
	})
}

func (b *Backend) newSession(conn *imapserver.Conn) *session {
	ip := ""
	if nc := conn.NetConn(); nc != nil {
		ip = remoteIP(nc.RemoteAddr())
	}
	return &session{
		b:        b,
		conn:     conn,
		clientIP: ip,
		log:      b.Log.With("proto", "imap", "ip", ip),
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

// session is one IMAP connection.
type session struct {
	b        *Backend
	conn     *imapserver.Conn
	clientIP string
	log      *slog.Logger

	api          *api.Session
	watch        *api.Watcher
	folders      folderCache
	sel          *selected
	failedLogins int

	// idle is held while Idle runs; see waitIdle.
	idle sync.Mutex
}

var (
	_ imapserver.Session            = (*session)(nil)
	_ imapserver.SessionMove        = (*session)(nil)
	_ imapserver.SessionNamespace   = (*session)(nil)
	_ imapserver.SessionAppendLimit = (*session)(nil)
)

// callTimeout bounds one API call.
const callTimeout = 5 * time.Minute

// ctx returns a context for one API call.
func (s *session) ctx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), callTimeout)
}

// waitIdle waits until a finished IDLE command no longer uses the session.
//
// imapserver runs Idle in its own goroutine and waits for it after DONE, but
// not when the client disconnects or sends something else: then it goes on to
// Poll, Close or the next command while Idle may still be syncing. Idle holds
// s.idle while it runs and returns at once if it only starts after its stop
// channel was closed, which imapserver does before it moves on. So every
// method that uses the selected folder or the watcher calls waitIdle first.
func (s *session) waitIdle() {
	s.idle.Lock()
	s.idle.Unlock() // Only waiting for Idle to let go.
}

func (s *session) Close() error {
	s.waitIdle()
	if s.watch != nil {
		s.watch.Close()
		s.watch = nil
	}
	if s.api != nil {
		s.log.Info("logout")
	}
	return nil
}

// failedLoginDelay slows down each failed login, and maxFailedLogins ends the
// connection, as POP3 and SMTP do: guessing passwords takes a new connection
// every few tries, and every try reaches the Worker's throttle.
var failedLoginDelay = time.Second

const maxFailedLogins = 3

func (s *session) Login(username, password string) error {
	ctx, cancel := s.ctx()
	defer cancel()
	sess, err := s.b.API.Login(ctx, username, password, s.clientIP, "imap")
	if err != nil {
		if status, ok := api.Intercepted(err); ok {
			s.log.Error("login refused in front of the API: check the WAF and IP access rules of the API's hostname", "address", username, "status", status, "err", err)
			return noError(imap.ResponseCodeUnavailable, "The mail service is unavailable, try again later")
		}
		switch api.Code(err) {
		case "unauthorized", "bad_request", "forbidden":
			s.log.Info("login failed", "address", username)
			s.failedLogins++
			time.Sleep(failedLoginDelay)
			if s.failedLogins >= maxFailedLogins {
				// imapserver has no way to send the tagged NO first: BYE
				// carries the reason, and the connection ends.
				_ = s.conn.Bye("Too many failed logins: check the address and app password")
			}
			return imapserver.ErrAuthFailed
		case "rate_limited":
			s.log.Warn("login throttled", "address", username)
			return noError(imap.ResponseCodeUnavailable, "Too many failed logins, try again later")
		}
		s.log.Error("login error", "address", username, "err", err)
		return noError(imap.ResponseCodeUnavailable, "The mail service is unavailable, try again later")
	}
	s.api = sess
	s.log = s.log.With("address", sess.Address())
	s.log.Info("login")
	return nil
}

// startWatch opens the live-updates WebSocket if it is not open yet.
func (s *session) startWatch() {
	if s.watch == nil && s.api != nil {
		s.watch = s.api.Watch(s.log)
	}
}

func (s *session) Namespace() (*imap.NamespaceData, error) {
	return &imap.NamespaceData{Personal: []imap.NamespaceDescriptor{{Prefix: "", Delim: delim}}}, nil
}

func (s *session) AppendLimit() uint32 { return MaxMessageBytes }

// imapErr turns an API or network error into an IMAP NO response.
func (s *session) imapErr(err error, what string) error {
	if err == nil {
		return nil
	}
	var imapError *imap.Error
	if errors.As(err, &imapError) {
		return err
	}
	var apiErr *api.Error
	if !errors.As(err, &apiErr) {
		s.log.Error(what+" failed", "err", err)
		return &imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeUnavailable, Text: "The mail service is unavailable, try again later"}
	}
	resp := &imap.Error{Type: imap.StatusResponseTypeNo, Text: apiErr.Message}
	switch apiErr.Code {
	case api.CodeIntercepted:
		s.log.Error(what+" refused in front of the API: check the WAF and IP access rules of the API's hostname", "status", apiErr.Status, "err", err)
		resp.Code = imap.ResponseCodeUnavailable
		resp.Text = "The mail service is unavailable, try again later"
	case "not_found":
		resp.Code = imap.ResponseCodeNonExistent
	case "conflict":
		resp.Code = imap.ResponseCodeAlreadyExists
	case "payload_too_large":
		resp.Code = imap.ResponseCodeTooBig
	case "mailbox_full":
		resp.Code = imap.ResponseCodeOverQuota
	case "rate_limited":
		resp.Code = imap.ResponseCodeLimit
	case "forbidden":
		resp.Code = imap.ResponseCodeNoPerm
	case "bad_request":
		resp.Code = imap.ResponseCodeCannot
	case "unauthorized":
		// The app password was revoked or the mailbox disabled.
		_ = s.loginRevoked()
		resp.Code = imap.ResponseCodeAuthenticationFailed
	default:
		s.log.Error(what+" failed", "err", err)
		resp.Code = imap.ResponseCodeUnavailable
	}
	return resp
}

func noError(code imap.ResponseCode, text string) error {
	return &imap.Error{Type: imap.StatusResponseTypeNo, Code: code, Text: text}
}

var errReadOnly = noError(imap.ResponseCodeCannot, "The folder is open read-only")
