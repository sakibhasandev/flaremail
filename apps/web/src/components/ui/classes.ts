// Class names, and the theme that popups take from the screen that opens them.

import { createContext } from "react";

export function cx(...classes: (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(" ");
}

/** A class for popups opened from an area with its own colours, such as the compose window. */
export const PopupTheme = createContext<string | undefined>(undefined);

/** The panel of a menu, select or popover. */
export const popupClass =
  "rounded-lg border border-line bg-surface py-1 text-fg shadow-lg outline-none transition-[opacity,scale] duration-150 ease-smooth origin-(--transform-origin) data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0 data-ending-style:duration-100";
