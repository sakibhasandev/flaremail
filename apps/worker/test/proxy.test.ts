// Setting up the proxy for mail apps: its DNS record through the Cloudflare
// API (answered by a stub), the install script and source the Worker serves,
// the test that connects to the proxy like a mail app (through a fake server
// behind the socket interface), and updating it through the updater that the
// install script leaves on the server.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Me, ProxyHostnameCheck, ProxySettings, ProxyUpdateStatus } from "@flaremail/api";
import { app } from "../src/http/app";
import type { AppEnv } from "../src/env";
import { invalidateConfig } from "../src/config";
import type { ServerAddress, Transport } from "../src/import/imap";
import { testProxy } from "../src/proxy/test";
import { updaterScript } from "../src/proxy/install";
import { latestProxyVersion } from "../src/proxy/update";

const WEB = "http://localhost";
const API_HOST = "http://api.test";
const ACCOUNT = "acc_1";
const withToken = { ...(env as unknown as AppEnv), FLAREMAIL_CF_API_TOKEN: "cf-token-for-tests" };

async function call(path: string, init: { method?: string; body?: unknown; host?: string } = {}): Promise<Response> {
  const host = init.host ?? WEB;
  const headers: Record<string, string> = { Origin: host };
  let body: BodyInit | undefined;
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(`${host}${path}`, { method: init.method ?? "GET", headers, body }), withToken, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function json<T>(res: Response | Promise<Response>): Promise<T> {
  const r = await res;
  const text = await r.text();
  if (!r.ok) throw new Error(`${r.status}: ${text}`);
  return JSON.parse(text) as T;
}

// ---------------------------------------------------------------- the Cloudflare API and DNS stubs

interface Call {
  method: string;
  path: string;
  body: unknown;
}
const calls: Call[] = [];
/** What the zone already has at the names asked about. */
let records: { id: string; type: string; name: string; content: string; proxied?: boolean; comment?: string }[] = [];
/** What public DNS answers. */
let resolved: string[] = [];
/** What the proxy answers on port 80, or null when nothing does. */
let port80: (() => Response) | null = null;
const ok = (result: unknown) => Response.json({ success: true, errors: [], result });

function cloudflare(method: string, path: string): Response {
  if (method === "GET" && path.startsWith("/accounts?")) return ok([{ id: ACCOUNT, name: "Acme" }]);
  if (method === "GET" && path.startsWith("/zones?name=example.com")) {
    return ok([{ id: "zone_1", name: "example.com", status: "active", account: { id: ACCOUNT, name: "Acme" } }]);
  }
  if (method === "GET" && path.startsWith("/zones?name=")) return ok([]);
  if (method === "GET" && path.startsWith(`/accounts/${ACCOUNT}/workers/domains`)) return ok([]);
  if (method === "GET" && path === `/accounts/${ACCOUNT}/workers/subdomain`) return ok({ subdomain: "acme" });
  if (method === "GET" && path.startsWith("/zones/zone_1/dns_records?name=")) {
    const name = decodeURIComponent(/name=([^&]+)/.exec(path)![1]!);
    return ok(records.filter((r) => r.name === name));
  }
  if (["POST", "PATCH", "DELETE"].includes(method) && path.startsWith("/zones/zone_1/dns_records")) return ok({ id: "rec_new" });
  return Response.json({ success: false, errors: [{ code: 7003, message: `stub: no route ${method} ${path}` }], result: null }, { status: 404 });
}

beforeAll(() => {
  invalidateConfig();
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname === "cloudflare-dns.com") {
      const type = url.searchParams.get("type");
      const answers = resolved.filter((ip) => (type === "A" ? !ip.includes(":") : ip.includes(":")));
      return Response.json({ Answer: answers.map((data) => ({ type: type === "A" ? 1 : 28, data })) });
    }
    if (url.hostname === "mail.example.com" && url.protocol === "http:") {
      if (!port80) throw new TypeError("Network connection lost.");
      return port80();
    }
    if (url.hostname !== "api.cloudflare.com") return real(input, init);
    const path = url.pathname.replace("/client/v4", "") + url.search;
    const text = await req.text();
    calls.push({ method: req.method, path, body: text ? JSON.parse(text) : undefined });
    return cloudflare(req.method, path);
  });
});

afterAll(() => {
  vi.restoreAllMocks();
  invalidateConfig();
});

beforeEach(() => {
  calls.length = 0;
  records = [];
});

const changes = () => calls.filter((c) => c.method !== "GET");

// ---------------------------------------------------------------- DNS

describe("pointing a name at the server", () => {
  it("checks the name and address before changing anything", async () => {
    records = [{ id: "rec_c", type: "CNAME", name: "mail.example.com", content: "elsewhere.test" }];
    const cname = await json<ProxyHostnameCheck>(call("/v1/proxy/hostname-check?hostname=mail.example.com&ipv4=203.0.113.10"));
    expect(cname.problems.join(" ")).toMatch(/CNAME record \(elsewhere\.test\)/);

    records = [];
    const priv = await json<ProxyHostnameCheck>(call("/v1/proxy/hostname-check?hostname=mail.example.com&ipv4=192.168.1.5"));
    expect(priv.problems.join(" ")).toMatch(/private address/);

    const noZone = await json<ProxyHostnameCheck>(call("/v1/proxy/hostname-check?hostname=mail.other.test&ipv4=203.0.113.10"));
    expect(noZone.problems.join(" ")).toMatch(/No zone/);
    expect(changes()).toEqual([]);
  });

  it("warns about the records it replaces", async () => {
    records = [
      { id: "rec_a", type: "A", name: "mail.example.com", content: "198.51.100.7", proxied: true },
      { id: "rec_6", type: "AAAA", name: "mail.example.com", content: "2001:db8::7" },
      { id: "rec_mx", type: "MX", name: "mail.example.com", content: "mx.example.com" },
    ];
    const check = await json<ProxyHostnameCheck>(call("/v1/proxy/hostname-check?hostname=mail.example.com&ipv4=203.0.113.10"));
    expect(check.problems).toEqual([]);
    expect(check.warnings.join(" ")).toMatch(/A record \(198\.51\.100\.7\) will point at 203\.0\.113\.10/);
    expect(check.warnings.join(" ")).toMatch(/removes its AAAA record \(2001:db8::7\)/);
  });

  it("makes a DNS-only record and remembers the server", async () => {
    const s = await json<ProxySettings>(call("/v1/proxy", { method: "PUT", body: { hostname: "mail.example.com", ipv4: "203.0.113.10" } }));
    expect(changes()).toEqual([
      {
        method: "POST",
        path: "/zones/zone_1/dns_records",
        body: expect.objectContaining({ type: "A", name: "mail.example.com", content: "203.0.113.10", proxied: false }),
      },
    ]);
    expect(s).toMatchObject({ hostname: "mail.example.com", ipv4: "203.0.113.10", ipv6: null });
    // Asked on the web hostname, the API address is the Worker's workers.dev address.
    expect(s.api_url).toBe("https://flaremail.acme.workers.dev");
    expect(s.install_command).toBe("curl -fsSL https://flaremail.acme.workers.dev/proxy/install.sh | sudo sh");
    expect((await json<Me>(call("/v1/me"))).mail_server).toBe("mail.example.com");
  });

  it("replaces records that point elsewhere and makes them DNS only", async () => {
    records = [
      { id: "rec_a", type: "A", name: "mail.example.com", content: "198.51.100.7", proxied: true },
      { id: "rec_a2", type: "A", name: "mail.example.com", content: "198.51.100.8" },
      { id: "rec_6", type: "AAAA", name: "mail.example.com", content: "2001:db8::7" },
    ];
    await json(call("/v1/proxy", { method: "PUT", body: { hostname: "mail.example.com", ipv4: "203.0.113.10" } }));
    expect(changes()).toEqual([
      { method: "PATCH", path: "/zones/zone_1/dns_records/rec_a", body: expect.objectContaining({ content: "203.0.113.10", proxied: false }) },
      { method: "DELETE", path: "/zones/zone_1/dns_records/rec_a2", body: undefined },
      { method: "DELETE", path: "/zones/zone_1/dns_records/rec_6", body: undefined },
    ]);
  });

  it("removes the records it made for a name it no longer uses", async () => {
    records = [{ id: "rec_old", type: "A", name: "mail.example.com", content: "203.0.113.10", comment: "flaremail proxy for mail apps" }];
    await json(call("/v1/proxy", { method: "PUT", body: { hostname: "imap.example.com", ipv4: "203.0.113.10", ipv6: "2001:DB8:0::10" } }));
    expect(changes()).toEqual([
      { method: "POST", path: "/zones/zone_1/dns_records", body: expect.objectContaining({ type: "A", name: "imap.example.com" }) },
      { method: "POST", path: "/zones/zone_1/dns_records", body: expect.objectContaining({ type: "AAAA", content: "2001:db8::10" }) },
      { method: "DELETE", path: "/zones/zone_1/dns_records/rec_old", body: undefined },
    ]);
  });

  it("refuses names that are not under one of the owner's domains", async () => {
    for (const hostname of ["x.acme.workers.dev", "example.com"]) {
      const res = await call("/v1/proxy", { method: "PUT", body: { hostname, ipv4: "203.0.113.10" } });
      expect(res.status).toBe(400);
    }
    expect(changes()).toEqual([]);
  });
});

// ---------------------------------------------------------------- the install script

describe("the install script", () => {
  it("is served on the API hostname with this deployment's values", async () => {
    await json(call("/v1/proxy", { method: "PUT", body: { hostname: "mail.example.com", ipv4: "203.0.113.10" } }));
    const res = await call("/proxy/install.sh", { host: API_HOST });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const script = await res.text();
    expect(script).toMatch(/^#!\/bin\/sh\n/);
    expect(script).toContain("PROXY_HOSTNAME='mail.example.com'");
    expect(script).toContain("FLAREMAIL_API_URL='http://api.test'");
    // It writes the updater, has it build and start the proxy, and installs the service that runs it.
    expect(script).toContain(`cat > "$UPDATER" <<'FLAREMAIL_UPDATER'\n${updaterScript("http://api.test")}FLAREMAIL_UPDATER\n`);
    expect(script).toContain('"$UPDATER" now </dev/null');
    expect(script).toContain("ExecStart=/usr/local/sbin/flaremail-proxy-update watch");
  });

  it("leaves an updater that changes only the proxy's container, built from this Worker's source", () => {
    const updater = updaterScript("http://api.test");
    expect(updater).toContain("FLAREMAIL_API_URL='http://api.test'");
    expect(updater).toContain('"$FLAREMAIL_API_URL/proxy/update"');
    expect(updater).toContain('curl -fsSL --max-time 300 -o "$tmp/source.tar.gz" "$FLAREMAIL_API_URL/proxy/source.tar.gz"');
    expect(updater).toContain('version=$(gzip -dc "$tmp/source.tar.gz" | sha256sum | cut -c1-12)');
    expect(updater).toContain('docker build --build-arg VERSION="$version"');
    // It never runs what it downloads as a script.
    expect(updater).not.toMatch(/\|\s*(sudo\s+)?(ba|da)?sh\b/);
  });

  it("serves the proxy's source, packed by the web build", async () => {
    const res = await call("/proxy/source.tar.gz", { host: API_HOST });
    expect(res.status).toBe(200);
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([bytes[0], bytes[1]]).toEqual([0x1f, 0x8b]);
  });

  it("asks for no credential, and the API still does", async () => {
    expect((await call("/v1/proxy", { host: API_HOST })).status).toBe(401);
  });
});

// ---------------------------------------------------------------- updating

/** The updater asking whether to update, as the script on the server does. */
async function checkIn(query = "?request=&result="): Promise<{ hostname: string | null; request: string | null }> {
  const res = await call(`/proxy/update${query}`, { host: API_HOST });
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  const text = await res.text();
  const field = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(text)?.[1] ?? null;
  return { hostname: field("hostname"), request: field("request") };
}

const status = () => json<ProxyUpdateStatus>(call("/v1/proxy/update"));
const askForUpdate = () => json<ProxyUpdateStatus>(call("/v1/proxy/update", { method: "POST" }));
const answersVersion = (version: string) => () => Response.json({ version });
const checkedAt = async () =>
  (await env.DB.prepare("SELECT value FROM settings WHERE key = 'proxy_updater_checked_at'").first<{ value: string }>())?.value;

describe("updating the proxy", () => {
  let latest: string;
  beforeAll(async () => {
    await json(call("/v1/proxy", { method: "PUT", body: { hostname: "mail.example.com", ipv4: "203.0.113.10" } }));
    latest = (await latestProxyVersion(withToken))!;
  });
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM settings WHERE key IN ('proxy_update_request', 'proxy_update_result', 'proxy_updater_checked_at')").run();
    port80 = null;
  });

  it("knows its own version the way the updater works it out from the source", async () => {
    expect(latest).toMatch(/^[0-9a-f]{12}$/);
    const res = await call("/proxy/source.tar.gz", { host: API_HOST });
    const tar = await new Response(res.body!.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", tar))].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(hash.slice(0, 12)).toBe(latest);
  });

  it("reads the running version from the proxy, and offers an update when it differs", async () => {
    port80 = answersVersion(latest);
    expect(await status()).toMatchObject({ state: "current", running: latest, latest, installed: true, checked_at: null });
    port80 = answersVersion("0123456789ab");
    expect(await status()).toMatchObject({ state: "outdated", running: "0123456789ab", running_error: null });
  });

  it("tells a proxy from before versions from no proxy at all", async () => {
    port80 = () => new Response("flaremail proxy: this port only answers certificate checks\n", { status: 404 });
    expect(await status()).toMatchObject({ state: "outdated", running: null, installed: true, running_error: expect.stringMatching(/from before/) });
    port80 = null;
    expect(await status()).toMatchObject({ installed: false, running_error: expect.stringMatching(/Could not reach mail\.example\.com on port 80/) });
    port80 = () => new Response("<html>a website</html>", { headers: { "Content-Type": "text/html" } });
    expect(await status()).toMatchObject({ installed: false, running_error: expect.stringMatching(/Something other than/) });
  });

  it("goes from asked, to picked up by the server, to done", async () => {
    port80 = answersVersion("0123456789ab");
    // Before the owner asks, the updater is only noted.
    expect(await checkIn()).toEqual({ hostname: "mail.example.com", request: "" });
    const before = await status();
    expect(before).toMatchObject({ state: "outdated", installed: true, requested_at: null });
    expect(before.checked_at).toEqual(expect.any(Number));

    const asked = await askForUpdate();
    expect(asked.state).toBe("waiting");
    const request = String(asked.requested_at);

    expect((await checkIn()).request).toBe(request);
    expect((await status()).state).toBe("updating");

    // The new version is up, and the updater says so.
    port80 = answersVersion(latest);
    await checkIn(`?request=${request}&result=ok`);
    expect(await status()).toMatchObject({ state: "current", running: latest });
  });

  it("shows a failed update until the owner asks again", async () => {
    port80 = answersVersion("0123456789ab");
    const { requested_at } = await askForUpdate();
    await checkIn();
    // A report about another request changes nothing.
    await checkIn(`?request=${requested_at! - 1}&result=failed`);
    expect((await status()).state).toBe("updating");
    await checkIn(`?request=${requested_at}&result=failed`);
    expect((await status()).state).toBe("failed");

    await new Promise((r) => setTimeout(r, 5));
    const again = await askForUpdate();
    expect(again.requested_at).toBeGreaterThan(requested_at!);
    expect(again.state).toBe("waiting");
  });

  it("notes check-ins at most every 20 seconds, but always the first after the owner asks", async () => {
    await checkIn();
    const first = await checkedAt();
    await new Promise((r) => setTimeout(r, 5));
    await checkIn();
    expect(await checkedAt()).toBe(first);

    await askForUpdate();
    await checkIn();
    expect(Number(await checkedAt())).toBeGreaterThan(Number(first));
  });

  it("answers the updater without a credential, and the owner only with one", async () => {
    expect((await call("/v1/proxy/update", { host: API_HOST })).status).toBe(401);
    expect((await call("/v1/proxy/update", { host: API_HOST, method: "POST" })).status).toBe(401);
    expect((await checkIn()).hostname).toBe("mail.example.com");
  });
});

// ---------------------------------------------------------------- the test

const enc = new TextEncoder();
const dec = new TextDecoder();

/** A proxy that answers as flaremail's does, on the ports in `up`. */
function fakeProxy(opts: { loginReply?: string; down?: number[]; badCert?: number[]; noStartTls?: boolean } = {}) {
  const dialed: ServerAddress[] = [];
  const dial = (server: ServerAddress): Transport => {
    dialed.push(server);
    // As the socket API reports both: the stream just ends.
    if (opts.down?.includes(server.port) || (server.security === "tls" && opts.badCert?.includes(server.port))) {
      return {
        read: () => Promise.reject(new Error("Stream was cancelled.")),
        write: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
    }
    const queue: string[] = [];
    let wake: (() => void) | null = null;
    const say = (text: string) => {
      queue.push(text);
      wake?.();
    };
    let tls = server.security === "tls";
    const greet: Record<number, string> = {
      993: "* OK [CAPABILITY IMAP4rev1] flaremail ready\r\n",
      995: "+OK flaremail POP3 ready\r\n",
      465: "220 mail.example.com ESMTP flaremail\r\n",
      587: "220-mail.example.com ESMTP\r\n220 flaremail\r\n",
    };
    say(greet[server.port]!);
    const transport = (): Transport => ({
      async read() {
        while (!queue.length) await new Promise<void>((r) => (wake = r));
        return enc.encode(queue.shift()!);
      },
      async write(bytes) {
        const line = dec.decode(bytes).trim();
        if (/^t1 LOGIN/.test(line)) say(`t1 ${opts.loginReply ?? "NO [AUTHENTICATIONFAILED] Authentication failed"}\r\n`);
        else if (/^t2 LOGOUT/.test(line)) say("* BYE\r\nt2 OK\r\n");
        else if (/^EHLO/.test(line)) {
          say(tls || opts.noStartTls ? "250-mail.example.com\r\n250 AUTH PLAIN LOGIN\r\n" : "250-mail.example.com\r\n250-STARTTLS\r\n250 8BITMIME\r\n");
        } else if (line === "STARTTLS") say("220 Go ahead\r\n");
        else if (line === "QUIT") say(server.port === 995 ? "+OK\r\n" : "221 Bye\r\n");
      },
      startTls() {
        tls = true;
        if (opts.badCert?.includes(server.port)) {
          return { read: () => Promise.reject(new Error("internal error")), write: () => Promise.resolve(), close: () => Promise.resolve() };
        }
        return transport();
      },
      close: () => Promise.resolve(),
    });
    return transport();
  };
  const reachable = async (_host: string, port: number) => !opts.down?.includes(port);
  return { sockets: { dial, reachable }, dialed };
}

describe("testing the proxy", () => {
  it("passes when every port answers and the proxy reaches the API", async () => {
    resolved = ["203.0.113.10"];
    const { sockets, dialed } = fakeProxy();
    const r = await testProxy("mail.example.com", { ipv4: "203.0.113.10", ipv6: null }, sockets);
    expect(r.checks.map((c) => [c.id, c.ok])).toEqual([
      ["dns", true],
      ["imap", true],
      ["pop3", true],
      ["smtps", true],
      ["submission", true],
      ["api", true],
    ]);
    expect(r.ok).toBe(true);
    expect(dialed.map((d) => `${d.host}:${d.port}:${d.security}`).sort()).toEqual([
      "mail.example.com:465:tls",
      "mail.example.com:587:starttls",
      "mail.example.com:993:tls",
      "mail.example.com:995:tls",
    ]);
  });

  it("says when the proxy cannot reach the API", async () => {
    resolved = ["203.0.113.10"];
    const r = await testProxy(
      "mail.example.com",
      { ipv4: "203.0.113.10", ipv6: null },
      fakeProxy({ loginReply: "NO [UNAVAILABLE] The mail service is unavailable, try again later" }).sockets,
    );
    const api = r.checks.find((c) => c.id === "api")!;
    expect(api.ok).toBe(false);
    expect(api.detail).toMatch(/could not reach flaremail's API/);
    expect(r.ok).toBe(false);
  });

  it("explains a closed port, a missing STARTTLS and DNS pointing elsewhere", async () => {
    resolved = ["198.51.100.7"];
    const r = await testProxy(
      "mail.example.com",
      { ipv4: "203.0.113.10", ipv6: null },
      fakeProxy({ down: [995], noStartTls: true }).sockets,
    );
    const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    expect(by.dns!.ok).toBe(false);
    expect(by.dns!.detail).toMatch(/points at 198\.51\.100\.7, not 203\.0\.113\.10/);
    expect(by.pop3!.ok).toBe(false);
    expect(by.pop3!.detail).toMatch(/Could not connect .*port 995/);
    expect(by.submission!.detail).toMatch(/does not offer STARTTLS/);
    expect(by.imap!.ok).toBe(true);
  });

  it("tells a refused certificate from a closed port", async () => {
    resolved = ["203.0.113.10"];
    const r = await testProxy(
      "mail.example.com",
      { ipv4: "203.0.113.10", ipv6: null },
      fakeProxy({ badCert: [993, 995, 465, 587] }).sockets,
    );
    const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    for (const id of ["imap", "pop3", "smtps"]) {
      expect(by[id]!.detail).toMatch(/is open, but the TLS connection failed, most likely on the certificate/);
    }
    expect(by.submission!.detail).toMatch(/^The TLS connection failed, most likely on the certificate/);
    expect(by.api!.detail).toMatch(/Not tried/);
  });
});
