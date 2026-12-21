// Shows a message body safely.
//
// HTML is sanitized with DOMPurify and then shown in an iframe that has no
// scripts and its own Content-Security-Policy. Remote images (and anything
// else remote) are blocked until the reader allows them, so opening a
// message does not tell the sender it was read. Inline `cid:` images come
// from the message's own attachments, which are the only URLs on this site
// a message can load.

import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { queryOptions, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import DOMPurify from "dompurify";
import { ImageOff } from "./icons";
import type { AttachmentInfo } from "@flaremail/api";
import { Collapsible } from "@base-ui/react/collapsible";
import { Button, cx, PlainButton, Spinner, Tip } from "./ui";
import { markHtml, Marked, useHighlight } from "../lib/highlight";
import { cleanCss, remoteViaWorker, urlKind } from "../lib/messageUrls";

interface Sanitized {
  html: string;
  blocked: number;
  /** A quoted earlier message at the end was left out (see `foldQuote`). */
  folded: boolean;
}

/**
 * The quoted earlier message at the end of a reply, as Gmail, Apple Mail,
 * Thunderbird and flaremail mark it. Not a forward, which is the message itself,
 * and only after something the sender wrote.
 */
function trailingQuote(body: HTMLElement): Element | null {
  for (const el of body.querySelectorAll(".gmail_quote, blockquote[type=cite]")) {
    if (/^\s*-+\s*Forwarded message/i.test(el.textContent ?? "")) return null;
    const before = body.ownerDocument.createRange();
    before.setStart(body, 0);
    before.setEndBefore(el);
    const after = body.ownerDocument.createRange();
    after.setStartAfter(el);
    after.setEnd(body, body.childNodes.length);
    if (!before.toString().trim()) return null;
    if (!after.toString().trim()) return el;
  }
  return null;
}

/** Leaves out a reply's trailing quote, with the attribution line just before it. */
function foldQuote(html: string): { html: string; folded: boolean } {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const quote = trailingQuote(doc.body);
  if (!quote) return { html, folded: false };
  // The parser moves <style> blocks that open the HTML, as sanitizing leaves them, into
  // <head>; they go back in front. Left in <body>, their CSS would count as written text.
  const headStyles = [...doc.head.querySelectorAll("style")].map((s) => s.outerHTML).join("");
  const prev = quote.previousElementSibling;
  if (prev?.classList.contains("moz-cite-prefix")) prev.remove();
  // Line breaks that only separated the reply from the quote.
  let gap = quote.previousSibling;
  while (gap && (gap.nodeName === "BR" || (gap.nodeType === 3 && !gap.textContent?.trim()))) {
    const before = gap.previousSibling;
    gap.remove();
    gap = before;
  }
  quote.remove();
  return { html: headStyles + doc.body.innerHTML, folded: true };
}

interface SanitizeOptions {
  /**
   * Where remote images load through the Worker once the reader allows them, such as
   * `/v1/mailboxes/mb1/remote` (see lib/messageUrls.ts); null while they are hidden.
   */
  remotePath: string | null;
  noImages?: boolean;
  cidUrl: (cid: string) => string | null;
  foldQuote?: boolean;
}

/** Attributes that load what their URL names into the message. */
const URL_ATTRIBUTES = ["src", "background", "poster"];

/** Links open outside the frame. `target` is kept on nothing else. */
function openOutside(el: Element) {
  if (el.tagName === "A" || el.tagName === "AREA") {
    el.setAttribute("target", "_blank");
    el.setAttribute("rel", "noopener noreferrer");
  }
}

/**
 * Keeps, points elsewhere or removes one URL attribute, and says whether removing it hid an image:
 * `cid:` URLs load the message's own attachment, URLs on this site are removed, and remote ones are
 * removed until the reader allows them, and then load through the Worker. With `noImages`, every
 * one is removed.
 */
function checkUrl(el: Element, attr: string, opts: SanitizeOptions, page: string): boolean {
  const value = el.getAttribute(attr);
  if (!value) return false;
  const kind = urlKind(value, page);
  if (opts.noImages) {
    // Not even ones in the message itself or written into it as data.
    el.removeAttribute(attr);
    return true;
  }
  if (kind === "cid") {
    const url = opts.cidUrl(value.trim().slice(4));
    if (url) el.setAttribute(attr, url);
    else el.removeAttribute(attr);
    return false;
  }
  if (kind === "local") {
    el.removeAttribute(attr);
    return false;
  }
  if (kind === "remote") {
    if (opts.remotePath === null) {
      el.removeAttribute(attr);
      return true;
    }
    el.setAttribute(attr, remoteViaWorker(value, page, opts.remotePath));
  }
  return false;
}

/** Cleans an element's style attribute, and says whether it refers to anything remote. */
function cleanStyleAttribute(el: Element, page: string, remotePath: string | null): boolean {
  const style = el.getAttribute("style");
  if (!style) return false;
  const clean = cleanCss(style, page, remotePath ?? undefined);
  if (clean.css !== style) el.setAttribute("style", clean.css);
  return clean.remote;
}

/** Cleans a <style> block, and says whether it refers to anything remote. */
function cleanStyleBlock(el: Element, page: string, remotePath: string | null): boolean {
  if (el.tagName !== "STYLE" || !el.textContent) return false;
  const clean = cleanCss(el.textContent, page, remotePath ?? undefined);
  if (clean.css !== el.textContent) el.textContent = clean.css;
  return clean.remote;
}

/**
 * srcset can name remote images too; drops it rather than parse it, leaving src, and says
 * whether that hid images the reader has not allowed.
 */
function dropSrcset(el: Element, opts: SanitizeOptions): boolean {
  if (!el.hasAttribute("srcset")) return false;
  el.removeAttribute("srcset");
  return opts.remotePath === null || Boolean(opts.noImages);
}

/**
 * Sanitizes a body in steps, pausing (`yield`) after each part that parses the whole of it,
 * so a large body can be prepared a step at a time (see `prepareLater`).
 */
function* sanitizeSteps(html: string, opts: SanitizeOptions): Generator<void, Sanitized> {
  let blocked = 0;
  let remoteCss = false;
  // A srcdoc frame reads relative URLs against the page that holds it.
  const page = document.baseURI;
  const purify = DOMPurify();
  purify.addHook("afterSanitizeAttributes", (node) => {
    const el = node as Element;
    openOutside(el);
    for (const attr of URL_ATTRIBUTES) if (checkUrl(el, attr, opts, page)) blocked++;
    // <style> blocks and style attributes are kept, because mail layouts depend on them,
    // without what they would load from this site. The frame's CSP stops their remote
    // url()s until the reader allows them; then they load through the Worker.
    if (cleanStyleAttribute(el, page, opts.remotePath)) remoteCss = true;
    if (cleanStyleBlock(el, page, opts.remotePath)) remoteCss = true;
    if (dropSrcset(el, opts)) blocked++;
  });
  // Mail often keeps its <style> in <head>, which sanitizing the body alone would drop.
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const headStyles = [...parsed.head.querySelectorAll("style")].map((s) => s.outerHTML).join("");
  const body = parsed.body.innerHTML;
  yield;
  const html2 = purify.sanitize(headStyles + body, {
    FORCE_BODY: true,
    FORBID_TAGS: ["form", "input", "button", "textarea", "select", "option", "meta", "link", "base", "iframe", "frame", "object", "embed", "script", "svg", "math"],
    FORBID_ATTR: ["action", "formaction", "ping"],
    ALLOW_DATA_ATTR: false,
  });
  if (opts.remotePath === null && remoteCss) blocked++;
  if (!opts.foldQuote) return { html: html2, blocked, folded: false };
  yield;
  return { ...foldQuote(html2), blocked };
}

const FRAME_STYLE = `
  html { color-scheme: light; }
  body { display: flow-root; margin: 0; padding: 4px 2px; font: 14px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #1c1917; background: #fff; overflow-wrap: anywhere; }
  img { max-width: 100%; height: auto; }
  table { max-width: 100%; }
  pre { white-space: pre-wrap; }
  blockquote { margin: 0 0 0 .5em; padding-left: .75em; border-left: 3px solid #e4e1dd; color: #57534e; }
  a[href] { color: #c2410c; }
  /* The headers of a message attached inline (a forward), as the parser writes them. */
  .postal-email-header { margin: 1em 0; padding: .6em .8em; border: 1px solid #e7e5e4; border-radius: 6px; background: #fafaf9; font-size: 13px; color: #44403c; }
  .postal-email-header-row { display: flex; gap: .4em; }
  .postal-email-header-key { flex: none; font-weight: 600; }
  .postal-email-header-key::after { content: ":"; }
  .postal-email-header-value { min-width: 0; }
  .postal-email-header a { color: inherit; text-decoration: none; }
  /* What the search found, as in Gmail. */
  mark.search-hit { background: #fde293 !important; color: #222 !important; }
`;

// ---------------------------------------------------------------- preparing a body
//
// Sanitizing, folding the quote and marking search hits each parse the whole
// message, which for a large newsletter or a long thread takes long enough to
// freeze the page if it happens while the click that opened it is rendered. So a
// body is prepared as a query: a small one at once, as it renders; a large one
// only once the message around it is on screen, a step at a time with the page
// free to answer between steps, suspending until it is done. Prepared bodies are
// kept, so going back to a message does not prepare it again.

/** Bodies up to this many characters are prepared as they render; it takes a few tens of milliseconds at most. */
const PREPARE_AT_ONCE = 150 * 1024;

/** Lets the browser handle input and paint before going on. */
function yieldToPage(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  return scheduler?.yield ? scheduler.yield() : new Promise((resolve) => setTimeout(resolve, 0));
}

/** Resolves once the browser has painted, or soon after should it not paint, as in a hidden tab. */
function afterPaint(): Promise<void> {
  return new Promise((resolve) => {
    const fallback = setTimeout(resolve, 100);
    requestAnimationFrame(() =>
      setTimeout(() => {
        clearTimeout(fallback);
        resolve();
      }, 0),
    );
  });
}

/** A short fingerprint of a body that has no message to name it by, such as a quote in the compose window. */
function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return `${text.length}:${(h >>> 0).toString(36)}`;
}

interface PrepareOptions {
  /** Where remote images load through the Worker, or null while they are hidden (see `SanitizeOptions`). */
  remotePath: string | null;
  noImages: boolean;
  cidUrl: (cid: string) => string | null;
  foldQuote: boolean;
  hits: RegExp | undefined;
}

function* prepareSteps(html: string, { hits, ...opts }: PrepareOptions): Generator<void, Sanitized> {
  const out = yield* sanitizeSteps(html, opts);
  if (!hits) return out;
  yield;
  return { ...out, html: markHtml(out.html, hits) };
}

function prepareNow(html: string, opts: PrepareOptions): Sanitized {
  const steps = prepareSteps(html, opts);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

async function prepareLater(html: string, opts: PrepareOptions): Promise<Sanitized> {
  const steps = prepareSteps(html, opts);
  await afterPaint();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    await yieldToPage();
  }
}

const preparedKey = (key: string, opts: Pick<PrepareOptions, "remotePath" | "noImages" | "foldQuote" | "hits">) =>
  ["prepared-html", key, opts.remotePath, opts.noImages, opts.foldQuote, opts.hits ? `${opts.hits.flags}:${opts.hits.source}` : null] as const;

/** A body made safe to show. `key` names the body: the same key must always mean the same HTML. */
function preparedQuery(key: string, html: string, opts: PrepareOptions) {
  return queryOptions({
    queryKey: preparedKey(key, opts),
    queryFn: () => prepareLater(html, opts),
    initialData: html.length <= PREPARE_AT_ONCE ? () => prepareNow(html, opts) : undefined,
    staleTime: Infinity,
    gcTime: 2 * 60_000,
    retry: false,
  });
}

/** A spinner in the message's text's place while a large body is prepared. */
function BodyLoading() {
  return (
    <div role="status" aria-label="Loading message" className="flex animate-fade-in justify-center py-10">
      <Spinner className="size-6" />
    </div>
  );
}

interface HtmlBodyProps {
  html: string;
  /**
   * Names the body, such as a message's mailbox and ID, so it is prepared once and kept.
   * Without one, the HTML's fingerprint names it.
   */
  cacheKey?: string;
  allowRemote: boolean;
  /**
   * Where the Worker fetches remote images for this mailbox, such as `/v1/mailboxes/mb1/remote`
   * (see lib/messageUrls.ts). Without it they stay hidden, allowed or not.
   */
  remotePath?: string;
  /** Show no images at all, as for spam: not the message's own, not data ones, not remote ones. */
  noImages?: boolean;
  cidUrl: (cid: string) => string | null;
  /** Where this message's own attachments are served, such as `/v1/…/messages/m1/attachments/`: with `remotePath`, the only places on this site the frame loads images from. */
  attachmentsPath?: string;
  /** Hide a reply's quoted earlier message behind "•••", as for plain-text mail. */
  foldQuote?: boolean;
  /** Shown above the body, given how many images it hides, such as a banner offering to show them. */
  banner?: (blocked: number) => ReactNode;
}

/** Where remote images load through the Worker, once they are allowed and there is a Worker path to load them through. */
const remotePathOf = (props: Pick<HtmlBodyProps, "allowRemote" | "remotePath">) => (props.allowRemote ? (props.remotePath ?? null) : null);

/** A message's HTML in a sandboxed frame, with a spinner in its place while a large one is prepared. */
export function HtmlBody(props: HtmlBodyProps) {
  const qc = useQueryClient();
  const hits = useHighlight("body");
  const key = useMemo(() => props.cacheKey ?? fingerprint(props.html), [props.cacheKey, props.html]);
  // A large body starts being prepared only once the message around it is on screen. Begun
  // while the click that opened the message renders, it would hold all of that back too.
  const [onScreen, setOnScreen] = useState(
    () =>
      props.html.length <= PREPARE_AT_ONCE ||
      qc.getQueryData(
        preparedKey(key, { remotePath: remotePathOf(props), noImages: props.noImages ?? false, foldQuote: props.foldQuote ?? true, hits }),
      ) !== undefined,
  );
  useEffect(() => {
    if (onScreen) return;
    let live = true;
    void afterPaint().then(() => live && setOnScreen(true));
    return () => {
      live = false;
    };
  }, [onScreen]);
  if (!onScreen) return <BodyLoading />;
  return (
    <Suspense fallback={<BodyLoading />}>
      <PreparedHtmlBody {...props} bodyKey={key} hits={hits} />
    </Suspense>
  );
}

function PreparedHtmlBody({
  html,
  bodyKey,
  hits,
  allowRemote,
  remotePath: workerPath,
  noImages = false,
  cidUrl,
  attachmentsPath,
  foldQuote = true,
  banner,
}: HtmlBodyProps & { bodyKey: string; hits: RegExp | undefined }) {
  const remotePath = remotePathOf({ allowRemote, remotePath: workerPath });
  const [showQuoted, setShowQuoted] = useState(false);
  // Showing the quote prepares the body again; the folded one stays until that is done.
  const [unfolding, startUnfolding] = useTransition();
  const { data } = useSuspenseQuery(preparedQuery(bodyKey, html, { remotePath, noImages, cidUrl, foldQuote: foldQuote && !showQuoted, hits }));
  const { html: clean, folded, blocked } = data;
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(120);

  const csp = frameCsp(window.location.origin, attachmentsPath, noImages ? "none" : remotePath !== null, remotePath ?? undefined);
  const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp.replaceAll('"', "&quot;")}"><meta name="referrer" content="no-referrer"><base target="_blank"><style>${FRAME_STYLE}</style></head><body>${clean}</body></html>`;

  // Sizes the frame to the message, so it scrolls with the page as in other webmail.
  // Measures the body, not the document: the document is never shorter than the
  // frame, so measuring it could only ever grow the frame.
  const stopWatching = useRef<() => void>(undefined);
  const onLoad = useCallback(() => {
    stopWatching.current?.();
    const el = frame.current;
    const doc = el?.contentDocument;
    const win = el?.contentWindow;
    const body = doc?.body;
    if (!el || !doc || !win || !body) return;
    /** How tall the body would have the frame, with the frame `height` tall. */
    const needAt = (height: number) => {
      el.style.height = `${height}px`;
      const rect = body.getBoundingClientRect();
      const marginBottom = parseFloat(win.getComputedStyle(body).marginBottom) || 0;
      // scrollHeight covers a body whose own CSS fixes its height, such as `height: 100%`.
      return Math.ceil(Math.max(rect.bottom, rect.top + body.scrollHeight) + marginBottom);
    };
    const measure = () => {
      const shown = parseFloat(el.style.height) || el.clientHeight;
      const next = nextFrameHeight(shown, needAt);
      // As it was until React renders the new height, so trying one changes nothing an observer sees.
      el.style.height = `${shown}px`;
      setHeight(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    // Images and fonts that finish loading later; their load events don't bubble.
    doc.addEventListener("load", measure, true);
    stopWatching.current = () => {
      observer.disconnect();
      doc.removeEventListener("load", measure, true);
    };
  }, []);
  useEffect(() => () => stopWatching.current?.(), []);

  return (
    <>
      {banner?.(blocked)}
      <iframe
        ref={frame}
        title="Message"
        // Same origin lets the page measure the frame; without allow-scripts nothing in it runs.
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        onLoad={onLoad}
        srcDoc={srcDoc}
        className="w-full rounded-md bg-white"
        style={{ height }}
      />
      {folded && (
        <Tip label="Show quoted text">
          <PlainButton
            onClick={() => startUnfolding(() => setShowQuoted(true))}
            aria-label="Show quoted text"
            aria-busy={unfolding}
            className={cx(
              "mt-2 rounded bg-subtle px-2 py-0.5 text-xs font-medium text-muted transition-colors hover:bg-hover",
              unfolding && "animate-pulse",
            )}
          >
            •••
          </PlainButton>
        </Tip>
      )}
    </>
  );
}

/** The tallest a message's frame grows, about 500 screens; a longer message scrolls inside it. */
const MAX_FRAME_HEIGHT = 500_000;

/**
 * The frame's next height, from its height now and `needAt`, which sets the frame to a height
 * and says how tall the body would then have it: tall enough for the body, taller as late
 * images and fonts make it taller, shorter as it gets shorter. A body whose height follows the
 * frame's own, as with `html, body { height: 100% }` or `body { height: 100vh }`, is always
 * taller than the frame by its padding or margin, so fitting the frame to it would grow both
 * forever. So a taller frame is tried first, and kept only if the body does not then grow by
 * as much again; and a shorter one is kept only if the body fits in it, as one that grows as
 * the frame shrinks would have the frame shrink and grow by turns.
 */
export function nextFrameHeight(shown: number, needAt: (height: number) => number): number {
  const want = needAt(shown);
  if (want <= shown) {
    const shorter = Math.max(40, want);
    return shorter >= shown || needAt(shorter) <= shorter ? shorter : shown;
  }
  const next = Math.min(want, MAX_FRAME_HEIGHT);
  if (next <= shown) return shown;
  const again = needAt(next);
  // A pixel either way is rounding.
  return again > want && again - want >= next - shown - 1 ? shown : next;
}

/**
 * The frame's Content-Security-Policy. Images load from data, and on this site only from
 * the message's own attachments; remote ones only once allowed, and then only through the
 * Worker at `remotePath` (see lib/messageUrls.ts), never from the sender's URL itself. Remote
 * fonts load directly once allowed. Media never loads: the browser would fetch it itself. With
 * `"none"`, as for spam, no image loads from anywhere, whatever got past preparing it.
 */
export function frameCsp(origin: string, attachmentsPath: string | undefined, allowRemote: boolean | "none", remotePath?: string): string {
  // A source's path ends at ";" or "," and its list at whitespace, so those stay encoded.
  const source = (path: string) => ` ${origin}${path.replace(/[;,\s]/g, encodeURIComponent)}`;
  const own = attachmentsPath ? source(attachmentsPath) : "";
  // A path source without a trailing slash matches that path alone; the query does not count.
  const remote = allowRemote === true && remotePath ? source(remotePath) : "";
  return [
    "default-src 'none'",
    allowRemote === "none" ? "img-src 'none'" : `img-src data: blob:${own}${remote}`,
    "style-src 'unsafe-inline'",
    `font-src data:${allowRemote === true ? " https:" : ""}`,
    "media-src 'none'",
  ].join("; ");
}

const URL_RE = /\b(https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?])/g;

function Linkified({ text }: { text: string }) {
  const parts = text.split(URL_RE);
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <a key={i} href={p} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">
            <Marked text={p} part="body" />
          </a>
        ) : (
          <Marked key={i} text={p} part="body" />
        ),
      )}
    </>
  );
}

/** Plain text, with links, and quoted replies folded away. */
export function TextBody({ text }: { text: string }) {
  const [showQuoted, setShowQuoted] = useState(false);
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  // Find where the trailing quoted block starts (including its "On … wrote:" line).
  let cut = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!.trim();
    if (l.startsWith(">") || l === "") cut = i;
    else if (l.endsWith("wrote:") && i === cut - 1) {
      cut = i;
      break;
    } else break;
  }
  const hasQuote = cut < lines.length && lines.slice(cut).some((l) => l.trim().startsWith(">"));
  const renderLines = (part: string[], offset: number) =>
    part.map((line, i) => (
      <div key={offset + i} className={line.trimStart().startsWith(">") ? "border-l-2 border-line-strong pl-2 text-muted" : undefined}>
        {line ? <Linkified text={line} /> : "\u00a0"}
      </div>
    ));
  const lineClass = "font-sans break-words whitespace-pre-wrap";
  if (!hasQuote) {
    return (
      <div className="text-sm leading-relaxed">
        <div className={lineClass}>{renderLines(lines, 0)}</div>
      </div>
    );
  }
  return (
    <Collapsible.Root open={showQuoted} onOpenChange={setShowQuoted} className="text-sm leading-relaxed">
      <div className={lineClass}>{renderLines(lines.slice(0, cut), 0)}</div>
      <Collapsible.Panel className={lineClass}>{renderLines(lines.slice(cut), cut)}</Collapsible.Panel>
      <Tip label={showQuoted ? "Hide quoted text" : "Show quoted text"}>
        <Collapsible.Trigger
          className="mt-2 rounded bg-subtle px-2 py-0.5 text-xs font-medium text-muted hover:bg-hover"
          aria-label={showQuoted ? "Hide quoted text" : "Show quoted text"}
        >
          •••
        </Collapsible.Trigger>
      </Tip>
    </Collapsible.Root>
  );
}

const HIDDEN_BECAUSE = {
  setting: "Images are hidden so the sender cannot tell you opened this message.",
  junk: "Images are hidden because this message is in Junk. Report not junk to see them.",
  flagged: "Images are hidden because the spam filter flagged this message. Choose Looks safe to see them.",
  unverified: "Images are hidden because this message failed sender checks.",
};

/** Says why a message's images are hidden, and offers to show them where that is allowed. */
export function RemoteImagesBanner({
  reason,
  onShow,
  showing,
  onAlways,
}: {
  reason: keyof typeof HIDDEN_BECAUSE;
  /** Left out for spam, whose images show only once its sender is allowed. */
  onShow?: () => void;
  /** The images are on their way: the body is being prepared again with them. */
  showing?: boolean;
  /** Left out where trusting the sender does not apply. */
  onAlways?: () => void;
}) {
  return (
    <div className="mb-3 flex animate-drop-in flex-wrap items-center gap-2 rounded-md border border-line bg-subtle px-3 py-2 text-sm text-muted">
      <ImageOff className="size-4" />
      <span className="flex-1">{HIDDEN_BECAUSE[reason]}</span>
      {onShow && (
        <Button size="sm" busy={showing} onClick={onShow}>
          Show images
        </Button>
      )}
      {onAlways && (
        <Button size="sm" variant="ghost" disabled={showing} onClick={onAlways}>
          Always from this sender
        </Button>
      )}
    </div>
  );
}

/** Maps `cid:` references to the attachment URLs that serve them. */
export function cidResolver(base: string, attachments: AttachmentInfo[]) {
  const byCid = new Map<string, number>();
  for (const a of attachments) if (a.content_id) byCid.set(a.content_id.toLowerCase(), a.index);
  return (cid: string): string | null => {
    let id = cid;
    try {
      id = decodeURIComponent(cid);
    } catch {
      // Not percent-encoded after all, such as `cid:50%`.
    }
    const n = byCid.get(id.replace(/^<|>$/g, "").toLowerCase());
    return n === undefined ? null : `${base}/attachments/${n}?inline=1`;
  };
}
