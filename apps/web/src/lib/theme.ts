// The light or dark theme, kept in this browser. main.tsx applies it before the
// first render; components read and change it here, so every control showing
// it stays in step.

import { useSyncExternalStore } from "react";
import { themePreference } from "./prefs";

export type Theme = "light" | "dark";

const listeners = new Set<() => void>();

export function currentTheme(): Theme {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

export function setTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  themePreference.set(theme);
  for (const listener of listeners) listener();
}

export function useTheme(): Theme {
  return useSyncExternalStore((onChange) => {
    listeners.add(onChange);
    return () => listeners.delete(onChange);
  }, currentTheme);
}
