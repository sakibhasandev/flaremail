// A message's remote images, fetched by the Worker for the web inbox once the reader allows them.
//
// The browser never fetches a sender's URL itself. If it did, a remote image could redirect
// back to the web inbox's own host, and the browser would send that request with the reader's
// Access cookie and act on what the answer sets: an image that redirects to
// /cdn-cgi/access/logout would sign them out. Here the redirects are followed by the Worker,
// which has no cookie to send, and the sender also never sees the reader's IP address.

/**
 * What a message may show from elsewhere: images. Fonts load directly, since the browser
 * fetches them without cookies after a redirect, and the web inbox plays no media.
 */
const REMOTE_TYPE = /^image\/[\w.+-]+$/i;

/** The most of one image that is passed on. */
export const REMOTE_LIMIT = 25 * 1024 * 1024;

const REMOTE_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;

/** An empty answer: what an image that cannot be shown gets. */
function refused(status: number): Response {
  return new Response(null, { status, headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
}

/** A URL a message may load from: http or https, on a host other than this install's. */
function remoteUrl(value: string, base: URL | undefined, ownHosts: Set<string>): URL | null {
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  if (ownHosts.has(url.hostname.replace(/\.+$/, "").toLowerCase())) return null;
  return url;
}

/**
 * Fetches `value` for a message, following its redirects here, with no cookie or credential
 * of the reader's. Only images are passed on, at most REMOTE_LIMIT bytes, with headers that
 * keep a page from running if one is opened directly (an SVG image).
 */
export async function fetchRemote(value: string, ownHosts: string[]): Promise<Response> {
  const own = new Set(ownHosts.map((h) => h.toLowerCase()));
  let url = remoteUrl(value, undefined, own);
  if (!url) return refused(400);
  const headers: Record<string, string> = {
    Accept: "image/avif,image/webp,image/*;q=0.8",
    "User-Agent": "Mozilla/5.0 (compatible; flaremail)",
  };
  const signal = AbortSignal.timeout(REMOTE_TIMEOUT_MS);
  let res: Response;
  for (let hops = 0; ; hops++) {
    try {
      res = await fetch(url, { headers, redirect: "manual", signal });
    } catch {
      return refused(502);
    }
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("Location") : null;
    if (!location) break;
    await res.body?.cancel();
    if (hops >= MAX_REDIRECTS) return refused(502);
    url = remoteUrl(location, url, own);
    if (!url) return refused(502);
  }
  const type = res.headers.get("Content-Type")?.split(";")[0]?.trim() ?? "";
  if (res.status !== 200 || !REMOTE_TYPE.test(type)) {
    await res.body?.cancel();
    return refused(res.status === 404 ? 404 : 502);
  }
  const length = Number(res.headers.get("Content-Length") ?? NaN);
  if (length > REMOTE_LIMIT) {
    await res.body?.cancel();
    return refused(413);
  }
  const out = new Headers({
    "Content-Type": type,
    "Cache-Control": "private, max-age=86400",
    // Opened directly, as an SVG image might be, it is a page that can run nothing.
    "Content-Security-Policy": "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
  });
  if (Number.isFinite(length)) out.set("Content-Length", String(length));
  for (const name of ["Last-Modified", "ETag"]) {
    const v = res.headers.get(name);
    if (v) out.set(name, v);
  }
  return new Response(res.body ? limited(res.body, REMOTE_LIMIT) : null, { headers: out });
}

/** Passes a body on, and fails it once it passes `limit` bytes, for answers that did not say their length. */
function limited(body: ReadableStream<Uint8Array>, limit: number): ReadableStream<Uint8Array> {
  let seen = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > limit) controller.error(new Error("Remote content is too large."));
        else controller.enqueue(chunk);
      },
    }),
  );
}
