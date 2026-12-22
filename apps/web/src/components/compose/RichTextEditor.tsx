// The message editor: formatted text, as in other webmail.
//
// A contentEditable area driven by the browser's editing commands. It is not
// controlled by React: it reports its HTML through onChange and is filled once,
// so typing never moves the caret. Pastes are cleaned to the formatting the
// toolbar can make, and the HTML is cleaned again before it is sent.

import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { createPortal } from "react-dom";
import { Toggle } from "@base-ui/react/toggle";
import { Toolbar } from "@base-ui/react/toolbar";
import { Undo2, Redo2, IndentDecrease, IndentIncrease, Bold, Italic, List, ListOrdered, Quote, RemoveFormatting, Strikethrough, Underline, ChevronDown, CaseSensitive, ALargeSmall, Baseline, AlignLeft, type IconComponent } from "../icons";
import { escapeHtml, sanitizeEditorHtml, textToHtml } from "../../lib/richtext";
import { Button, Dialog, Field, Form, Input, Menu, MenuItem, MenuTrigger, PlainButton, Tip } from "../ui";

export interface RichTextEditorHandle {
  /** Focuses the editor, with the caret at the start. */
  focusStart(): void;
  /** Focuses the editor, with the caret at the end of its first line, such as after a suggested reply. */
  focusEndOfFirstLine(): void;
  link(): void;
  insertText(value: string): void;
  insertImage(cid: string, preview: string, name: string): void;
  /** Replaces everything in the editor with `html`, as one step that Undo takes back. */
  replaceAll(html: string): void;
}

type Command = "bold" | "italic" | "underline" | "strikeThrough" | "insertUnorderedList" | "insertOrderedList";
type Active = Partial<Record<Command | "quote" | "link", boolean>>;

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const mod = isMac ? "⌘" : "Ctrl+";

/** A web or email address as a link target, or null. */
function linkTarget(input: string): string | null {
  const v = input.trim();
  if (!v || /\s/.test(v)) return null;
  if (/^(https?:\/\/|mailto:)/i.test(v)) return v;
  if (/^[^@/]+@[^@/]+\.[^@/]+$/.test(v)) return `mailto:${v}`;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/.test(v)) return `https://${v}`;
  return null;
}

/** Styles applied from toolbar menus: a command, and each choice's value for it. */
const STYLE_MENUS: { label: string; icon: IconComponent; command: string; options: [name: string, value: string][] }[] = [
  { label: "Font", icon: CaseSensitive, command: "fontName", options: [["Sans Serif", "Arial"], ["Serif", "Georgia"], ["Monospace", "monospace"]] },
  { label: "Text size", icon: ALargeSmall, command: "fontSize", options: [["Small", "2"], ["Normal", "3"], ["Large", "5"], ["Huge", "7"]] },
  { label: "Text color", icon: Baseline, command: "foreColor", options: [["Black", "#202124"], ["Red", "#b3261e"], ["Blue", "#1254ae"], ["Green", "#19683d"]] },
  // Alignment has no value: each choice is its own command.
  { label: "Alignment", icon: AlignLeft, command: "", options: [["Left", "justifyLeft"], ["Center", "justifyCenter"], ["Right", "justifyRight"]] },
];

type Shortcut = "link" | "quote" | "removeFormat" | "insertOrderedList" | "insertUnorderedList";

/** Which of the editor's shortcuts a key press is, if any: Ctrl or ⌘ with K or \, or with Shift and 7, 8 or 9. */
function shortcutOf(e: KeyboardEvent<HTMLElement>): Shortcut | undefined {
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return undefined;
  const k = e.key.toLowerCase();
  if (!e.shiftKey) {
    if (k === "k") return "link";
    if (k === "\\") return "removeFormat";
    return undefined;
  }
  if (e.code === "Digit7" || k === "&") return "insertOrderedList";
  if (e.code === "Digit8" || k === "*") return "insertUnorderedList";
  if (e.code === "Digit9" || k === "(") return "quote";
  return undefined;
}

export function RichTextEditor({
  ref,
  toolbar,
  imagePreview,
  initialHtml,
  onChange,
  onFiles,
  label = "Message",
}: {
  ref?: Ref<RichTextEditorHandle>;
  imagePreview: (cid: string) => string | null;
  toolbar: HTMLDivElement | null;
  initialHtml: string;
  onChange: (html: string) => void;
  /** Files pasted on their own, such as a screenshot. */
  onFiles?: (files: File[]) => void;
  label?: string;
}) {
  const el = useRef<HTMLDivElement>(null);
  const hrefInput = useRef<HTMLInputElement>(null);
  /** The selection when a toolbar menu opened, and whether a choice from it was applied. */
  const toolRange = useRef<Range | null>(null);
  const toolApplied = useRef(false);
  const [active, setActive] = useState<Active>({});
  const [link, setLink] = useState<{ text: string; href: string; range: Range | null; anchor: HTMLAnchorElement | null } | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  /**
   * What to do to the editor once the link dialog has finished closing. While the
   * modal dialog is open it holds focus, so the editor can't take it back until then.
   */
  const afterLinkDialog = useRef<(() => void) | null>(null);
  const linkDialogClosed = () => {
    const run = afterLinkDialog.current;
    afterLinkDialog.current = null;
    run?.();
  };

  useLayoutEffect(() => {
    if (!el.current) return;
    el.current.innerHTML = sanitizeEditorHtml(initialHtml);
    for (const img of el.current.querySelectorAll("img")) {
      const cid = img.getAttribute("src")!.slice(4);
      const src = imagePreview(cid);
      if (src) { img.dataset.cid = cid; img.src = src; }
    }
    // Filled once; afterwards the editor owns its content.
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Later changes to the props must not reset what was typed.
  }, []);

  useImperativeHandle(ref, () => ({
    link: () => openLink(),
    insertImage(cid, preview, name) {
      exec("insertHTML", `<img data-cid="${escapeHtml(cid)}" src="${escapeHtml(preview)}" alt="${escapeHtml(name)}">`);
    },
    insertText: (value) => exec("insertText", value),
    replaceAll(html) {
      const e = el.current;
      if (!e) return;
      e.focus();
      const range = document.createRange();
      range.selectNodeContents(e);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      // An edit command, not innerHTML, so the browser's Undo can take it back.
      exec("insertHTML", sanitizeEditorHtml(html));
    },
    focusEndOfFirstLine() {
      const e = el.current;
      if (!e) return;
      e.focus();
      const range = document.createRange();
      range.selectNodeContents(e.firstElementChild ?? e);
      range.collapse(false);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    },
    focusStart() {
      const e = el.current;
      if (!e) return;
      e.focus();
      const range = document.createRange();
      range.setStart(e, 0);
      range.collapse(true);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    },
  }));

  const emit = () => {
    if (!el.current) return;
    if (!el.current.querySelector("img[data-cid]")) return onChange(el.current.innerHTML);
    const copy = el.current.cloneNode(true) as HTMLElement;
    for (const image of copy.querySelectorAll<HTMLImageElement>("img[data-cid]")) {
      image.setAttribute("src", `cid:${image.dataset.cid}`);
      delete image.dataset.cid;
    }
    onChange(copy.innerHTML);
  };

  const selectionInside = (): Range | null => {
    const sel = window.getSelection();
    if (!sel?.rangeCount || !el.current) return null;
    const range = sel.getRangeAt(0);
    return el.current.contains(range.commonAncestorContainer) ? range : null;
  };

  const closest = (node: Node | null, selector: string): HTMLElement | null => {
    const start = node?.nodeType === 1 ? (node as Element) : (node?.parentElement ?? null);
    const found = start?.closest<HTMLElement>(selector) ?? null;
    return found && el.current?.contains(found) ? found : null;
  };

  // Shows which formatting applies where the caret is.
  useEffect(() => {
    const update = () => {
      const range = selectionInside();
      if (!range) return;
      const next: Active = { quote: Boolean(closest(range.startContainer, "blockquote")), link: Boolean(closest(range.startContainer, "a")) };
      for (const c of ["bold", "italic", "underline", "strikeThrough", "insertUnorderedList", "insertOrderedList"] as Command[]) {
        next[c] = document.queryCommandState(c);
      }
      setActive(next);
    };
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, []);

  const exec = (command: string, value?: string) => {
    // Commands act on the focused editor. A button outside it, such as one in a
    // popup, may hold focus; move it back without losing the selection.
    if (document.activeElement !== el.current) restore(selectionInside()?.cloneRange() ?? null);
    document.execCommand(command, false, value);
    emit();
  };

  const toggleQuote = () => {
    const range = selectionInside();
    if (range && closest(range.startContainer, "blockquote")) exec("outdent");
    else exec("formatBlock", "blockquote");
  };

  const openLink = () => {
    const range = selectionInside();
    const anchor = range ? (closest(range.startContainer, "a") as HTMLAnchorElement | null) : null;
    setLinkError(null);
    setLink({
      text: anchor ? (anchor.textContent ?? "") : (range?.toString() ?? ""),
      href: anchor?.getAttribute("href")?.replace(/^mailto:/i, "") ?? "",
      range: range?.cloneRange() ?? null,
      anchor,
    });
  };

  const restore = (range: Range | null) => {
    const e = el.current;
    if (!e) return;
    e.focus();
    const sel = window.getSelection();
    sel?.removeAllRanges();
    if (range) sel?.addRange(range);
    else {
      const end = document.createRange();
      end.selectNodeContents(e);
      end.collapse(false);
      sel?.addRange(end);
    }
  };

  const applyLink = () => {
    if (!link) return;
    const href = linkTarget(link.href);
    if (!href) return setLinkError("Enter a web address, such as example.com, or an email address.");
    const text = link.text.trim();
    const { anchor, range } = link;
    afterLinkDialog.current = () => {
      if (anchor) {
        anchor.setAttribute("href", href);
        if (text && text !== anchor.textContent) anchor.textContent = text;
        const after = document.createRange();
        after.setStartAfter(anchor);
        restore(after);
      } else {
        restore(range);
        const selected = range?.toString() ?? "";
        if (selected && (!text || text === selected)) document.execCommand("createLink", false, href);
        else document.execCommand("insertHTML", false, `<a href="${escapeHtml(href)}">${escapeHtml(text || href.replace(/^mailto:/i, ""))}</a>`);
      }
      emit();
    };
    setLink(null);
  };

  /** Closes the dialog without a change. Also runs when the dialog closes after a change, and then does nothing. */
  const cancelLink = () => {
    if (!link) return;
    const { range } = link;
    afterLinkDialog.current = () => restore(range);
    setLink(null);
  };

  const removeLink = () => {
    const anchor = link?.anchor;
    if (!anchor) return;
    afterLinkDialog.current = () => {
      const range = document.createRange();
      range.selectNodeContents(anchor);
      restore(range);
      document.execCommand("unlink");
      emit();
    };
    setLink(null);
  };

  const tools: { label: string; keys?: string; icon: typeof Bold; on: boolean | undefined; run: () => void }[] = [
    { label: "Undo", icon: Undo2, on: undefined, run: () => exec("undo") },
    { label: "Redo", icon: Redo2, on: undefined, run: () => exec("redo") },
    { label: "Bold", keys: `${mod}B`, icon: Bold, on: active.bold, run: () => exec("bold") },
    { label: "Italic", keys: `${mod}I`, icon: Italic, on: active.italic, run: () => exec("italic") },
    { label: "Underline", keys: `${mod}U`, icon: Underline, on: active.underline, run: () => exec("underline") },
    { label: "Strikethrough", icon: Strikethrough, on: active.strikeThrough, run: () => exec("strikeThrough") },

    { label: "Numbered list", keys: `${mod}Shift+7`, icon: ListOrdered, on: active.insertOrderedList, run: () => exec("insertOrderedList") },
    { label: "Bulleted list", keys: `${mod}Shift+8`, icon: List, on: active.insertUnorderedList, run: () => exec("insertUnorderedList") },
    { label: "Decrease indent", icon: IndentDecrease, on: undefined, run: () => exec("outdent") },
    { label: "Increase indent", icon: IndentIncrease, on: undefined, run: () => exec("indent") },
    { label: "Quote", keys: `${mod}Shift+9`, icon: Quote, on: active.quote, run: toggleQuote },
    { label: "Remove formatting", keys: `${mod}\\`, icon: RemoveFormatting, on: undefined, run: () => exec("removeFormat") },
  ];

  return (
    <div className="flex shrink-0 grow flex-col">
      <div
        ref={el}
        role="textbox"
        aria-multiline="true"
        aria-label={label}
        contentEditable
        suppressContentEditableWarning
        spellCheck
        className="rich-text min-h-24 grow px-4 py-3 text-sm leading-relaxed wrap-break-word focus:outline-none"
        onInput={emit}
        onKeyDown={(e) => {
          const shortcut = shortcutOf(e);
          if (!shortcut) return;
          e.preventDefault();
          if (shortcut === "link") openLink();
          else if (shortcut === "quote") toggleQuote();
          else exec(shortcut);
        }}
        onPaste={(e) => {
          const data = e.clipboardData;
          const html = data.getData("text/html");
          const text = data.getData("text/plain");
          e.preventDefault();
          if (!html && !text) {
            if (data.files.length) onFiles?.([...data.files]);
            return;
          }
          document.execCommand("insertHTML", false, html ? sanitizeEditorHtml(html) : textToHtml(text));
          emit();
        }}
      />
      {toolbar && createPortal(<Toolbar.Root aria-label="Formatting" className="flex w-max items-center rounded-full bg-subtle px-2 py-1">
        {STYLE_MENUS.map(({ label, icon: Icon, command, options }) => (
          <Menu
            key={label}
            side="top"
            className="min-w-32"
            onOpenChange={(open) => {
              if (!open) return;
              toolApplied.current = false;
              const range = selectionInside();
              if (range) toolRange.current = range.cloneRange();
            }}
            // After a choice, back to the editor, whose selection is kept; otherwise to the button.
            finalFocus={() => (toolApplied.current ? el.current : true)}
            trigger={
              <Tip label={label} side="top">
                <Toolbar.Button
                  render={<MenuTrigger />}
                  aria-label={label}
                  onPointerDown={() => { toolRange.current = selectionInside()?.cloneRange() ?? null; }}
                  className="flex h-7 items-center gap-0.5 rounded-md px-1 text-muted hover:bg-hover hover:text-fg data-popup-open:bg-hover data-popup-open:text-fg"
                >
                  <Icon className="size-4" />
                  <ChevronDown className="size-3" />
                </Toolbar.Button>
              </Tip>
            }
          >
            {options.map(([name, value]) => (
              <MenuItem
                key={value}
                onClick={() => {
                  toolApplied.current = true;
                  restore(toolRange.current);
                  toolRange.current = null;
                  document.execCommand("styleWithCSS", false, "true");
                  exec(command || value, command ? value : undefined);
                }}
              >
                {name}
              </MenuItem>
            ))}
          </Menu>
        ))}
        {tools.map((t) => (
          <Tip key={t.label} label={t.keys ? `${t.label} (${t.keys})` : t.label}>
            <Toolbar.Button
              render={t.on === undefined ? undefined : <Toggle pressed={t.on} />}
              aria-label={t.label}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg data-pressed:bg-hover data-pressed:text-fg"
              // Keeps the selection in the editor.
              onMouseDown={(e) => e.preventDefault()}
              onClick={t.run}
            >
              <t.icon className="size-4" />
            </Toolbar.Button>
          </Tip>
        ))}
      </Toolbar.Root>, toolbar)}
      <Dialog
        open={link !== null}
        onClose={cancelLink}
        onClosed={linkDialogClosed}
        finalFocus={false}
        // With the text already there (a selection or an existing link), start on the address.
        initialFocus={link?.text ? hrefInput : undefined}
        title={link?.anchor ? "Edit link" : "Add link"}
        footer={
          <>
            {link?.anchor && (
              <Button variant="ghost" onClick={removeLink} className="mr-auto">
                Remove link
              </Button>
            )}
            <Button onClick={cancelLink}>Cancel</Button>
            <Button variant="primary" onClick={applyLink}>
              {link?.anchor ? "Save" : "Add link"}
            </Button>
          </>
        }
      >
        {link && (
          <Form className="flex flex-col gap-4" onSubmit={applyLink}>
            <Field label="Text to show">
              <Input value={link.text} onChange={(e) => setLink({ ...link, text: e.target.value })} />
            </Field>
            <Field label="Web address or email" error={linkError ?? undefined}>
              <Input
                ref={hrefInput}
                value={link.href}
                placeholder="example.com"
                onChange={(e) => {
                  setLinkError(null);
                  setLink({ ...link, href: e.target.value });
                }}
              />
            </Field>
            {/* Lets Enter in either field submit. */}
            <PlainButton type="submit" hidden />
          </Form>
        )}
      </Dialog>
    </div>
  );
}
