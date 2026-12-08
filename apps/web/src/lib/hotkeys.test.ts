import { describe, expect, it } from "vitest";
import { popupHasKeys } from "./hotkeys";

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
