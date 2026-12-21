import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComposeSearch } from "../lib/composeWindow";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { FileText, Paperclip, Maximize2, Minimize2, Minus, Type, Link2, ImagePlus, Smile, PenLine, Sparkles, Trash2, X } from "./icons";
import type { AppendResult, AssistAction, AssistResult, Mailbox, MessageDetail, SaveDraftRequest, SendRequest, SendResult } from "@flaremail/api";
import { MAX_RECIPIENTS } from "@flaremail/api";
import { api, ApiError, errorMessage, outcomeUnknown } from "../lib/api";
import { aiSettingsQuery, keys, mbPath, meQuery, messageQuery } from "../lib/queries";
import {
  draftState,
  emptyState,
  fetchAttachments,
  fileToAttachment,
  forwardState,
  replyState,
  type ComposeAttachment,
  type ComposeState,
} from "../lib/compose";
import { formatBytes, parseAddressInput } from "../lib/format";
import { composeBodies, htmlToPlain, textToHtml } from "../lib/richtext";
import { Collapsible } from "@base-ui/react/collapsible";
import { Dialog } from "@base-ui/react/dialog";
import { Popover } from "@base-ui/react/popover";
import { Toggle } from "@base-ui/react/toggle";
import { Button, cx, ErrorBox, IconButton, Loading, Menu, MenuItem, MenuTrigger, PlainButton, PlainInput, PopupTheme, Select, Spinner, Tip, useConfirm, useToast } from "./ui";
import { RichTextEditor, type RichTextEditorHandle } from "./RichTextEditor";
import { HtmlBody } from "./MessageBody";
import { RecipientRow } from "./RecipientRow";

/** Attachments are base64 in the JSON body; keep the whole message under the 25 MiB limit. */
const MAX_ATTACHMENT_BYTES = 18 * 1024 * 1024;

export function ComposeWindow({ mailboxId, search, leave }: { mailboxId: string; search: ComposeSearch; leave: () => void }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const mailbox = me.mailboxes.find((m) => m.id === mailboxId)!;
  const sourceId = search.reply ?? search.forward ?? search.draft;
  const formKey = formKeyOf(search, sourceId);
  // The form starts once per source and mode. Saving a reopened draft replaces it and
  // deletes the old one, so later reads of the source fail or are stale and must not
  // reset the form; the source is not read again once the form has started.
  const [built, setBuilt] = useState<{ key: string; state: ComposeState } | null>(null);
  const [failed, setFailed] = useState<{ key: string; error: unknown } | null>(null);
  const initial = built?.key === formKey ? built.state : null;
  const loadFailed = failed?.key === formKey;
  const source = useQuery({ ...messageQuery(mailboxId, sourceId ?? ""), enabled: sourceId !== undefined && initial === null && !loadFailed });

  useEffect(() => {
    if (initial || loadFailed) return;
    if (sourceId !== undefined && !source.data) {
      if (source.error) setFailed({ key: formKey, error: source.error });
      return;
    }
    let cancelled = false;
    startState(mailboxId, mailbox, search, sourceId === undefined ? undefined : source.data!).then(
      (state) => !cancelled && setBuilt({ key: formKey, state }),
      (error: unknown) => !cancelled && setFailed({ key: formKey, error }),
    );
    return () => {
      cancelled = true;
    };
    // formKey stands for the source and mode; the form must not restart when the
    // mailbox or other search params change after it was built.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [formKey, initial, loadFailed, source.data, source.error]);

  if (loadFailed) {
    return (
      <div className="compose-window theme-light gap-3 p-6">
        <ErrorBox error={failed.error} title="The original message could not be loaded." />
        <Button className="self-start" onClick={leave}>
          Close
        </Button>
      </div>
    );
  }
  if (!initial) return <div className="compose-window"><Loading /></div>;
  return (
    <ComposeForm
      key={formKey}
      mailbox={mailbox}
      initial={initial}
      leave={leave}
      draftId={search.draft}
      startsWithText={search.reply !== undefined && Boolean(search.text)}
      title={composeTitle(search)}
    />
  );
}

/** Stands for the form's source and mode. A suggested reply starts the form again with its text. */
function formKeyOf(search: ComposeSearch, sourceId: string | undefined) {
  const mode = search.reply ? "r" : search.forward ? "f" : search.draft ? "d" : "n";
  return `${sourceId ?? "new"}:${mode}${search.reply && search.text ? `:${search.text}` : ""}`;
}

/** The form's first state: a new message, or one built from the message replied to, forwarded or reopened as a draft. */
async function startState(mailboxId: string, mailbox: Mailbox, search: ComposeSearch, m: MessageDetail | undefined): Promise<ComposeState> {
  if (m === undefined) {
    const s = emptyState(mailbox);
    if (search.to) s.to = search.to;
    return s;
  }
  const base = `${mbPath(mailboxId)}/messages/${m.id}`;
  if (search.reply !== undefined) return replyState(m, mailbox, Boolean(search.all), search.text);
  if (search.forward !== undefined) return forwardState(m, mailbox, await fetchAttachments(base, m.attachments));
  return draftState(m, mailbox, await fetchAttachments(base, m.attachments));
}

/** The window's title, for what the form was opened to write. */
function composeTitle(search: ComposeSearch) {
  if (search.reply !== undefined) return "Reply";
  if (search.forward !== undefined) return "Forward";
  if (search.draft !== undefined) return "Draft";
  return "New message";
}

/** The parts of a draft or send request that come from the form. */
function requestBody(s: ComposeState, displayName: string) {
  // HTML like other webmail, with a plain-text version for mail apps that want one.
  const { html, text } = composeBodies(s.html, s.quote);
  return {
    from: { name: displayName, address: s.from },
    to: parseAddressInput(s.to).addresses,
    cc: parseAddressInput(s.cc).addresses,
    bcc: parseAddressInput(s.bcc).addresses,
    subject: s.subject,
    text,
    html,
    in_reply_to: s.inReplyTo,
    references: s.references,
    attachments: s.attachments.map((a) => {
      // An inline image whose quote was removed goes as an ordinary attachment.
      const inline = a.disposition === "inline" && Boolean(a.content_id) && html.toLowerCase().includes(`cid:${a.content_id!.toLowerCase()}`);
      return {
        filename: a.filename,
        content_type: a.content_type,
        content: a.content,
        disposition: inline ? ("inline" as const) : ("attachment" as const),
        content_id: inline ? a.content_id : undefined,
      };
    }),
  };
}

function ComposeForm({
  mailbox,
  initial,
  leave,
  draftId: initialDraftId,
  startsWithText = false,
  title,
}: {
  mailbox: Mailbox;
  initial: ComposeState;
  leave: () => void;
  draftId?: string;
  /** A reply that starts with text, such as a suggested reply: the caret goes after it. */
  startsWithText?: boolean;
  title: string;
}) {
  const [state, setState] = useState(initial);
  const [showCc, setShowCc] = useState(Boolean(initial.cc));
  const [showBcc, setShowBcc] = useState(Boolean(initial.bcc));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draftStatus, setDraftStatus] = useState<DraftStatus>(initialDraftId ? "saved" : "idle");
  const draftId = useRef<string | undefined>(initialDraftId);
  const dirty = useRef(false);
  const saving = useRef<Promise<void> | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const idempotencyKey = useRef(crypto.randomUUID());
  /** Set once a send may have gone out with no answer to say so; its key is kept from then on. */
  const mayHaveSent = useRef(false);
  /** The form as it is now, ahead of the render that shows it, for a save or send that starts before that render. */
  const stateRef = useRef(state);
  /** Set once the message is sent or discarded, so leaving does not save it as a draft again. */
  const sentRef = useRef(false);
  /** Set while the message is sent: the send carries the form and deletes its draft, so no draft is saved meanwhile. */
  const sendingRef = useRef(false);
  /** Set once the window has closed, after its last save: a file read that finishes later saves nothing. */
  const closedRef = useRef(false);
  /** Files being read to attach; a send waits for them, so they go with it. */
  const reading = useRef(new Set<Promise<unknown>>());
  /** Where focus was when sending made the form read-only, to put it back should the send fail. */
  const focusAfterSend = useRef<HTMLElement | null>(null);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  // Docked and minimized, the window sits over the page without blocking it; expanded, it is modal.
  const [mode, setMode] = useState<WindowMode>("dock");
  const emojiPopup = useRef<HTMLDivElement>(null);
  const [formatting, setFormatting] = useState(true);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const [emoji, setEmoji] = useState(false);
  const photoRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<RichTextEditorHandle>(null);
  const toRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  // The window's contents mount in a portal a render after this component does.
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);
  // A forward's quote is the message itself, so it starts open; a reply's starts folded away.
  const [showQuote, setShowQuote] = useState(Boolean(initial.forwarded));
  const base = mbPath(mailbox.id);

  useEffect(() => {
    if (!popup) return;
    if (initial.replyToMessageId !== undefined && !initial.forwarded && initial.to) {
      if (startsWithText) editorRef.current?.focusEndOfFirstLine();
      else editorRef.current?.focusStart();
    } else toRef.current?.focus();
  }, [initial, popup, startsWithText]);

  // Help me write, when an admin turned writing help on for the mailbox.
  const ai = useQuery(aiSettingsQuery(mailbox.id));
  const [assisting, setAssisting] = useState<AssistAction | null>(null);
  const assist = async (action: AssistAction) => {
    const text = htmlToPlain(stateRef.current.html).trim();
    if (!text) {
      setError(action === "draft" ? "Write a few notes first, then choose Write a draft from my notes." : "Write something first.");
      return;
    }
    setAssisting(action);
    setError(null);
    try {
      const res = await api<AssistResult>(`${base}/assist`, {
        method: "POST",
        query: { tz: Intl.DateTimeFormat().resolvedOptions().timeZone },
        // The model reads the message being answered, not one being forwarded.
        body: { action, text, reply_to: initial.forwarded ? undefined : initial.replyToMessageId },
      });
      editorRef.current?.replaceAll(textToHtml(res.text));
      toast.info(`${ASSIST_DONE[action]} Undo with ${UNDO_KEY} if you prefer what you had.`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setAssisting(null);
    }
  };

  /** Content IDs the quoted original shows as images; those attachments travel inline. */
  const shownCids = useMemo(() => {
    const ids = new Set<string>();
    for (const m of (state.html + (state.quote ?? "")).matchAll(/cid:([^"'\s)>]+)/gi)) {
      let id = m[1]!;
      try {
        id = decodeURIComponent(id);
      } catch {
        // Not percent-encoded after all.
      }
      ids.add(id.toLowerCase());
    }
    return ids;
  }, [state.html, state.quote]);
  const isShownInline = (a: ComposeAttachment) => a.disposition === "inline" && Boolean(a.content_id) && shownCids.has(a.content_id!.toLowerCase());
  const quoteImage = useCallback(
    (cid: string) => {
      const a = stateRef.current.attachments.find((x) => x.content_id?.toLowerCase() === cid.toLowerCase());
      return a ? `data:${a.content_type};base64,${a.content}` : null;
    },
    [],
  );

  const set = <K extends keyof ComposeState>(key: K, value: ComposeState[K]) => {
    stateRef.current = { ...stateRef.current, [key]: value };
    setState(stateRef.current);
    dirty.current = true;
    setError(null);
    scheduleSave();
  };

  /** Saves the draft a moment after the last change, unless the window is closed or the message sent or discarded. */
  const scheduleSave = () => {
    clearTimeout(saveTimer.current);
    if (!closedRef.current && !sentRef.current) saveTimer.current = setTimeout(() => void saveDraft(), 2500);
  };

  const saveDraft = useCallback(async (): Promise<void> => {
    // The window's last save starts as it closes; nothing is saved after.
    if (closedRef.current) return;
    if (saving.current) await saving.current;
    // A draft saved while sending would outlive the send, which deletes only the draft it
    // carried; changes made meanwhile are saved should the send fail (see `send`).
    if (!dirty.current || sendingRef.current || sentRef.current) return;
    dirty.current = false;
    setDraftStatus("saving");
    const req: SaveDraftRequest = { ...requestBody(stateRef.current, mailbox.display_name), replace_id: draftId.current };
    saving.current = api<AppendResult>(`${base}/drafts`, { method: "POST", body: req })
      .then((res) => {
        draftId.current = res.id;
        setDraftStatus("saved");
        void qc.invalidateQueries({ queryKey: keys.folders(mailbox.id) });
      })
      .catch(() => {
        dirty.current = true;
        setDraftStatus("error");
      })
      .finally(() => {
        saving.current = null;
      });
    await saving.current;
  }, [base, mailbox.id, mailbox.display_name, qc]);

  // Save on leaving the page with unsaved changes.
  useEffect(() => {
    closedRef.current = false;
    const onUnload = (e: BeforeUnloadEvent) => {
      if (dirty.current || saving.current || sendingRef.current) e.preventDefault();
    };
    window.addEventListener("beforeunload", onUnload);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      clearTimeout(saveTimer.current);
      if (dirty.current && !sentRef.current && !sendingRef.current) void saveDraft();
      closedRef.current = true;
    };
  }, [saveDraft]);

  // Sending makes the form read-only, which takes focus from it; a failed send puts it back.
  useEffect(() => {
    if (sending) return;
    const el = focusAfterSend.current;
    focusAfterSend.current = null;
    if (el?.isConnected && (document.activeElement === null || document.activeElement === document.body)) el.focus();
  }, [sending]);

  const send = async () => {
    if (sendingRef.current || sentRef.current) return;
    const to = parseAddressInput(state.to);
    const cc = parseAddressInput(state.cc);
    const bcc = parseAddressInput(state.bcc);
    const invalid = [...to.invalid, ...cc.invalid, ...bcc.invalid];
    const count = to.addresses.length + cc.addresses.length + bcc.addresses.length;
    if (invalid.length) return setError(`Not a valid address: ${invalid.join(", ")}`);
    if (count === 0) return setError("Add at least one recipient.");
    if (count > MAX_RECIPIENTS) return setError(`A message can have at most ${MAX_RECIPIENTS} recipients.`);
    if (!state.subject.trim() && !(await confirm({ title: "Send without a subject?", confirmLabel: "Send" }))) return;
    if (sendingRef.current || sentRef.current) return;
    focusAfterSend.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sendingRef.current = true;
    setSending(true);
    setError(null);
    clearTimeout(saveTimer.current);
    await Promise.allSettled(reading.current);
    if (saving.current) await saving.current;
    // The form as it is now, with files that were still being read; it is read-only until the send ends.
    const s = stateRef.current;
    const req: SendRequest = {
      ...requestBody(s, mailbox.display_name),
      draft_id: draftId.current,
      reply_to_message_id: s.replyToMessageId,
      forwarded: s.forwarded,
    };
    try {
      const res = await api<SendResult>(`${base}/send`, {
        method: "POST",
        body: req,
        headers: { "Idempotency-Key": idempotencyKey.current },
      });
      sentRef.current = true;
      dirty.current = false;
      // The draft is gone now; refetching it would only fail.
      const sentDraft = draftId.current;
      void qc.invalidateQueries({
        queryKey: keys.mailbox(mailbox.id),
        predicate: (q) => sentDraft === undefined || q.queryKey.join("/") !== keys.message(mailbox.id, sentDraft).join("/"),
      });
      // The people it went to are suggested next time.
      void qc.invalidateQueries({ queryKey: keys.contacts(mailbox.id) });
      toast.info(res.dropped.length ? `Sent, but not to ${res.dropped.join(", ")} (suppressed).` : "Message sent.");
      leave();
    } catch (err) {
      // A refused send can be retried after changes; a new key keeps it from replaying the refusal.
      // One that may have gone out all the same (the connection dropped, the server failed, or it
      // is still at work) keeps its key, so trying again answers with what became of it rather
      // than send it twice. So does any refused after it: the server checks a request before its
      // key, so a refusal then says nothing of whether the earlier one went out.
      if (outcomeUnknown(err)) mayHaveSent.current = true;
      else if (!mayHaveSent.current) idempotencyKey.current = crypto.randomUUID();
      sendingRef.current = false;
      setError(err instanceof ApiError && err.status === 409 ? "This message is still being sent. Wait a moment before trying again." : errorMessage(err));
      setSending(false);
      // Changes not yet saved, made before Send or by a file read that finished during it, are saved as before.
      if (dirty.current) scheduleSave();
    }
  };

  const discard = async () => {
    clearTimeout(saveTimer.current);
    sentRef.current = true;
    dirty.current = false;
    if (saving.current) await saving.current;
    if (draftId.current !== undefined) {
      await api(`${base}/messages/${encodeURIComponent(draftId.current)}`, { method: "DELETE" }).catch(() => undefined);
      void qc.invalidateQueries({ queryKey: keys.mailbox(mailbox.id) });
    }
    leave();
  };

  const addFiles = async (files: FileList | File[], inline = false) => {
    // Files dropped while sending would not go with the message.
    if (sendingRef.current || sentRef.current) return;
    const list = [...files];
    const total = stateRef.current.attachments.reduce((n, a) => n + a.size, 0) + list.reduce((n, f) => n + f.size, 0);
    if (total > MAX_ATTACHMENT_BYTES) {
      setError(`Attachments can total at most ${formatBytes(MAX_ATTACHMENT_BYTES)}.`);
      return;
    }
    const read = Promise.all(list.map(fileToAttachment));
    reading.current.add(read);
    let added: ComposeAttachment[];
    try {
      added = await read;
    } finally {
      reading.current.delete(read);
    }
    // Closed, or sent or discarded, while the files were read.
    if (closedRef.current || sentRef.current) return;
    if (inline) {
      for (const a of added) {
        if (!/^image\/(png|jpeg|gif|webp)$/i.test(a.content_type)) continue;
        a.content_id = crypto.randomUUID() + "@flaremail";
        a.disposition = "inline";
        editorRef.current?.insertImage(a.content_id, `data:${a.content_type};base64,${a.content}`, a.filename);
      }
    }
    set("attachments", [...stateRef.current.attachments, ...added]);
  };

  const removeAttachment = (a: ComposeAttachment) =>
    set(
      "attachments",
      stateRef.current.attachments.filter((x) => x.key !== a.key),
    );

  const row = "flex items-center gap-2 border-b border-line px-4";
  const label = "shrink-0 text-[13px] text-muted";
  const input = "h-10 min-w-0 flex-1 bg-transparent text-sm focus:outline-none";

  return (
    <Dialog.Root
      open
      modal={mode === "expanded"}
      // Only the window's own buttons close it, so the draft is saved first.
      disablePointerDismissal
      onOpenChange={(open, details) => {
        // Escape docks an expanded window, as minimizing does.
        if (!open && details.reason === "escape-key" && mode === "expanded") setMode("dock");
      }}
    >
    <Dialog.Portal>
    {mode === "expanded" && <Dialog.Backdrop className="fixed inset-0 z-40 animate-fade-in bg-black/50" />}
    <Dialog.Popup
      ref={setPopup}
      // The form puts focus in To or the message itself.
      initialFocus={false}
      finalFocus={false}
      data-mode={mode}
      // Docked, the window leaves shortcuts to the page while focus is outside it (lib/hotkeys.ts).
      aria-modal={mode === "expanded"}
      className={cx("compose-window", dragging && "ring-2 ring-accent ring-inset")}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          if (!sending) setDragging(true);
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        setDragging(false);
        // Text dragged within the editor drops as usual.
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        if (e.dataTransfer.files.length) void addFiles(e.dataTransfer.files);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          if (!sending) void send();
        }
      }}
    >
      <PopupTheme.Provider value="theme-light">
      <ComposeHeader
        title={title}
        subject={state.subject}
        draftStatus={draftStatus}
        mode={mode}
        setMode={setMode}
        sending={sending}
        onClose={() => void saveDraft().then(() => { if (!dirty.current) leave(); else setMode("dock"); })}
      />
      {/* Read-only while sending: what is sent is what the form held when Send was pressed. */}
      <div className="scroll-pane flex min-h-0 flex-1 flex-col" inert={sending}>
        {mailbox.addresses.length > 1 && <div className={row}>
          <span className={label}>From</span>
          <Select
            bare
            aria-label="From"
            className="flex-1"
            value={state.from}
            onValueChange={(v) => set("from", v)}
            items={mailbox.addresses.map((a) => ({ value: a, label: `${mailbox.display_name} <${a}>` }))}
          />
        </div>}
        <RecipientRow mailboxId={mailbox.id} label="To" value={state.to} onChange={(v) => set("to", v)} inputRef={toRef}>
          {!showCc && <PlainButton aria-label="Add Cc recipients" className="text-sm text-muted hover:text-fg" onClick={() => setShowCc(true)}>Cc</PlainButton>}
          {!showBcc && <PlainButton aria-label="Add Bcc recipients" className="text-sm text-muted hover:text-fg" onClick={() => setShowBcc(true)}>Bcc</PlainButton>}
        </RecipientRow>
        {showCc && <RecipientRow mailboxId={mailbox.id} label="Cc" value={state.cc} onChange={(v) => set("cc", v)} />}
        {showBcc && <RecipientRow mailboxId={mailbox.id} label="Bcc" value={state.bcc} onChange={(v) => set("bcc", v)} />}
        <div className={row}>
          
          <PlainInput className={input} placeholder="Subject" value={state.subject} onChange={(e) => set("subject", e.target.value)} aria-label="Subject" maxLength={998} />
        </div>
        <RichTextEditor imagePreview={quoteImage} toolbar={formatting ? toolbar : null} ref={editorRef} initialHtml={initial.html} onChange={(html) => set("html", html)} onFiles={(files) => void addFiles(files)} />
        {state.quote && (
          <QuotedText
            quote={state.quote}
            forwarded={Boolean(initial.forwarded)}
            open={showQuote}
            setOpen={setShowQuote}
            image={quoteImage}
            onRemove={() => set("quote", null)}
          />
        )}
        {state.attachments.some((a) => !isShownInline(a)) && (
          <AttachmentList attachments={state.attachments.filter((a) => !isShownInline(a))} onRemove={removeAttachment} />
        )}
      </div>
      {error && (
        <div role="alert" className="mx-4 mb-2 rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">
          {error}
        </div>
      )}
      <div ref={setToolbar} className="mx-3 shrink-0 overflow-x-auto" inert={sending} />
      <div className="relative flex flex-wrap items-center gap-1 px-3 py-3">
        <Tip label="Send (Ctrl+Enter)" side="top">
          <Button className="rounded-full px-5" variant="primary" busy={sending} onClick={() => void send()}>
            Send
          </Button>
        </Tip>
        <div className="contents" inert={sending}>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) void addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <IconButton label="Formatting options" render={<Toggle pressed={formatting} onPressedChange={setFormatting} />}><Type className="size-4" /></IconButton>
          <IconButton label="Attach files" onClick={() => fileRef.current?.click()}>
            <Paperclip className="size-4" />
          </IconButton>
          <IconButton label="Insert link" onMouseDown={(e) => e.preventDefault()} onClick={() => editorRef.current?.link()}><Link2 className="size-4" /></IconButton>
          <Popover.Root open={emoji} onOpenChange={setEmoji}>
            {/* The mouse leaves focus, and the selection, in the editor. */}
            <IconButton label="Insert emoji" render={<Popover.Trigger />} onMouseDown={(e) => e.preventDefault()}><Smile className="size-4" /></IconButton>
            <Popover.Portal>
              <Popover.Positioner side="top" align="start" sideOffset={6} className="z-50">
                <Popover.Popup
                  ref={emojiPopup}
                  aria-label="Choose emoji"
                  // From the keyboard, focus goes to the first emoji; from the mouse, it stays in the editor.
                  initialFocus={(type) => type === "keyboard"}
                  // Back to the button only if focus is still in the picker; after a pick it is in the editor.
                  finalFocus={() => emojiPopup.current?.contains(document.activeElement) ?? false}
                  className="theme-light flex rounded-xl border border-line bg-surface p-1 shadow-md outline-none transition-opacity duration-100 data-starting-style:opacity-0 data-ending-style:opacity-0"
                >
                  {EMOJI.map((item) => (
                    <PlainButton
                      key={item}
                      className="rounded p-2 hover:bg-hover"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        editorRef.current?.insertText(item);
                        setEmoji(false);
                      }}
                    >
                      {item}
                    </PlainButton>
                  ))}
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
          <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden ref={photoRef} onChange={(e) => { if (e.target.files) void addFiles(e.target.files, true); e.target.value = ""; }} />
          <IconButton label="Insert photos" onClick={() => photoRef.current?.click()}><ImagePlus className="size-4" /></IconButton>
          <IconButton label="Insert signature" onMouseDown={(e) => e.preventDefault()} onClick={() => editorRef.current?.insertText(`\n—\n${mailbox.display_name}\n${state.from}`)}><PenLine className="size-4" /></IconButton>
          {ai.data?.writing_help && <HelpMeWrite assisting={assisting} onAssist={(action) => void assist(action)} />}
          <div className="flex-1" />
          <IconButton
            label="Discard"
            onClick={async () => {
              if (!htmlToPlain(state.html).trim() && !state.to && !state.subject) return void discard();
              const ok = await confirm({ title: "Discard this message?", description: "Its draft is deleted too.", confirmLabel: "Discard", danger: true });
              if (ok) void discard();
            }}
          >
            <Trash2 className="size-4" />
          </IconButton>
        </div>
      </div>
      {dragging && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-surface/80 text-sm font-medium text-accent">
          Drop files to attach them
        </div>
      )}
      </PopupTheme.Provider>
    </Dialog.Popup>
    </Dialog.Portal>
    </Dialog.Root>
  );
}

type DraftStatus = "idle" | "saving" | "saved" | "error";

const DRAFT_STATUS: Record<DraftStatus, string> = { idle: "", saving: "Saving draft…", saved: "Draft saved", error: "Draft not saved" };

type WindowMode = "dock" | "expanded" | "min";

/** The window's title bar: its title, whether the draft is saved, and minimize, expand and close. Minimized, the title restores it. */
function ComposeHeader({
  title,
  subject,
  draftStatus,
  mode,
  setMode,
  sending,
  onClose,
}: {
  title: string;
  subject: string;
  draftStatus: DraftStatus;
  mode: WindowMode;
  setMode: (mode: WindowMode) => void;
  sending: boolean;
  onClose: () => void;
}) {
  const expanded = mode === "expanded";
  return (
    <div data-compose-header className="flex h-10 shrink-0 items-center gap-0.5 bg-subtle px-3">
      <Dialog.Title render={<h1 />} className="min-w-0 flex-1 truncate pl-1 font-semibold">
        {mode === "min" ? <PlainButton className="w-full truncate text-left" onClick={() => setMode("dock")}>{subject || title}</PlainButton> : title}
      </Dialog.Title>
      <span className="text-xs text-muted" aria-live="polite">
        {DRAFT_STATUS[draftStatus]}
      </span>
      <IconButton label={mode === "min" ? "Restore" : "Minimize"} onClick={() => setMode(mode === "min" ? "dock" : "min")}><Minus className="size-4" /></IconButton>
      <IconButton label={expanded ? "Dock" : "Expand"} onClick={() => setMode(expanded ? "dock" : "expanded")}>{expanded ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}</IconButton>
      <IconButton label="Close" disabled={sending} onClick={onClose}>
        <X className="size-4" />
      </IconButton>
    </div>
  );
}

/** The quoted original under a reply or forward, folded away behind a button, with a way to remove it. */
function QuotedText({
  quote,
  forwarded,
  open,
  setOpen,
  image,
  onRemove,
}: {
  quote: string;
  forwarded: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  image: (cid: string) => string | null;
  onRemove: () => void;
}) {
  const toggleLabel = open ? "Hide quoted text" : "Show quoted text";
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="px-4 pb-3">
      <div className="flex items-center gap-2">
        <Tip label={toggleLabel}>
          <Collapsible.Trigger
            className="rounded bg-subtle px-2 py-0.5 text-xs font-medium text-muted hover:bg-hover"
            aria-label={toggleLabel}
          >
            •••
          </Collapsible.Trigger>
        </Tip>
        {open && (
          <PlainButton className="text-xs text-muted hover:text-fg" onClick={onRemove}>
            {forwarded ? "Remove forwarded message" : "Remove quoted text"}
          </PlainButton>
        )}
      </div>
      <Collapsible.Panel className="mt-2 rounded-md border border-line p-2">
        <HtmlBody html={quote} allowRemote={false} cidUrl={image} foldQuote={false} />
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

/** The attachments under the message, each with its size and a button to remove it. */
function AttachmentList({ attachments, onRemove }: { attachments: ComposeAttachment[]; onRemove: (a: ComposeAttachment) => void }) {
  return (
    <div className="flex flex-wrap gap-2 px-4 pb-3">
      {attachments.map((a) => (
        <span key={a.key} className="flex items-center gap-2 rounded-md border border-line py-1 pr-1 pl-2 text-[13px]">
          <FileText className="size-4 text-muted" />
          <span className="max-w-48 truncate">{a.filename}</span>
          <span className="text-xs text-muted">{formatBytes(a.size)}</span>
          <IconButton label={`Remove ${a.filename}`} className="size-6" onClick={() => onRemove(a)}>
            <X className="size-3.5" />
          </IconButton>
        </span>
      ))}
    </div>
  );
}

/** Help me write's menu, and its spinner while the writing model works. */
function HelpMeWrite({ assisting, onAssist }: { assisting: AssistAction | null; onAssist: (action: AssistAction) => void }) {
  return (
    <Menu
      side="top"
      trigger={
        <IconButton label={assisting ? "Writing…" : "Help me write"} disabled={assisting !== null} render={<MenuTrigger />}>
          {assisting ? <Spinner className="text-accent" /> : <Sparkles className="size-4" />}
        </IconButton>
      }
    >
      {ASSIST_MENU.map(([action, label]) => (
        <MenuItem key={action} onClick={() => onAssist(action)}>
          {label}
        </MenuItem>
      ))}
    </Menu>
  );
}

const EMOJI = ["🙂", "👍", "🎉", "❤️", "👋", "✅"];

/** Help me write's choices: what the writing model does with what is in the editor. */
const ASSIST_MENU: [AssistAction, string][] = [
  ["draft", "Write a draft from my notes"],
  ["shorter", "Make it shorter"],
  ["formal", "Make it more formal"],
  ["friendly", "Make it more friendly"],
  ["proofread", "Fix spelling and grammar"],
];

const ASSIST_DONE: Record<AssistAction, string> = {
  draft: "Draft written.",
  shorter: "Made shorter.",
  formal: "Made more formal.",
  friendly: "Made more friendly.",
  proofread: "Spelling and grammar fixed.",
};

const UNDO_KEY = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘Z" : "Ctrl+Z";
