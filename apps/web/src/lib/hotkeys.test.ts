import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { popupHasKeys, runHotkey } from "./hotkeys";

// Just enough of the DOM for popupHasKeys: elements with attributes and a parent,
// matched by selectors such as `[role="dialog"]` or `[hidden]`.
interface FakeElement {
  attrs: Record<string, string>;
  parent: FakeElement | null;
  closest(selector: string): FakeElement | null;
}

function matches(el: FakeElement, selector: string): boolean {
  return selector.split(",").some((part) => {
    const m = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part.trim());
    if (!m) throw new Error(`Unsupported selector: ${part}`);
    const value = el.attrs[m[1]!];
    return m[2] === undefined ? value !== undefined : value === m[2];
  });
}

function page() {
  const all: FakeElement[] = [];
  const add = (attrs: Record<string, string> = {}, parent: FakeElement | null = null): FakeElement => {
    const el: FakeElement = {
      attrs,
      parent,
      closest(selector) {
        for (let at: FakeElement | null = el; at; at = at.parent) if (matches(at, selector)) return at;
        return null;
      },
    };
    all.push(el);
    return el;
  };
  const body = add();
  const doc = { querySelectorAll: (selector: string) => all.filter((el) => matches(el, selector)) };
  const blocked = (target: FakeElement | null) => popupHasKeys(target as unknown as Element, doc as unknown as ParentNode);
  return { add, body, blocked };
}

describe("popupHasKeys", () => {
  it("leaves shortcuts on while a toast shows, as after archiving", () => {
    const { add, body, blocked } = page();
    add({ role: "dialog", "aria-modal": "false" }, body);
    add({ role: "alertdialog", "aria-modal": "false" }, body);
    expect(blocked(body)).toBe(false);
  });

  it("leaves shortcuts on while a docked compose window is open but focus is outside it", () => {
    const { add, body, blocked } = page();
    add({ role: "dialog", "data-mode": "dock", "aria-modal": "false" }, body);
    expect(blocked(body)).toBe(false);
  });

  it("gives keys to a dialog, popover or toast that has focus", () => {
    const { add, body, blocked } = page();
    const compose = add({ role: "dialog", "aria-modal": "false" }, body);
    const button = add({}, compose);
    expect(blocked(button)).toBe(true);
  });

  it("gives keys to a modal dialog wherever focus is", () => {
    const { add, body, blocked } = page();
    add({ role: "dialog", "aria-modal": "true" }, body);
    expect(blocked(body)).toBe(true);
  });

  it("gives keys to an open menu or select list", () => {
    const menu = page();
    menu.add({ role: "menu" }, menu.body);
    expect(menu.blocked(menu.body)).toBe(true);
    const select = page();
    select.add({ role: "listbox" }, select.add({}, select.body));
    expect(select.blocked(select.body)).toBe(true);
  });

  it("ignores a select list kept mounted while closed, hidden or inert", () => {
    const { add, body, blocked } = page();
    add({ role: "listbox" }, add({ hidden: "" }, body));
    add({ role: "listbox" }, add({ inert: "" }, body));
    expect(blocked(body)).toBe(false);
  });
});

describe("runHotkey", () => {
  // An element that keys can be pressed on: an `Element`, with a tag and an inside of a popup or not.
  class Target {
    isContentEditable = false;
    constructor(
      readonly tagName = "DIV",
      private readonly inPopup = false,
    ) {}
    closest() {
      return this.inPopup ? this : null;
    }
  }
  const noPopups = { querySelectorAll: () => [] } as unknown as ParentNode;

  function press(key: string, init: { target?: unknown; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean } = {}, doc = noPopups) {
    const archive = vi.fn();
    const e = { key, target: null, preventDefault: vi.fn(), ...init } as unknown as KeyboardEvent;
    runHotkey(e, { e: archive }, doc);
    return { ran: archive.mock.calls.length > 0, prevented: (e.preventDefault as ReturnType<typeof vi.fn>).mock.calls.length > 0 };
  }

  beforeEach(() => vi.stubGlobal("Element", Target));
  afterEach(() => vi.unstubAllGlobals());

  it("runs the key's shortcut instead of what the browser would do", () => {
    expect(press("e", { target: new Target() })).toEqual({ ran: true, prevented: true });
    // A key pressed with nothing focused comes from the page itself.
    expect(press("e")).toEqual({ ran: true, prevented: true });
  });

  it("leaves a key without a shortcut to the browser", () => {
    expect(press("x", { target: new Target() })).toEqual({ ran: false, prevented: false });
  });

  it("ignores keys pressed with Command, Control or Alt", () => {
    for (const modifier of ["metaKey", "ctrlKey", "altKey"]) expect(press("e", { [modifier]: true }).ran).toBe(false);
  });

  it("ignores keys typed into a field or editable text", () => {
    for (const tag of ["INPUT", "TEXTAREA", "SELECT"]) expect(press("e", { target: new Target(tag) }).ran).toBe(false);
    const editor = Object.assign(new Target(), { isContentEditable: true });
    expect(press("e", { target: editor }).ran).toBe(false);
  });

  it("leaves keys to a popup that has focus, or to an open menu", () => {
    expect(press("e", { target: new Target("BUTTON", true) }).ran).toBe(false);
    const menuOpen = { querySelectorAll: () => [new Target()] } as unknown as ParentNode;
    expect(press("e", {}, menuOpen).ran).toBe(false);
  });
});
