import { afterAll, beforeAll, vi } from "vitest";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { Mailbox, Me } from "@flaremail/api";
import { app } from "../src/cloudflare/app";
import { handleEmail } from "@flaremail/core/mail/receive";
import { invalidateConfig } from "@flaremail/core/config";
import type { IncomingEmail } from "@flaremail/core/platform";
import type { Bindings } from "../src/cloudflare/bindings";
import { cloudflarePlatform } from "../src/cloudflare/platform";

/** The platform over the test's own bindings, for calling flaremail's functions directly. */
export const platform = cloudflarePlatform(env as unknown as Bindings);

/** A raw message from header and body lines, with CRLF line ends. */
export function mime(lines: string[]): Uint8Array {
  return new TextEncoder().encode(lines.join("\r\n"));
}

export const WEB = "http://localhost";
export const API = "http://api.test";

/** A request body sent as JSON, with its Content-Type added to `headers`; undefined for none. */
export function jsonBody(headers: Record<string, string>, body: unknown): BodyInit | undefined {
  if (body === undefined) return undefined;
  headers["Content-Type"] = "application/json";
  return JSON.stringify(body);
}

/** A request to the web hostname, signed in as the owner (dev bypass). */
export async function web(path: string, init: { method?: string; body?: unknown; origin?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { Origin: init.origin ?? WEB };
  const body = jsonBody(headers, init.body);
  return exports.default.fetch(new Request(`${WEB}${path}`, { method: init.method ?? "GET", headers, body }));
}

/** A request straight to the HTTP app with bindings of the test's own, once what it left running is done. */
export async function fetchApp(request: Request, bindings: Bindings): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await app.fetch(request, cloudflarePlatform(bindings), ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** A request to the API hostname with a bearer credential. */
export async function api(
  token: string | null,
  path: string,
  init: { method?: string; body?: unknown; raw?: Uint8Array; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...init.headers };
  if (token) headers.Authorization = `Bearer ${token}`;
  let body: BodyInit | undefined;
  if (init.raw) {
    headers["Content-Type"] = "message/rfc822";
    body = init.raw;
  } else body = jsonBody(headers, init.body);
  return exports.default.fetch(new Request(`${API}${path}`, { method: init.method ?? "GET", headers, body }));
}

export async function json<T>(res: Response | Promise<Response>): Promise<T> {
  const r = await res;
  const text = await r.text();
  if (!r.ok) throw new Error(`${r.status}: ${text}`);
  return JSON.parse(text) as T;
}

/** The domain example.com, added without the Cloudflare API, and a mailbox on it for the owner: alice@example.com. */
export async function aliceMailbox(): Promise<{ me: Me; mailbox: Mailbox }> {
  const me = await json<Me>(web("/v1/me"));
  await json(web("/v1/domains", { method: "POST", body: { name: "example.com", mode: "manual" } }));
  const mailbox = await json<Mailbox>(
    web("/v1/mailboxes", { method: "POST", body: { display_name: "Alice", address: "alice@example.com", user_ids: [me.user!.id] } }),
  );
  return { me, mailbox };
}

/** Delivers a message as Email Routing would, and returns the rejection reason if any. `bindings` replaces the test's own. */
export async function deliver(raw: Uint8Array, from: string, to: string, bindings?: Bindings): Promise<string | null> {
  let rejected: string | null = null;
  const message: IncomingEmail = {
    from,
    to,
    raw: new Response(raw).body!,
    reject: (reason) => {
      rejected = reason;
    },
  };
  await handleEmail(message, bindings ? cloudflarePlatform(bindings) : platform);
  return rejected;
}

let seq = 0;
/** A simple text message with a unique Message-ID. */
export function textMessage(opts: { from?: string; to?: string; subject?: string; body?: string; headers?: string[] } = {}): Uint8Array {
  seq++;
  return mime([
    `From: ${opts.from ?? "Eve <eve@sender.test>"}`,
    `To: ${opts.to ?? "alice@example.com"}`,
    `Subject: ${opts.subject ?? `message ${seq}`}`,
    `Message-ID: <t${seq}.${Date.now()}@sender.test>`,
    "Date: Mon, 07 Dec 2026 12:00:00 +0000",
    ...(opts.headers ?? []),
    "",
    opts.body ?? `body ${seq}`,
    "",
  ]);
}

// ---------------------------------------------------------------- a stand-in for the Cloudflare API

export const ACCOUNT = "acc_1";
/** The account's zone. */
export const EXAMPLE_ZONE = { id: "zone_1", name: "example.com", status: "active", account: { id: ACCOUNT, name: "Acme" } };

/** A call the Worker made to the Cloudflare API. */
export interface CloudflareCall {
  method: string;
  path: string;
  body: unknown;
}

/** A successful Cloudflare API answer. */
export const ok = (result: unknown) => Response.json({ success: true, errors: [], result });

/** A failed Cloudflare API answer. */
export const cfError = (status: number, error: { code?: number; message: string }) =>
  Response.json({ success: false, errors: [error], result: null }, { status });

/** Answers finding the account, and a domain's zone by name: one account, whose only zone is example.com. */
function accountLookups(method: string, path: string): Response | undefined {
  if (method !== "GET") return undefined;
  if (path.startsWith("/accounts?")) return ok([{ id: ACCOUNT, name: "Acme" }]);
  if (path.startsWith("/zones?name=")) return ok(path === "/zones?name=example.com" ? [EXAMPLE_ZONE] : []);
  return undefined;
}

/**
 * For the tests in a file, answers the Worker's calls to the Cloudflare API with `answer`, and
 * records each in `calls`. What `answer` leaves out is answered as one account whose only zone is
 * example.com would, or else gets a 404. `elsewhere` answers requests to other hosts first; what
 * it leaves out goes to the network as usual.
 */
export function stubCloudflare(
  calls: CloudflareCall[],
  answer: (method: string, path: string, body: unknown) => Response | undefined,
  elsewhere?: (url: URL) => Response | undefined,
): void {
  beforeAll(() => {
    invalidateConfig();
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const other = elsewhere?.(url);
      if (other) return other;
      if (url.hostname !== "api.cloudflare.com") return real(input, init);
      const path = url.pathname.replace("/client/v4", "") + url.search;
      // Decoded by hand: workerd warns when .text() reads a body that is not typed as text, such as NDJSON.
      const text = new TextDecoder().decode(await req.arrayBuffer());
      let body: unknown = undefined;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        // Not JSON, such as Vectorize's newline-delimited vectors: the text as it is.
        body = text;
      }
      calls.push({ method: req.method, path, body });
      return (
        answer(req.method, path, body) ??
        accountLookups(req.method, path) ??
        cfError(404, { code: 7003, message: `stub: no route ${req.method} ${path}` })
      );
    });
  });
  afterAll(() => {
    vi.restoreAllMocks();
    invalidateConfig();
  });
}
