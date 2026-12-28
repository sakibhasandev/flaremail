// Live updates: a WebSocket to the mailbox object. Each change event
// invalidates the mailbox's queries, so open lists and folders refetch.

import { createContext, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { LiveEvent } from "@flaremail/api";
import { keys } from "./queries";

type LiveStatus = "connecting" | "live" | "offline";

/** The open mailbox's live update status, for screens inside the mail layout. */
export const LiveStatusContext = createContext<LiveStatus>("connecting");

const PING_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;
/** How many pings in a row may go unanswered before the socket is taken as dead. */
const MISSED_PINGS = 2;
/** How long a socket has to answer when the page asks whether it still works. */
const CHECK_MS = 5_000;

/**
 * What a message from the mailbox object means: the mailbox's modseq to remember, and
 * whether its mail changed since `lastModseq`. Pongs and anything unreadable change nothing.
 */
export function readEvent(data: unknown, lastModseq: number | null): { modseq: number | null; changed: boolean } {
  const ignored = { modseq: lastModseq, changed: false };
  if (typeof data !== "string" || data === "pong") return ignored;
  let msg: LiveEvent;
  try {
    msg = JSON.parse(data) as LiveEvent;
  } catch {
    return ignored;
  }
  if (msg.type === "hello") {
    // After a reconnect, anything may have changed while we were away.
    return { modseq: msg.modseq, changed: lastModseq !== null && msg.modseq !== lastModseq };
  }
  if (msg.type === "changed") return { modseq: msg.modseq, changed: true };
  return ignored;
}

/** What a socket tells the connection that opened it. */
export interface SocketEvents {
  open(): void;
  message(data: unknown): void;
  close(): void;
}

/** The part of a WebSocket the connection uses. `close` tells the connection nothing more. */
interface LiveSocket {
  isOpen(): boolean;
  send(data: string): void;
  close(): void;
}

function browserSocket(url: string, on: SocketEvents): LiveSocket {
  const ws = new WebSocket(url);
  ws.onopen = on.open;
  ws.onmessage = (ev) => on.message(ev.data);
  ws.onclose = on.close;
  return {
    isOpen: () => ws.readyState === WebSocket.OPEN,
    send: (data) => ws.send(data),
    close: () => {
      ws.onopen = ws.onmessage = ws.onclose = null;
      ws.close();
    },
  };
}

interface LiveOptions {
  url: string;
  open: (url: string, on: SocketEvents) => LiveSocket;
  onStatus: (status: LiveStatus) => void;
  /** The mailbox's mail changed. */
  onChanged: () => void;
}

/**
 * Keeps a socket to the mailbox object open: it connects again when the socket closes,
 * waiting longer after each failure, and when the socket stops answering. A socket can
 * die without closing, after the computer slept or changed network, and the browser may
 * not notice for many minutes. So each ping expects its pong, and `check` asks at once.
 */
export function liveConnection({ url, open, onStatus, onChanged }: LiveOptions): { check: () => void; close: () => void } {
  let socket: LiveSocket | null = null;
  let closed = false;
  let attempt = 0;
  let lastModseq: number | null = null;
  /** Pings sent since the socket last said anything. */
  let unanswered = 0;
  /** Messages the socket sent, to tell whether one came since a check asked. */
  let heard = 0;
  let ping: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let asked: ReturnType<typeof setTimeout> | undefined;

  const connect = () => {
    if (closed) return;
    clearTimeout(retry);
    onStatus("connecting");
    const mine: LiveSocket = open(url, {
      open: () => {
        if (socket !== mine) return;
        attempt = 0;
        unanswered = 0;
        onStatus("live");
        ping = setInterval(beat, PING_MS);
      },
      message: (data) => {
        if (socket !== mine) return;
        unanswered = 0;
        heard++;
        const next = readEvent(data, lastModseq);
        lastModseq = next.modseq;
        if (next.changed) onChanged();
      },
      close: () => {
        if (socket !== mine) return;
        leave();
        if (closed) return;
        onStatus("offline");
        const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt) * (0.5 + Math.random() / 2);
        attempt++;
        retry = setTimeout(connect, delay);
      },
    });
    socket = mine;
  };

  /** Lets go of the socket, open or not, and of the timers that watch it. */
  const leave = () => {
    clearInterval(ping);
    clearTimeout(asked);
    asked = undefined;
    socket?.close();
    socket = null;
  };

  /** The socket stopped answering. Closing it could take as long as noticing did, so the next one opens now. */
  const replace = () => {
    leave();
    connect();
  };

  const beat = () => {
    if (!socket?.isOpen()) return;
    if (unanswered >= MISSED_PINGS) return replace();
    unanswered++;
    socket.send("ping");
  };

  /**
   * Finds out whether live updates still work, for when the page is looked at again or the
   * network comes back: a retry that was waiting runs now, and an open socket has a few
   * seconds to answer a ping.
   */
  const check = () => {
    if (closed) return;
    if (!socket) {
      attempt = 0;
      connect();
      return;
    }
    if (!socket.isOpen() || asked) return;
    const before = heard;
    socket.send("ping");
    asked = setTimeout(() => {
      asked = undefined;
      if (heard === before) replace();
    }, CHECK_MS);
  };

  connect();
  return {
    check,
    close: () => {
      closed = true;
      clearTimeout(retry);
      leave();
    },
  };
}

export function useLiveUpdates(mailboxId: string): LiveStatus {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<LiveStatus>("connecting");

  useEffect(() => {
    let flush: ReturnType<typeof setTimeout> | undefined;
    const url = new URL(`/v1/mailboxes/${encodeURIComponent(mailboxId)}/events`, window.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

    const live = liveConnection({
      url: url.href,
      open: browserSocket,
      onStatus: setStatus,
      onChanged: () => {
        clearTimeout(flush);
        // Changes often come in bursts (a batch move touches many messages).
        flush = setTimeout(() => {
          // Only queries on screen refetch; the rest are marked stale.
          void queryClient.invalidateQueries({ queryKey: keys.mailbox(mailboxId) });
        }, 150);
      },
    });

    const onVisible = () => {
      if (document.visibilityState === "visible") live.check();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", live.check);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", live.check);
      clearTimeout(flush);
      live.close();
    };
  }, [mailboxId, queryClient]);

  return status;
}
