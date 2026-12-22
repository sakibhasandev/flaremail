// One row of a list: a message, or a conversation by its newest message.

import { useState, type DragEvent } from "react";
import { Archive, Copy, MailOpen, Mail, Package, Paperclip, Star, Trash2 } from "../icons";
import type { AttachmentPreview, Category, ConversationSummary, Folder, MessageSummary } from "@flaremail/api";
import { displayName, folderLabel, hasFlag, listDate } from "../../lib/format";
import type { Density } from "../../lib/display";
import { CATEGORY_META } from "../categories";
import { Toggle } from "@base-ui/react/toggle";
import { CheckboxControl, cx, IconButton, PlainButton } from "../ui";
import { endMessageDrag } from "../../lib/drag";
import { FileIcon } from "../FileIcon";
import { freshCode, showsDetails, trackingLink, useCopy } from "../KeyDetails";
import { Marked } from "../../lib/highlight";
import { useArrival } from "../../lib/motion";

export function MessageRow({
  m,
  unread,
  starred: flagged,
  ownAddresses,
  folders,
  showFolder,
  sentLike,
  density,
  chip,
  active,
  selected,
  onSelect,
  onOpen,
  onStar,
  onArchive,
  deleteLabel,
  onDelete,
  onToggleRead,
  onUnsubscribe,
  unsubscribing,
  onDragStart,
  onIntent,
}: {
  m: MessageSummary;
  /** The row's, which for a conversation is any of its messages'. */
  unread: boolean;
  starred: boolean;
  /** The mailbox's addresses, which show as "me". */
  ownAddresses: Set<string>;
  folders: Folder[];
  showFolder: boolean;
  sentLike: boolean;
  density: Density;
  chip?: Category;
  active: boolean;
  selected: boolean;
  onSelect: (on: boolean) => void;
  onOpen: () => void;
  onStar: () => void;
  /** Left out where archiving does not apply. */
  onArchive?: () => void;
  deleteLabel: string;
  onDelete: () => void;
  onToggleRead: () => void;
  /** Mail from a list: Gmail's Unsubscribe among the hover actions. */
  onUnsubscribe?: () => void;
  unsubscribing?: boolean;
  /** Dragging the row onto a folder in the sidebar moves it. */
  onDragStart: (e: DragEvent<HTMLDivElement>) => void;
  /** The pointer came to rest on the row (true), or left it (false). */
  onIntent: (on: boolean) => void;
}) {
  const own = folders.find((f) => f.id === m.folder_id);
  // In search results each message shows what its own folder would show.
  const outgoing = showFolder ? own?.role === "sent" || own?.role === "drafts" : sentLike;
  const copy = useCopy();
  const code = showsDetails(own?.role) ? freshCode(m) : null;
  const track = showsDetails(own?.role) ? trackingLink(m.details) : null;
  // Only the default density shows attachments under the message.
  const files = density === "default" ? (m.attachment_preview ?? []) : [];
  const compact = density === "compact";
  // Dropped once the fade has played: shown again after a message is closed, the list would replay it.
  const [entering, setEntering] = useState(useArrival());
  return (
    <div
      role="listitem"
      data-entering={entering || undefined}
      onAnimationEnd={(e) => e.target === e.currentTarget && setEntering(false)}
      className={cx(
        "mail-row group relative flex cursor-pointer items-center gap-3 border-b border-line/70 px-4 hover:z-10 hover:bg-row-hover",
        compact ? "py-1 sm:min-h-8" : "py-2 sm:min-h-10",
        rowBackground(active || selected, unread),
      )}
      onClick={onOpen}
      onPointerEnter={(e) => e.pointerType === "mouse" && onIntent(true)}
      onPointerLeave={() => onIntent(false)}
      draggable
      onDragStart={onDragStart}
      onDragEnd={endMessageDrag}
    >
      <RowMarks m={m} selected={selected} onSelect={onSelect} flagged={flagged} onStar={onStar} top={files.length > 0} />
      <PlainButton onClick={(e) => { e.stopPropagation(); onOpen(); }}
        className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 text-left @2xl:grid-cols-[12.5rem_minmax(0,1fr)_auto]">
        <RowFrom m={m} outgoing={outgoing} ownAddresses={ownAddresses} unread={unread} />
        <RowSubject m={m} outgoing={outgoing} folder={showFolder ? own : undefined} chip={chip} code={code} unread={unread} />
        <RowDate m={m} unread={unread} paperclip={m.has_attachments && files.length === 0} />
        {files.length > 0 && <RowAttachments files={files} />}
      </PlainButton>
      <RowActions
        compact={compact}
        unread={unread}
        onArchive={onArchive}
        deleteLabel={deleteLabel}
        onDelete={onDelete}
        onToggleRead={onToggleRead}
        onUnsubscribe={onUnsubscribe}
        unsubscribing={unsubscribing}
        onCopyCode={code ? () => copy(code, "Code") : undefined}
        track={track}
      />
    </div>
  );
}

function rowBackground(highlighted: boolean, unread: boolean): string {
  if (highlighted) return "bg-selected";
  return unread ? "bg-surface" : "bg-read-row";
}

/** The row's tick box and star, which act on the row without opening it. */
function RowMarks({
  m,
  selected,
  onSelect,
  flagged,
  onStar,
  top,
}: {
  m: MessageSummary;
  selected: boolean;
  onSelect: (on: boolean) => void;
  flagged: boolean;
  onStar: () => void;
  /** At the top of a row tall with attachments, rather than in the middle. */
  top: boolean;
}) {
  return (
    <div className={cx("flex shrink-0 flex-col items-center gap-1 sm:flex-row sm:gap-2", top && "self-start")} onClick={(e) => e.stopPropagation()}>
      <CheckboxControl aria-label={`Select ${m.subject || "message"}`} checked={selected} onCheckedChange={onSelect} />
      <Toggle
        aria-label="Star"
        pressed={flagged}
        onPressedChange={onStar}
        className="rounded-full p-1 transition-[background-color,scale] duration-150 ease-smooth hover:bg-hover active:scale-75"
      >
        <Star filled={flagged} className={cx("size-[18px] transition-colors duration-150", flagged ? "text-amber-400" : "text-faint")} />
      </Toggle>
    </div>
  );
}

/** Who the row is from, and how many messages its conversation has. */
function RowFrom({ m, outgoing, ownAddresses, unread }: { m: MessageSummary; outgoing: boolean; ownAddresses: Set<string>; unread: boolean }) {
  const count = m.conversation?.count ?? 1;
  return (
    <span className={cx("truncate", unread ? "font-semibold text-fg" : "text-read-fg")}>
      <RowCorrespondents m={m} outgoing={outgoing} ownAddresses={ownAddresses} />
      {count > 1 && <span className="ml-1.5 text-xs font-normal text-muted tabular-nums">{count}</span>}
    </span>
  );
}

// On devices that hover, the row's actions take the date's place while the
// pointer is over the row or keyboard focus is in it.
const REVEAL_ACTIONS = "sm:group-hover:flex sm:group-has-[:focus-visible]:flex";

const HIDE_FOR_ACTIONS = "sm:group-hover:invisible sm:group-has-[:focus-visible]:invisible";

/** Who the row is from, or for mail sent from here, who it went to. */
function RowCorrespondents({ m, outgoing, ownAddresses }: { m: MessageSummary; outgoing: boolean; ownAddresses: Set<string> }) {
  if (outgoing) {
    return m.to.length ? <>To: <Marked text={m.to.map((a) => displayName(a)).join(", ")} part="recipients" /></> : "To: (no recipients)";
  }
  if (m.conversation && m.conversation.senders.length > 1) {
    return <SenderNames senders={m.conversation.senders} ownAddresses={ownAddresses} />;
  }
  return <Marked text={displayName(m.from)} part="sender" />;
}

/** The subject and the start of the text, after any Draft mark, folder and category. */
function RowSubject({
  m,
  outgoing,
  folder,
  chip,
  code,
  unread,
}: {
  m: MessageSummary;
  outgoing: boolean;
  /** The row's folder, where the list mixes folders. */
  folder: Folder | undefined;
  chip: Category | undefined;
  /** A new sign-in code found in the message, which the row's actions copy. */
  code: string | null;
  unread: boolean;
}) {
  return (
    <span className="col-span-2 row-start-2 flex min-w-0 items-baseline gap-1.5 @2xl:col-span-1 @2xl:col-start-2 @2xl:row-start-1">
      {hasFlag(m.flags, "\\Draft") && !outgoing && <span className="text-xs text-danger">Draft</span>}
      {folder && <span className="truncate rounded bg-hover px-1.5 text-xs">{folderLabel(folder)}</span>}
      {chip && <span className="shrink-0 rounded bg-hover px-1.5 text-xs text-fg">{CATEGORY_META[chip].label}</span>}
      {code && <span className="shrink-0 rounded border border-line-strong px-1.5 font-mono text-xs tracking-wider text-fg" aria-label={`Code ${code}`}>{code}</span>}
      <span className={cx("truncate", unread ? "font-semibold text-fg" : "text-read-fg")}>{m.subject ? <Marked text={m.subject} part="subject" /> : "(no subject)"}</span>
      {m.snippet && <span className="hidden min-w-0 flex-1 truncate text-muted sm:block">– <Marked text={m.snippet} part="body" /></span>}
    </span>
  );
}

function RowDate({ m, unread, paperclip }: { m: MessageSummary; unread: boolean; paperclip: boolean }) {
  return (
    <span className={cx("col-start-2 row-start-1 flex items-center gap-2 @2xl:col-start-3", HIDE_FOR_ACTIONS)}>
      {paperclip && <Paperclip className="size-3.5 text-muted" aria-label="Has attachments" />}
      <time className={cx("text-xs", unread ? "font-semibold" : "text-muted")} dateTime={new Date(m.received_at).toISOString()}>
        {listDate(m.date ?? m.received_at)}
      </time>
    </span>
  );
}

function RowAttachments({ files }: { files: AttachmentPreview[] }) {
  return (
    <span className="col-span-2 row-start-3 flex min-w-0 items-center gap-2 overflow-hidden pt-1.5 pb-0.5 @2xl:col-span-1 @2xl:col-start-2 @2xl:row-start-2" aria-label={`Attachments: ${files.map((f) => f.filename).join(", ")}`}>
      {/* Two chips fit a phone's width, three a wider screen's. */}
      {files.slice(0, 3).map((f, i) => <AttachmentChip key={i} file={f} hideOnPhone={i === 2} />)}
      {files.length > 2 && <span className={cx("shrink-0 text-xs text-muted", files.length === 3 && "sm:hidden")}>
        <span className="sm:hidden">+{files.length - 2}</span>
        <span className="hidden sm:inline">+{files.length - 3}</span>
      </span>}
    </span>
  );
}

/** A text action among a row's hover actions, as Gmail shows Unsubscribe. */
const ROW_PILL = "mr-1.5 inline-flex h-7 shrink-0 items-center rounded-md border border-line-strong px-2.5 text-[13px] font-medium hover:bg-hover";

/** The row's own actions, shown in place of its date while it is hovered or focused. */
function RowActions({
  compact,
  unread,
  onArchive,
  deleteLabel,
  onDelete,
  onToggleRead,
  onUnsubscribe,
  unsubscribing,
  onCopyCode,
  track,
}: {
  compact: boolean;
  unread: boolean;
  onArchive?: () => void;
  deleteLabel: string;
  onDelete: () => void;
  onToggleRead: () => void;
  onUnsubscribe?: () => void;
  unsubscribing?: boolean;
  /** A new sign-in code in the message: Copy code among the actions. */
  onCopyCode?: () => void;
  /** A tracking number whose carrier flaremail knows: Track package among the actions. */
  track?: { url: string; carrier: string } | null;
}) {
  return (
    <div
      className={cx(
        // Shown again from display: none on each hover, so the fade replays.
        "absolute top-0 right-2 hidden animate-[fade-in_120ms_var(--ease-smooth)_backwards] items-center gap-0.5 bg-inherit pl-2",
        compact ? "h-8" : "h-10",
        REVEAL_ACTIONS,
      )}
      onClick={(e) => e.stopPropagation()}
    >
      {onCopyCode && (
        <PlainButton onClick={onCopyCode} className={cx(ROW_PILL, "gap-1.5")}>
          <Copy className="size-4" />
          Copy code
        </PlainButton>
      )}
      {track && (
        <a href={track.url} target="_blank" rel="noopener noreferrer" className={cx(ROW_PILL, "gap-1.5")} aria-label={`Track package with ${track.carrier}`}>
          <Package className="size-4" />
          Track package
        </a>
      )}
      {onUnsubscribe && (
        <PlainButton
          onClick={onUnsubscribe}
          disabled={unsubscribing}
          className={cx(ROW_PILL, "disabled:opacity-60")}
        >
          {unsubscribing ? "Unsubscribing…" : "Unsubscribe"}
        </PlainButton>
      )}
      {onArchive && (
        <IconButton label="Archive" round onClick={onArchive}>
          <Archive className="size-5" />
        </IconButton>
      )}
      <IconButton label={deleteLabel} round onClick={onDelete}>
        <Trash2 className="size-5" />
      </IconButton>
      <IconButton label={unread ? "Mark as read" : "Mark as unread"} round onClick={onToggleRead}>
        {unread ? <MailOpen className="size-5" /> : <Mail className="size-5" />}
      </IconButton>
    </div>
  );
}

/**
 * A conversation's senders as Gmail names them: first names, "me" for the
 * mailbox, the unread ones bold, and a long list shortened to its first and
 * last two.
 */
function SenderNames({ senders, ownAddresses }: { senders: ConversationSummary["senders"]; ownAddresses: Set<string> }) {
  const named = senders.map((s) => ({
    name: ownAddresses.has(s.address.toLowerCase()) ? "me" : displayName(s).split(/\s+/)[0]!,
    unread: s.unread,
  }));
  const shown = named.length > 3 ? [named[0]!, null, ...named.slice(-2)] : named;
  return (
    <>
      {shown.map((s, i) => (
        <span key={i}>
          {i > 0 && (s && shown[i - 1] ? ", " : " ")}
          {s ? <span className={s.unread ? "font-semibold" : "font-normal"}>{s.name}</span> : ".."}
        </span>
      ))}
    </>
  );
}

function AttachmentChip({ file, hideOnPhone }: { file: AttachmentPreview; hideOnPhone?: boolean }) {
  return (
    <span className={cx("h-8 max-w-48 min-w-0 shrink items-center gap-2 rounded-full border border-line-strong px-3 text-[13px] text-fg", hideOnPhone ? "hidden sm:inline-flex" : "inline-flex")}>
      <FileIcon type={file.content_type} filename={file.filename} />
      <span className="truncate">{file.filename}</span>
    </span>
  );
}
