import { useEffect, useRef } from "react";

function typing(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

/**
 * Popups that take every key while they are open: a modal dialog, a menu, a select's list.
 * Base UI does not mark its modal dialogs, so the app's own set `aria-modal`.
 */
const MODAL_POPUP = '[aria-modal="true"], [role="menu"], [role="listbox"]';

/**
 * Popups that take the keys only while focus is in them: a docked compose window, a
 * popover. Base UI's toasts are non-modal dialogs too, and must not stop shortcuts
 * just by being on screen, as the toast after archiving is.
 */
const FOCUS_POPUP = '[role="dialog"], [role="alertdialog"]';

/**
 * Whether a key pressed on `target` belongs to a popup rather than to the page's shortcuts.
 * A popup inside something hidden or inert is not open: Base UI keeps a select's list
 * mounted that way once its button has had focus.
 */
export function popupHasKeys(target: Element | null, doc: ParentNode): boolean {
  if (target?.closest(FOCUS_POPUP)) return true;
  return [...doc.querySelectorAll(MODAL_POPUP)].some((el) => !el.closest("[hidden], [inert]"));
}

/** Runs the shortcut in `map` for a key press, unless it is typing, has a modifier held, or belongs to a popup. */
export function runHotkey(e: KeyboardEvent, map: Record<string, () => void>, doc: ParentNode): void {
  if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
  if (popupHasKeys(e.target instanceof Element ? e.target : null, doc)) return;
  const fn = map[e.key];
  if (fn) {
    e.preventDefault();
    fn();
  }
}

/** Single-key shortcuts, ignored while typing or with a modifier held. */
export function useHotkeys(map: Record<string, () => void>) {
  const ref = useRef(map);
  ref.current = map;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => runHotkey(e, ref.current, document);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
