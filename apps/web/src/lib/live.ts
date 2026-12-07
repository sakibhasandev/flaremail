// Live updates: a WebSocket to the mailbox object. Each change event
// invalidates the mailbox's queries, so open lists and folders refetch.

import { createContext, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { LiveEvent } from "@flaremail/api";
import { keys } from "./queries";

export type LiveStatus = "connecting" | "live" | "offline";

/** The open mailbox's live update status, for screens inside the mail layout. */
export const LiveStatusContext = createContext<LiveStatus>("connecting");

const PING_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;

export function useLiveUpdates(mailboxId: string): LiveStatus {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<LiveStatus>("connecting");

  useEffect(() => {
    let ws: WebSocket | null = null;
    let closed = false;
    let attempt = 0;
    let lastModseq: number | null = null;
    let ping: ReturnType<typeof setInterval> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let flush: ReturnType<typeof setTimeout> | undefined;

    const invalidate = () => {
      clearTimeout(flush);
      // Changes often come in bursts (a batch move touches many messages).
      flush = setTimeout(() => {
        // Only queries on screen refetch; the rest are marked stale.
        void queryClient.invalidateQueries({ queryKey: keys.mailbox(mailboxId) });
      }, 150);
    };

    const connect = () => {
      if (closed) return;
      setStatus("connecting");
      const url = new URL(`/v1/mailboxes/${encodeURIComponent(mailboxId)}/events`, window.location.href);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(url);
      ws.onopen = () => {
        attempt = 0;
        setStatus("live");
        ping = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send("ping"), PING_MS);
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data !== "string" || ev.data === "pong") return;
        let msg: LiveEvent;
        try {
          msg = JSON.parse(ev.data) as LiveEvent;
        } catch {
          return;
        }
        if (msg.type === "hello") {
          // After a reconnect, anything may have changed while we were away.
          if (lastModseq !== null && msg.modseq !== lastModseq) invalidate();
          lastModseq = msg.modseq;
        } else if (msg.type === "changed") {
          lastModseq = msg.modseq;
          invalidate();
        }
      };
      ws.onclose = () => {
        clearInterval(ping);
        ws = null;
        if (closed) return;
        setStatus("offline");
        const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt) * (0.5 + Math.random() / 2);
        attempt++;
        retry = setTimeout(connect, delay);
      };
    };

    const onVisible = () => {
      if (document.visibilityState === "visible" && !ws) {
        clearTimeout(retry);
        attempt = 0;
        connect();
      }
    };

    connect();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      closed = true;
      document.removeEventListener("visibilitychange", onVisible);
      clearTimeout(retry);
      clearTimeout(flush);
      clearInterval(ping);
      ws?.close();
    };
  }, [mailboxId, queryClient]);

  return status;
}
