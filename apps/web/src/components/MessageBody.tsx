// Shows a message body safely.
//
// HTML is sanitized with DOMPurify and then shown in an iframe that has no
// scripts and its own Content-Security-Policy. Remote images (and anything
// else remote) are blocked until the reader allows them, so opening a
// message does not tell the sender it was read. Inline `cid:` images come
// from the message's own attachments.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import DOMPurify from "dompurify";
import { ImageOff } from "./icons";
import type { AttachmentInfo } from "@flaremail/api";
import { Collapsible } from "@base-ui/react/collapsible";
import { Button, PlainButton, Tip } from "./ui";
import { markHtml, Marked, useHighlight } from "../lib/highlight";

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
  return { html: doc.body.innerHTML, folded: true };
}

function sanitize(html: string, opts: { allowRemote: boolean; cidUrl: (cid: string) => string | null; foldQuote?: boolean }): Sanitized {
  let blocked = 0;
  const isRemote = (url: string) => /^(https?:)?\/\//i.test(url.trim());
  const purify = DOMPurify();
  purify.addHook("afterSanitizeAttributes", (node) => {
    const el = node as Element;
    if (el.tagName === "A") {
      el.setAttribute("target", "_blank");
      el.setAttribute("rel", "noopener noreferrer");
    }
    for (const attr of ["src", "background", "poster"]) {
      const value = el.getAttribute(attr);
      if (!value) continue;
      if (/^cid:/i.test(value)) {
        const url = opts.cidUrl(value.slice(4));
        if (url) el.setAttribute(attr, url);
        else el.removeAttribute(attr);
      } else if (isRemote(value) && !opts.allowRemote) {
        el.removeAttribute(attr);
        blocked++;
      }
    }
    // srcset can name remote images too; drop it rather than parse it.
    if (el.hasAttribute("srcset")) {
      if (!opts.allowRemote) blocked++;
      el.removeAttribute("srcset");
    }
  });
  // Mail often keeps its <style> in <head>, which sanitizing the body alone would drop.
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const headStyles = [...parsed.head.querySelectorAll("style")].map((s) => s.outerHTML).join("");
  const html2 = purify.sanitize(headStyles + parsed.body.innerHTML, {
    FORCE_BODY: true,
    FORBID_TAGS: ["form", "input", "button", "textarea", "select", "option", "meta", "link", "base", "iframe", "frame", "object", "embed", "script", "svg", "math"],
    FORBID_ATTR: ["action", "formaction", "ping"],
    ALLOW_DATA_ATTR: false,
    ADD_ATTR: ["target"],
  });
  // <style> blocks and style attributes are kept, because mail layouts depend on them.
  // The frame's CSP stops their remote url()s until the reader allows them.
  if (!opts.allowRemote && /url\s*\(\s*['"]?\s*(https?:)?\/\//i.test(html)) blocked++;
  if (opts.foldQuote) return { ...foldQuote(html2), blocked };
  return { html: html2, blocked, folded: false };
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

export function HtmlBody({
  html,
  allowRemote,
  cidUrl,
  foldQuote = true,
}: {
  html: string;
  allowRemote: boolean;
  cidUrl: (cid: string) => string | null;
  /** Hide a reply's quoted earlier message behind "•••", as for plain-text mail. */
  foldQuote?: boolean;
}) {
  const [showQuoted, setShowQuoted] = useState(false);
  const hits = useHighlight("body");
  const { html: clean, folded } = useMemo(() => {
    const out = sanitize(html, { allowRemote, cidUrl, foldQuote: foldQuote && !showQuoted });
    return hits ? { ...out, html: markHtml(out.html, hits) } : out;
  }, [html, allowRemote, cidUrl, foldQuote, showQuoted, hits]);
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(120);

  const origin = window.location.origin;
  const csp = [
    "default-src 'none'",
    `img-src data: blob: ${origin}${allowRemote ? " https: http:" : ""}`,
    "style-src 'unsafe-inline'",
    `font-src data:${allowRemote ? " https:" : ""}`,
    `media-src ${allowRemote ? "https:" : "'none'"}`,
  ].join("; ");
  const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"><base target="_blank"><style>${FRAME_STYLE}</style></head><body>${clean}</body></html>`;

  // Sizes the frame to the message, so it scrolls with the page as in other webmail.
  // Measures the body, not the document: the document is never shorter than the
  // frame, so measuring it could only ever grow the frame.
  const stopWatching = useRef<() => void>(undefined);
  const onLoad = useCallback(() => {
    stopWatching.current?.();
    const doc = frame.current?.contentDocument;
    const win = frame.current?.contentWindow;
    const body = doc?.body;
    if (!doc || !win || !body) return;
    const measure = () => {
      const rect = body.getBoundingClientRect();
      const marginBottom = parseFloat(win.getComputedStyle(body).marginBottom) || 0;
      // scrollHeight covers a body whose own CSS fixes its height, such as `height: 100%`.
      const bottom = Math.max(rect.bottom, rect.top + body.scrollHeight) + marginBottom;
      setHeight(Math.max(40, Math.ceil(bottom)));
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
            onClick={() => setShowQuoted(true)}
            aria-label="Show quoted text"
            className="mt-2 rounded bg-subtle px-2 py-0.5 text-xs font-medium text-muted hover:bg-hover"
          >
            •••
          </PlainButton>
        </Tip>
      )}
    </>
  );
}

export function countBlocked(html: string): number {
  return sanitize(html, { allowRemote: false, cidUrl: () => null }).blocked;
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
    else if (/wrote:$/.test(l) && i === cut - 1) {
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
  junk: "Images are hidden because this message is in Junk.",
  unverified: "Images are hidden because this message failed sender checks.",
};

/** Says why a message's remote images are hidden, and offers to show them. */
export function RemoteImagesBanner({
  reason,
  onShow,
  onAlways,
}: {
  reason: keyof typeof HIDDEN_BECAUSE;
  onShow: () => void;
  /** Left out where trusting the sender does not apply. */
  onAlways?: () => void;
}) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md border border-line bg-subtle px-3 py-2 text-sm text-muted">
      <ImageOff className="size-4" />
      <span className="flex-1">{HIDDEN_BECAUSE[reason]}</span>
      <Button size="sm" onClick={onShow}>
        Show images
      </Button>
      {onAlways && (
        <Button size="sm" variant="ghost" onClick={onAlways}>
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
    const n = byCid.get(decodeURIComponent(cid).replace(/^<|>$/g, "").toLowerCase());
    return n === undefined ? null : `${base}/attachments/${n}?inline=1`;
  };
}
