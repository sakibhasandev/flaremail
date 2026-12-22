// Shows a message body safely.
//
// HTML is sanitized with DOMPurify and then shown in an iframe that has no
// scripts and its own Content-Security-Policy. Remote images (and anything
// else remote) are blocked until the reader allows them, so opening a
// message does not tell the sender it was read. Inline `cid:` images come
// from the message's own attachments, which are the only URLs on this site
// a message can load.

import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { ImageOff } from "./icons";
import type { AttachmentInfo } from "@flaremail/api";
import { Collapsible } from "@base-ui/react/collapsible";
import { Button, cx, PlainButton, Spinner, Tip } from "./ui";
import { Marked, useHighlight } from "../lib/highlight";
import { afterPaint, fingerprint, PREPARE_AT_ONCE, preparedKey, preparedQuery } from "./prepareBody";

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
