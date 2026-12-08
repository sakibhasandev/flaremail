package api

import (
	"context"
	"encoding/json"
	"log/slog"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// Watcher holds the mailbox's live-updates WebSocket open and records which
// folders changed. It reconnects with backoff until it is closed, or until
// the Worker no longer accepts the login (see Err).
//
// Callers compare stamps: a folder's stamp changes whenever the Worker
// reports a change in it, and every stamp changes when the socket
// (re)connects, because changes may have been missed while it was down.
type Watcher struct {
	s      *Session
	log    *slog.Logger
	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}
	notify chan struct{}

	mu         sync.Mutex
	live       bool
	gen        uint64
	folderGen  map[int64]uint64
	foldersGen uint64
	err        error
}

const (
	pingInterval = 30 * time.Second
	readTimeout  = 90 * time.Second
)

// Reconnection waits (vars so tests can shorten them).
var (
	retryFirst = time.Second
	retryMax   = 2 * time.Minute
	// retryLimited is the least wait after the Worker throttled the login.
	// Throttled attempts do not count as failures, but retrying sooner is
	// pointless: the throttle lasts minutes.
	retryLimited = 5 * time.Minute
)

// Watch starts a Watcher for the session's mailbox.
func (s *Session) Watch(log *slog.Logger) *Watcher {
	ctx, cancel := context.WithCancel(context.Background())
	w := &Watcher{
		s:         s,
		log:       log,
		ctx:       ctx,
		cancel:    cancel,
		done:      make(chan struct{}),
		notify:    make(chan struct{}, 1),
		folderGen: make(map[int64]uint64),
	}
	go w.run()
	return w
}

// Close stops the watcher and waits for it to finish.
func (w *Watcher) Close() {
	w.cancel()
	<-w.done
}

// Notify receives a value after any change is recorded.
func (w *Watcher) Notify() <-chan struct{} { return w.notify }

// Stamp reports whether the socket is connected, and the folder's stamp.
func (w *Watcher) Stamp(folderID int64) (live bool, stamp uint64) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.live, w.gen + w.folderGen[folderID]
}

// Err reports why the watcher stopped by itself: an error for which
// IsUnauthorized is true once the Worker no longer accepts the login (the app
// password was revoked or the mailbox disabled). It is nil otherwise.
func (w *Watcher) Err() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.err
}

// FoldersStamp changes whenever folders may have been created, renamed or
// deleted.
func (w *Watcher) FoldersStamp() (live bool, stamp uint64) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.live, w.gen + w.foldersGen
}

func (w *Watcher) poke() {
	select {
	case w.notify <- struct{}{}:
	default:
	}
}

func (w *Watcher) setLive(live bool) {
	w.mu.Lock()
	w.live = live
	w.gen++
	w.mu.Unlock()
	w.poke()
}

func (w *Watcher) run() {
	defer close(w.done)
	backoff := retryFirst
	for w.ctx.Err() == nil {
		dialCtx, cancel := context.WithTimeout(w.ctx, 30*time.Second)
		conn, err := w.s.DialEvents(dialCtx)
		cancel()
		if err != nil {
			if w.ctx.Err() != nil {
				return
			}
			if IsUnauthorized(err) {
				// Each retry would log in again and count as a failed login
				// toward the Worker's throttle. The session ends instead.
				w.log.Info("live updates: the login is no longer accepted")
				w.stop(err)
				return
			}
			wait := backoff
			if Code(err) == "rate_limited" {
				wait = max(wait, retryLimited)
			}
			w.log.Warn("live updates: connect failed", "err", err, "retry_in", wait)
			select {
			case <-time.After(wait):
			case <-w.ctx.Done():
				return
			}
			backoff = min(backoff*2, retryMax)
			continue
		}
		backoff = retryFirst
		w.serve(conn)
		w.setLive(false)
	}
}

// stop records why the watcher gave up and wakes whoever waits on Notify.
func (w *Watcher) stop(err error) {
	w.mu.Lock()
	w.err = err
	w.live = false
	w.gen++
	w.mu.Unlock()
	w.poke()
}

func (w *Watcher) serve(conn *websocket.Conn) {
	defer conn.CloseNow()
	ctx, cancel := context.WithCancel(w.ctx)
	defer cancel()
	go func() {
		t := time.NewTicker(pingInterval)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				wctx, wcancel := context.WithTimeout(ctx, 10*time.Second)
				err := conn.Write(wctx, websocket.MessageText, []byte("ping"))
				wcancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()
	for {
		rctx, rcancel := context.WithTimeout(ctx, readTimeout)
		_, data, err := conn.Read(rctx)
		rcancel()
		if err != nil {
			if w.ctx.Err() == nil {
				w.log.Debug("live updates: disconnected", "err", err)
			}
			return
		}
		if string(data) == "pong" {
			continue
		}
		var ev LiveEvent
		if json.Unmarshal(data, &ev) != nil {
			continue
		}
		switch ev.Type {
		case "hello":
			w.setLive(true)
		case "changed":
			w.mu.Lock()
			for _, id := range ev.FolderIDs {
				w.folderGen[id]++
			}
			if ev.FoldersChanged {
				w.foldersGen++
			}
			w.mu.Unlock()
			w.poke()
		}
	}
}
