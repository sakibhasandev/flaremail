import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { liveConnection, readEvent, type SocketEvents } from "./live";

describe("readEvent", () => {
  const hello = (modseq: number) => JSON.stringify({ type: "hello", modseq });

  it("remembers the modseq the first hello gives, without refetching", () => {
    expect(readEvent(hello(7), null)).toEqual({ modseq: 7, changed: false });
  });

  it("refetches after a reconnect when mail changed while away", () => {
    expect(readEvent(hello(9), 7)).toEqual({ modseq: 9, changed: true });
    expect(readEvent(hello(7), 7)).toEqual({ modseq: 7, changed: false });
  });

  it("refetches on each change", () => {
    const changed = JSON.stringify({ type: "changed", modseq: 8, folder_ids: [1], folders_changed: false });
    expect(readEvent(changed, 7)).toEqual({ modseq: 8, changed: true });
  });

  it("changes nothing for a pong, binary data, unreadable text or an event it does not know", () => {
    for (const data of ["pong", new ArrayBuffer(2), "{not json", JSON.stringify({ type: "later", modseq: 99 })]) {
      expect(readEvent(data, 7)).toEqual({ modseq: 7, changed: false });
    }
  });
});

describe("liveConnection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** A connection whose sockets are stand-ins: each one made is kept, with what it was sent. */
  function connection() {
    const sockets: { on: SocketEvents; sent: string[]; open: boolean; closed: boolean }[] = [];
    const statuses: string[] = [];
    let changes = 0;
    const live = liveConnection({
      url: "wss://mail.test/events",
      open: (_url, on) => {
        const s = { on, sent: [] as string[], open: false, closed: false };
        sockets.push(s);
        return { isOpen: () => s.open, send: (data) => s.sent.push(data), close: () => ((s.closed = true), (s.open = false)) };
      },
      onStatus: (status) => statuses.push(status),
      onChanged: () => changes++,
    });
    /** The server accepts the newest socket. */
    const accept = () => {
      const s = sockets.at(-1)!;
      s.open = true;
      s.on.open();
      return s;
    };
    return { live, sockets, statuses, accept, changes: () => changes };
  }

  const PING = 30_000;

  it("pings an open socket, and keeps it while the pongs come", () => {
    const { sockets, statuses, accept } = connection();
    const s = accept();
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(PING);
      s.on.message("pong");
    }
    expect(s.sent).toEqual(Array(6).fill("ping"));
    expect(sockets).toHaveLength(1);
    expect(statuses).toEqual(["connecting", "live"]);
  });

  it("opens another socket when two pings in a row get no pong", () => {
    const { sockets, statuses, accept } = connection();
    const dead = accept();
    vi.advanceTimersByTime(PING * 2);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(PING);
    expect(dead.closed).toBe(true);
    expect(sockets).toHaveLength(2);
    expect(statuses).toEqual(["connecting", "live", "connecting"]);
    // What the dead one still says is not listened to, and its pings have stopped.
    dead.on.close();
    vi.advanceTimersByTime(PING * 3);
    expect(dead.sent).toHaveLength(2);
    expect(sockets).toHaveLength(2);
  });

  it("counts any message as a sign of life", () => {
    const { sockets, accept, changes } = connection();
    const s = accept();
    s.on.message(JSON.stringify({ type: "hello", modseq: 1 }));
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(PING);
      s.on.message(JSON.stringify({ type: "changed", modseq: 2 + i, folder_ids: [1], folders_changed: false }));
    }
    expect(sockets).toHaveLength(1);
    expect(changes()).toBe(4);
  });

  it("connects again after a close, waiting longer each time it fails", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const { sockets, statuses, accept } = connection();
    accept().on.close();
    expect(statuses).toEqual(["connecting", "live", "offline"]);
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.on.close();
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(3);
  });

  describe("check", () => {
    it("asks an open socket, and keeps the one that answers", () => {
      const { live, sockets, accept } = connection();
      const s = accept();
      live.check();
      live.check();
      expect(s.sent).toEqual(["ping"]);
      s.on.message("pong");
      vi.advanceTimersByTime(5000);
      expect(sockets).toHaveLength(1);
      // The next check asks again.
      live.check();
      expect(s.sent).toEqual(["ping", "ping"]);
    });

    it("replaces a socket that does not answer in a few seconds", () => {
      const { live, sockets, statuses, accept } = connection();
      const dead = accept();
      live.check();
      vi.advanceTimersByTime(4999);
      expect(sockets).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(dead.closed).toBe(true);
      expect(sockets).toHaveLength(2);
      accept();
      expect(statuses).toEqual(["connecting", "live", "connecting", "live"]);
    });

    it("connects now when a retry was waiting, and leaves alone a socket still connecting", () => {
      const { live, sockets, accept } = connection();
      live.check();
      expect(sockets).toHaveLength(1);
      accept().on.close();
      live.check();
      expect(sockets).toHaveLength(2);
      // The retry that was waiting does not open a third.
      vi.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(2);
    });
  });

  it("opens nothing more once closed", () => {
    const { live, sockets, accept } = connection();
    const s = accept();
    live.close();
    expect(s.closed).toBe(true);
    live.check();
    vi.advanceTimersByTime(PING * 10);
    expect(sockets).toHaveLength(1);
    expect(s.sent).toEqual([]);
  });
});
