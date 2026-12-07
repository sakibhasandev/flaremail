// Tests the proxy for mail apps the way a mail app reaches it: from the
// internet, by its name, on each port, with its certificate checked. A login
// that is meant to fail then shows whether the proxy reaches this Worker's API:
// the proxy only says the password is wrong after the Worker said so.

import { connect } from "cloudflare:sockets";
import type { ProxyTestCheck, ProxyTestResult } from "@flaremail/api";
import { socketTransport, type ServerAddress, type Transport } from "../import/imap";

/** How the test reaches the proxy. Tests pass fakes. */
export interface Sockets {
  dial: (server: ServerAddress) => Transport;
  /** Whether a plain TCP connection to the port opens, to tell a closed port from a refused certificate. */
  reachable: (host: string, port: number) => Promise<boolean>;
}

const realSockets: Sockets = {
  dial: socketTransport,
  async reachable(host, port) {
    const socket = connect({ hostname: host, port }, { secureTransport: "off", allowHalfOpen: false });
    try {
      await withTimeout(socket.opened, 5_000);
      return true;
    } catch {
      return false;
    } finally {
      socket.close().catch(() => {});
    }
  },
};

/** An address no mailbox has, for the login that is meant to fail. */
const TEST_LOGIN = "proxy-test@flaremail.invalid";

/** The first TLS connection can wait while the proxy gets its certificate from Let's Encrypt. */
const FIRST_TIMEOUT_MS = 30_000;
const TIMEOUT_MS = 10_000;

const enc = new TextEncoder();

class Timeout extends Error {}
/** The TLS handshake failed. The socket API reports only that the stream ended, not why. */
class TlsFailure extends Error {}
/** The server answered, but not as the proxy would. */
class Expected extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Timeout(`No answer within ${Math.round(ms / 1000)} seconds.`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** A connection read line by line. */
class Conn {
  private buf = "";
  private dec = new TextDecoder();
  constructor(
    public t: Transport,
    private timeoutMs: number,
  ) {}

  async line(): Promise<string> {
    for (;;) {
      const i = this.buf.indexOf("\n");
      if (i >= 0) {
        const line = this.buf.slice(0, i).replace(/\r$/, "");
        this.buf = this.buf.slice(i + 1);
        return line;
      }
      const chunk = await withTimeout(this.t.read(), this.timeoutMs);
      if (chunk === null) throw new Error("The server closed the connection.");
      this.buf += this.dec.decode(chunk, { stream: true });
      if (this.buf.length > 16_384) throw new Error("The server sent an unexpected answer.");
    }
  }

  /** Lines up to and including the first that `last` accepts. */
  async until(last: (line: string) => boolean): Promise<string[]> {
    const lines: string[] = [];
    for (;;) {
      const l = await this.line();
      lines.push(l);
      if (last(l)) return lines;
    }
  }

  /** An SMTP reply, which may span several lines. */
  smtp(): Promise<string[]> {
    return this.until((l) => /^\d{3}( |$)/.test(l));
  }

  send(text: string): Promise<void> {
    return this.t.write(enc.encode(text));
  }

  startTls(): void {
    if (!this.t.startTls) throw new Error("This connection cannot start TLS.");
    this.buf = "";
    this.t = this.t.startTls();
  }

  /** Runs `talk` over TLS, reporting any failure as one of TLS. */
  async overTls<T>(talk: () => Promise<T>): Promise<T> {
    try {
      return await talk();
    } catch (err) {
      if (err instanceof Timeout) throw err;
      throw new TlsFailure(err instanceof Error ? err.message : String(err));
    }
  }

  async close(): Promise<void> {
    await this.t.close();
  }
}

const TLS_HELP =
  "The proxy gets its certificate from Let's Encrypt on first use, which needs port 80 open to the internet and the name pointing at the server. Try again in a minute, or see docker logs flaremail-proxy.";
const CONNECT_HELP = (port: number) =>
  `Check that the proxy is running (docker ps) and that the server's firewall, and your provider's, allow port ${port}.`;

/** Says what a failed connection most likely means, with what to do. */
async function explain(err: unknown, server: ServerAddress, sockets: Sockets): Promise<string> {
  if (err instanceof Timeout) return `${err.message} ${CONNECT_HELP(server.port)}`;
  if (err instanceof TlsFailure) return `The TLS connection failed, most likely on the certificate. ${TLS_HELP}`;
  if (err instanceof Expected) return err.message;
  // Implicit TLS: the handshake comes first, so a failure may be the port or the certificate.
  if (server.security === "tls") {
    return (await sockets.reachable(server.host, server.port))
      ? `Port ${server.port} is open, but the TLS connection failed, most likely on the certificate. ${TLS_HELP}`
      : `Could not connect to port ${server.port}. ${CONNECT_HELP(server.port)}`;
  }
  return `Could not connect to port ${server.port}. ${CONNECT_HELP(server.port)}`;
}

async function attempt(
  sockets: Sockets,
  server: ServerAddress,
  timeoutMs: number,
  talk: (c: Conn) => Promise<string>,
): Promise<{ ok: boolean; detail: string }> {
  let conn: Conn | null = null;
  try {
    conn = new Conn(sockets.dial(server), timeoutMs);
    return { ok: true, detail: await talk(conn) };
  } catch (err) {
    return { ok: false, detail: await explain(err, server, sockets) };
  } finally {
    await conn?.close().catch(() => {});
  }
}

const expect = (line: string, start: RegExp, what: string) => {
  if (!start.test(line)) throw new Expected(`Expected ${what}, got: ${line.slice(0, 120)}`);
};

/** IMAP on 993, then a login meant to fail, which the proxy can only refuse after asking the Worker. */
async function imap(sockets: Sockets, host: string): Promise<{ imap: { ok: boolean; detail: string }; api: { ok: boolean; detail: string } }> {
  let api = { ok: false, detail: "Not tried: the proxy did not answer on port 993." };
  const result = await attempt(sockets, { host, port: 993, security: "tls" }, FIRST_TIMEOUT_MS, async (c) => {
    const greeting = await c.line();
    expect(greeting, /^\* (OK|PREAUTH)/i, "an IMAP greeting");
    try {
      await c.send(`t1 LOGIN "${TEST_LOGIN}" "not-a-password"\r\n`);
      const reply = (await c.until((l) => /^t1 /i.test(l))).at(-1)!;
      if (/AUTHENTICATIONFAILED/i.test(reply) || /too many failed logins/i.test(reply)) {
        api = { ok: true, detail: "The proxy reached flaremail's API to check a login." };
      } else if (/UNAVAILABLE/i.test(reply)) {
        api = {
          ok: false,
          detail:
            "The proxy could not reach flaremail's API. Run the install command again, so it starts with this deployment's address.",
        };
      } else {
        api = { ok: false, detail: `Unexpected answer to a login: ${reply.slice(0, 120)}` };
      }
      await c.send("t2 LOGOUT\r\n").catch(() => {});
    } catch (err) {
      api = { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
    return "Connected over TLS with a valid certificate.";
  });
  return { imap: result, api };
}

function pop3(sockets: Sockets, host: string) {
  return attempt(sockets, { host, port: 995, security: "tls" }, TIMEOUT_MS, async (c) => {
    expect(await c.line(), /^\+OK/i, "a POP3 greeting");
    await c.send("QUIT\r\n").catch(() => {});
    return "Connected over TLS with a valid certificate.";
  });
}

function smtps(sockets: Sockets, host: string) {
  return attempt(sockets, { host, port: 465, security: "tls" }, TIMEOUT_MS, async (c) => {
    expect((await c.smtp()).at(-1)!, /^220/, "an SMTP greeting");
    await c.send("QUIT\r\n").catch(() => {});
    return "Connected over TLS with a valid certificate.";
  });
}

function submission(sockets: Sockets, host: string) {
  return attempt(sockets, { host, port: 587, security: "starttls" }, TIMEOUT_MS, async (c) => {
    expect((await c.smtp()).at(-1)!, /^220/, "an SMTP greeting");
    await c.send("EHLO flaremail-test\r\n");
    const ehlo = await c.smtp();
    if (!ehlo.some((l) => /^250[- ]STARTTLS\b/i.test(l))) throw new Expected("The server does not offer STARTTLS.");
    await c.send("STARTTLS\r\n");
    expect((await c.smtp()).at(-1)!, /^220/, "a reply to STARTTLS");
    c.startTls();
    const reply = await c.overTls(async () => {
      await c.send("EHLO flaremail-test\r\n");
      return (await c.smtp()).at(-1)!;
    });
    expect(reply, /^250/, "a reply to EHLO");
    await c.send("QUIT\r\n").catch(() => {});
    return "Started TLS with a valid certificate.";
  });
}

interface DnsAnswer {
  Answer?: { type: number; data: string }[];
}

/** What public DNS gives for the name, through Cloudflare's resolver. */
async function lookup(host: string, ipv4: string | null, ipv6: string | null): Promise<{ ok: boolean; detail: string }> {
  const resolve = async (type: "A" | "AAAA") => {
    const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { Accept: "application/dns-json" },
    });
    if (!res.ok) throw new Error(`DNS lookup failed (HTTP ${res.status}).`);
    const body = (await res.json()) as DnsAnswer;
    return (body.Answer ?? []).filter((a) => a.type === (type === "A" ? 1 : 28)).map((a) => a.data);
  };
  try {
    const [a, aaaa] = await Promise.all([resolve("A"), resolve("AAAA")]);
    const all = [...a, ...aaaa];
    if (all.length === 0) return { ok: false, detail: `${host} has no A or AAAA record yet.` };
    const wrong = (ipv4 && !a.includes(ipv4)) || (ipv6 && !aaaa.includes(ipv6));
    if (wrong) {
      return {
        ok: false,
        detail: `${host} points at ${all.join(", ")}, not ${[ipv4, ipv6].filter(Boolean).join(", ")}. A change can take a few minutes to show.`,
      };
    }
    return { ok: true, detail: `${host} points at ${all.join(", ")}.` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** Connects to the proxy on every port and reports what works. */
export async function testProxy(
  host: string,
  expected: { ipv4: string | null; ipv6: string | null },
  sockets: Sockets = realSockets,
): Promise<ProxyTestResult> {
  const dns = lookup(host, expected.ipv4, expected.ipv6);
  // IMAP first: its connection may wait for the certificate, which the other ports then share.
  const first = await imap(sockets, host);
  const [d, p, s, sub] = await Promise.all([dns, pop3(sockets, host), smtps(sockets, host), submission(sockets, host)]);
  const checks: ProxyTestCheck[] = [
    { id: "dns", label: "DNS", ...d },
    { id: "imap", label: "IMAP, port 993", ...first.imap },
    { id: "pop3", label: "POP3, port 995", ...p },
    { id: "smtps", label: "SMTP, port 465", ...s },
    { id: "submission", label: "SMTP, port 587", ...sub },
    { id: "api", label: "Reaches flaremail", ...first.api },
  ];
  return { hostname: host, ok: checks.every((c) => c.ok), checks };
}
