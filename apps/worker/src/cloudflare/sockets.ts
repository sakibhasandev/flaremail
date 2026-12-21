// Outbound TCP connections with Cloudflare's socket API.

import { connect } from "cloudflare:sockets";
import type { ServerAddress, Sockets, Transport } from "@flaremail/core/platform";

function transport(socket: Socket): Transport {
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  return {
    async read() {
      const { value, done } = await reader.read();
      return done ? null : (value as Uint8Array);
    },
    write: (bytes) => writer.write(bytes),
    startTls() {
      reader.releaseLock();
      writer.releaseLock();
      // The certificate is checked against the hostname given to connect().
      return transport(socket.startTls());
    },
    async close() {
      try {
        await socket.close();
      } catch {
        // Already closed.
      }
    },
  };
}

export const workerSockets: Sockets = {
  dial(server: ServerAddress) {
    return transport(
      connect(
        { hostname: server.host, port: server.port },
        { secureTransport: server.security === "tls" ? "on" : "starttls", allowHalfOpen: false },
      ),
    );
  },
  async reachable(host, port, timeoutMs) {
    const socket = connect({ hostname: host, port }, { secureTransport: "off", allowHalfOpen: false });
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([socket.opened.then(() => true), timeout]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      socket.close().catch(() => {});
    }
  },
};
