// One open message: its sender, body and attachments.

import { useMemo, useState, useTransition } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ChevronUp, Ban, Download, Filter, MoreVertical, Reply, ShieldAlert, Star } from "../icons";
import type { Folder, MessageDetail } from "@flaremail/api";
import { mbPath, sendersQuery } from "../../lib/queries";
import { useMessageActions } from "../../lib/actions";
import { api } from "../../lib/api";
import { displayName, fullDate, hasFlag, listDate } from "../../lib/format";
import { showImagesByDefault, trustedImageSenders } from "../../lib/prefs";
import { FilterDialog } from "../filters/FilterDialog";
import { HtmlBody, TextBody, RemoteImagesBanner, cidResolver } from "../MessageBody";
import { KeyDetailsCard, showsDetails } from "../KeyDetails";
import { Marked } from "../../lib/highlight";
import { shownCids } from "../../lib/messageUrls";
import { Toggle } from "@base-ui/react/toggle";
import { Avatar, cx, IconButton, Menu, MenuItem, MenuLinkItem, MenuTrigger, Tip, useToast } from "../ui";
import { Attachments } from "./Attachments";
import { MessageDetails, UnsubscribeLink, useRecipients } from "./MessageDetails";
import { FailedChecksWarning } from "./SafetyNotice";
import { failedSenderChecks, senderRuleFor, spamFlagged } from "./safety";

export function MessageCard({
  mailboxId,
  message: m,
  folders,
  onCollapse,
}: {
  mailboxId: string;
  message: MessageDetail;
  folders: Folder[];
  expanded: boolean;
  onCollapse?: () => void;
}) {
  const base = `${mbPath(mailboxId)}/messages/${m.id}`;
  const sender = m.from?.address ?? "";
  const authFailed = failedSenderChecks(m);
  const role = folders.find((f) => f.id === m.folder_id)?.role;
  const inJunk = role === "junk";
  const suspect = spamFlagged(m);
  const images = useMessageImages(mailboxId, sender, inJunk, suspect, authFailed);
  const { spamHold, heldBack } = images;
  const cidUrl = useMemo(() => cidResolver(base, m.attachments), [base, m.attachments]);
  // Inline images the HTML already shows are not listed again as attachments. One it only links to is.
  const shown = useMemo(() => shownCids(m.html ?? ""), [m.html]);
  const listed = m.attachments.filter((a) => !(a.content_id && shown.has(a.content_id.toLowerCase())));

  return (
    <article className="min-w-0">
      <MessageHeader mailboxId={mailboxId} message={m} folders={folders} inJunk={inJunk} onCollapse={onCollapse} />
      <div className="min-w-0 pb-4 sm:ml-13">
        {authFailed && <FailedChecksWarning message={m} />}
        {m.details && showsDetails(role) && !suspect && <KeyDetailsCard mailboxId={mailboxId} message={m} details={m.details} />}
        {m.html ? (
          <HtmlBody
            html={m.html}
            cacheKey={`${mailboxId}/${m.id}`}
            allowRemote={images.imagesOn}
            remotePath={`${mbPath(mailboxId)}/remote`}
            noImages={spamHold !== null}
            cidUrl={cidUrl}
            attachmentsPath={`${base}/attachments/`}
            // Preparing the body counts the images it hides; with them shown, there are none.
            banner={(blocked) =>
              blocked > 0 && (
                <RemoteImagesBanner
                  reason={heldBack ?? "setting"}
                  onShow={spamHold ? undefined : images.showNow}
                  showing={images.showing}
                  onAlways={
                    heldBack || !sender
                      ? undefined
                      : () => {
                          trustedImageSenders.add(sender);
                          images.showNow();
                        }
                  }
                />
              )
            }
          />
        ) : m.text ? (
          <TextBody text={m.text} />
        ) : (
          <p className="text-sm text-muted italic">This message has no text.</p>
        )}
        {listed.length > 0 && <Attachments base={base} attachments={listed} previews={!spamHold} />}
      </div>
    </article>
  );
}

/**
 * Whether a message's images show, and showing them on request. `sender` is the sender's address,
 * or "" when there is none; `suspect` and `authFailed` are `spamFlagged` and `failedSenderChecks`.
 */
function useMessageImages(mailboxId: string, sender: string, inJunk: boolean, suspect: boolean, authFailed: boolean) {
  const senders = useQuery({ ...sendersQuery(mailboxId), enabled: suspect && !inJunk });
  const allowed = senderRuleFor(senders.data, sender)?.action === "allow";
  // Spam shows no images at all, not even on request, until Report not junk or Looks safe
  // allows its sender: neither remote ones, nor ones in the message, nor attachment previews.
  const spamHold = inJunk ? "junk" : suspect && !allowed ? "flagged" : null;
  // Mail that may not be from who it says never loads images by itself, but can on request.
  const heldBack = spamHold ?? (authFailed ? "unverified" : null);
  const [showImages, setShowImages] = useState(
    () => !heldBack && (showImagesByDefault() || (sender !== "" && trustedImageSenders.has(sender))),
  );
  // A flagged message whose sender was just marked safe shows its images at once.
  const imagesOn = !spamHold && (showImages || (suspect && allowed));
  // Showing images prepares the body again; the one without them stays until that is done.
  const [showing, startShowing] = useTransition();
  const showNow = () => startShowing(() => setShowImages(true));
  return { spamHold, heldBack, imagesOn, showing, showNow } as const;
}

/** The top of a message in the reader: who sent it, to whom and when, with Star, Reply and Collapse. */
function MessageHeader({
  mailboxId,
  message: m,
  folders,
  inJunk,
  onCollapse,
}: {
  mailboxId: string;
  message: MessageDetail;
  folders: Folder[];
  inJunk: boolean;
  onCollapse?: () => void;
}) {
  const navigate = useNavigate();
  const actions = useMessageActions(mailboxId, folders);
  const flagged = hasFlag(m.flags, "\\Flagged");
  const recipients = useRecipients(mailboxId, [...m.to, ...m.cc]);
  return (
    <header className="flex flex-wrap items-start gap-x-4 gap-y-1 pt-4 pb-2">
      {inJunk ? (
        <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-surface">
          <ShieldAlert className="size-5" />
        </span>
      ) : (
        <Avatar name={displayName(m.from)} picture={m.from_picture} />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-semibold"><Marked text={displayName(m.from)} part="sender" /></span>
          {m.from?.name && <span className="break-all text-[13px] text-muted">&lt;<Marked text={m.from.address} part="sender" />&gt;</span>}
          <UnsubscribeLink mailboxId={mailboxId} message={m} />
        </div>
        <div className="flex min-w-0 items-center gap-0.5 text-[13px] text-muted">
          <span className="truncate">to {recipients}</span>
          <MessageDetails mailboxId={mailboxId} message={m} />
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <Tip label={fullDate(m.date ?? m.received_at)}>
          <time className="text-xs text-muted">{listDate(m.date ?? m.received_at)}</time>
        </Tip>
        <IconButton round
          label="Star message"
          tooltip={flagged ? "Starred" : "Not starred"}
          render={<Toggle pressed={flagged} onPressedChange={(on) => actions.setFlagged([m.id], on)} />}
        >
          <Star filled={flagged} className={cx("size-4", flagged && "text-amber-400")} />
        </IconButton>
        <IconButton round label="Reply to sender" onClick={() => void navigate({ to: "/$mailboxId/compose", params: { mailboxId }, search: { reply: m.id } })}><Reply className="size-5" /></IconButton>
        {onCollapse && <IconButton round label="Collapse message" onClick={onCollapse}><ChevronUp className="size-5" /></IconButton>}
      </div>
    </header>
  );
}

export function MoreMenu({ mailboxId, message: m, folders }: { mailboxId: string; message: MessageDetail; folders: Folder[] }) {
  const toast = useToast();
  const [filtering, setFiltering] = useState(false);
  const senders = useQuery({ ...sendersQuery(mailboxId), enabled: false });
  const block = useMutation({
    mutationFn: (pattern: string) => api(`${mbPath(mailboxId)}/senders`, { method: "POST", body: { pattern, action: "block" } }),
    onSuccess: (_d, pattern) => {
      toast.info(`Mail from ${pattern} will go to Junk.`);
      void senders.refetch();
    },
    onError: (err) => toast.error(err),
  });
  const address = m.from?.address;
  const domain = address?.split("@")[1];
  return (
    <>
      <Menu
        align="end"
        trigger={
          <IconButton round label="More" render={<MenuTrigger />}>
            <MoreVertical className="size-5" />
          </IconButton>
        }
      >
        <MenuLinkItem href={`${mbPath(mailboxId)}/messages/${m.id}/raw`}>
          <Download className="size-4 text-muted" /> Download original (.eml)
        </MenuLinkItem>
        {address && (
          <MenuItem onClick={() => setFiltering(true)}>
            <Filter className="size-4 text-muted" /> Filter messages like this
          </MenuItem>
        )}
        {address && (
          <MenuItem onClick={() => block.mutate(address)}>
            <Ban className="size-4 text-muted" /> Send mail from {address} to Junk
          </MenuItem>
        )}
        {domain && (
          <MenuItem onClick={() => block.mutate(`@${domain}`)}>
            <Ban className="size-4 text-muted" /> Send mail from @{domain} to Junk
          </MenuItem>
        )}
        <MenuLinkItem render={<Link to="/$mailboxId/settings/filters" params={{ mailboxId }} />} className="text-muted">
          Manage filters and sender lists…
        </MenuLinkItem>
      </Menu>
      <FilterDialog mailboxId={mailboxId} folders={folders} like={{ from: address ?? "" }} open={filtering} onClose={() => setFiltering(false)} />
    </>
  );
}
