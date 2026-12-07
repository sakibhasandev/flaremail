// Finding how to unsubscribe from a mailing list, as Gmail does for its Unsubscribe
// link: the List-Unsubscribe header first (RFC 2369, with RFC 8058 one-click), and
// failing that an unsubscribe link in the body. Then doing it.

import type { UnsubscribeInfo, UnsubscribeOption } from "@flaremail/api";
import { getHeader, parseHeaderFields, type HeaderField } from "./mime";

const UNSUBSCRIBE_WORDS = /unsubscri|opt[\s-]?out/i;
const HTML_LIMIT = 2_000_000;

function webUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

function mailtoUrl(value: string): string | null {
  return /^mailto:[^@\s]+@[^@\s]+/i.test(value) ? value : null;
}

/** `List-Unsubscribe: <mailto:…>, <https://…>`: the first of each kind. Folding may leave spaces inside the brackets. */
function fromHeader(fields: HeaderField[]): UnsubscribeInfo | null {
  const header = getHeader(fields, "list-unsubscribe");
  if (!header) return null;
  let url: string | null = null;
  let mailto: string | null = null;
  for (const [, inner] of header.matchAll(/<([^>]+)>/g)) {
    const value = inner!.replace(/\s+/g, "");
    url ??= webUrl(value);
    mailto ??= mailtoUrl(value);
  }
  if (!url && !mailto) return null;
  const post = getHeader(fields, "list-unsubscribe-post") ?? "";
  const oneClick = Boolean(url?.startsWith("https:")) && /List-Unsubscribe\s*=\s*One-Click/i.test(post);
  return { source: "header", url, mailto, one_click: oneClick };
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** The last link that says unsubscribe, or else the last whose address does: senders put it at the end. */
function fromHtml(html: string): UnsubscribeInfo | null {
  let byText: string | null = null;
  let byHref: string | null = null;
  const anchor = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi;
  for (const m of html.slice(0, HTML_LIMIT).matchAll(anchor)) {
    const href = decodeEntities((m[1] ?? m[2] ?? m[3] ?? "").trim());
    if (!webUrl(href) && !mailtoUrl(href)) continue;
    const text = decodeEntities(m[4]!.replace(/<[^>]*>/g, " "));
    if (UNSUBSCRIBE_WORDS.test(text)) byText = href;
    else if (UNSUBSCRIBE_WORDS.test(href)) byHref = href;
  }
  return bodyLink(byText ?? byHref);
}

/** A plain-text body: an address on a line that mentions unsubscribing, or one that says so itself. */
function fromText(text: string): UnsubscribeInfo | null {
  const lines = text.split(/\r?\n/);
  let found: string | null = null;
  lines.forEach((line, i) => {
    const urls = [...line.matchAll(/https?:\/\/[^\s<>"')\]]+/g)].map((m) => m[0]);
    const named = urls.find((u) => UNSUBSCRIBE_WORDS.test(u));
    if (named) found = named;
    else if (UNSUBSCRIBE_WORDS.test(line)) {
      // "To unsubscribe, visit:" with the address on the next line.
      const next = urls[0] ?? lines[i + 1]?.match(/https?:\/\/[^\s<>"')\]]+/)?.[0];
      if (next) found = next;
    }
  });
  return bodyLink(found);
}

function bodyLink(link: string | null): UnsubscribeInfo | null {
  if (!link) return null;
  const mailto = mailtoUrl(link);
  return { source: "body", url: mailto ? null : webUrl(link), mailto, one_click: false };
}

/** What `POST …/unsubscribe` would do, in the order it tries: one-click, then email, then the page. */
export function unsubscribeOption(info: UnsubscribeInfo | null): UnsubscribeOption | undefined {
  if (!info) return undefined;
  if (info.one_click) return { method: "one_click" };
  if (info.mailto) return { method: "email" };
  return info.url ? { method: "website", url: info.url } : undefined;
}

/** From the header alone, for message lists, which do not read bodies. */
export function unsubscribeFromHeader(header: string): UnsubscribeOption | undefined {
  return unsubscribeOption(fromHeader(parseHeaderFields(header)));
}

export function findUnsubscribe(fields: HeaderField[], html: string | null, text: string | null): UnsubscribeInfo | null {
  return fromHeader(fields) ?? (html ? fromHtml(html) : null) ?? (text ? fromText(text) : null);
}

/** The address, subject and body of a `mailto:` link. */
export function parseMailto(link: string): { to: string; subject: string | null; body: string | null } | null {
  const match = /^mailto:([^?]+)(?:\?(.*))?$/i.exec(link);
  if (!match) return null;
  let to: string;
  try {
    to = decodeURIComponent(match[1]!).split(",")[0]!.trim();
  } catch {
    return null;
  }
  const params = new URLSearchParams(match[2] ?? "");
  const get = (name: string) => {
    for (const [key, value] of params) if (key.toLowerCase() === name) return value;
    return null;
  };
  return { to, subject: get("subject"), body: get("body") };
}

/**
 * RFC 8058: a POST with only `List-Unsubscribe=One-Click`, and nothing that identifies
 * the reader, such as cookies. True when the sender accepted it.
 */
export async function postOneClick(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}
