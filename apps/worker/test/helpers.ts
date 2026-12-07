import { env, exports } from "cloudflare:workers";
import { handleEmail } from "../src/mail/receive";
import type { AppEnv } from "../src/env";

/** A raw message from header and body lines, with CRLF line ends. */
export function mime(lines: string[]): Uint8Array {
  return new TextEncoder().encode(lines.join("\r\n"));
}

export const WEB = "http://localhost";
export const API = "http://api.test";

/** A request to the web hostname, signed in as the owner (dev bypass). */
export async function web(path: string, init: { method?: string; body?: unknown; origin?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { Origin: init.origin ?? WEB };
  let body: BodyInit | undefined;
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  return exports.default.fetch(new Request(`${WEB}${path}`, { method: init.method ?? "GET", headers, body }));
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
  } else if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  return exports.default.fetch(new Request(`${API}${path}`, { method: init.method ?? "GET", headers, body }));
}

export async function json<T>(res: Response | Promise<Response>): Promise<T> {
  const r = await res;
  const text = await r.text();
  if (!r.ok) throw new Error(`${r.status}: ${text}`);
  return JSON.parse(text) as T;
}

/** Delivers a message as Email Routing would, and returns the rejection reason if any. */
export async function deliver(raw: Uint8Array, from: string, to: string): Promise<string | null> {
  let rejected: string | null = null;
  const message = {
    from,
    to,
    raw: new Response(raw).body!,
    rawSize: raw.length,
    headers: new Headers(),
    setReject: (reason: string) => {
      rejected = reason;
    },
    forward: async () => ({ messageId: "" }),
    reply: async () => ({ messageId: "" }),
  } as unknown as ForwardableEmailMessage;
  await handleEmail(message, env as unknown as AppEnv);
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
