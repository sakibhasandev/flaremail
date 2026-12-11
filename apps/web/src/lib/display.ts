// How the inbox looks, kept in this browser like the other preferences: the
// list's density, the background behind it, the inbox type, and where mail
// categories show. Each can be read once, or followed by a component so that
// every control showing it stays in step.
//
// Until someone chooses for themselves, each follows the deployment's
// defaults, which the owner sets during setup and under Admin. The defaults
// come with /v1/me and are kept in this browser too, so the first paint of the
// next visit already uses them.

import { useSyncExternalStore } from "react";
import { CATEGORIES, DEFAULT_DEPLOYMENT_DEFAULTS, type Category, type DeploymentDefaults } from "@flaremail/api";
import { setTheme, type Theme } from "./theme";
import { themePreference } from "./prefs";
import { crossfade } from "./motion";

// ---------------------------------------------------------------- deployment defaults

const DEFAULTS_KEY = "flaremail:defaults";

function readDefaults(): DeploymentDefaults {
  try {
    const raw = localStorage.getItem(DEFAULTS_KEY);
    if (raw) return { ...DEFAULT_DEPLOYMENT_DEFAULTS, ...(JSON.parse(raw) as Partial<DeploymentDefaults>) };
  } catch {
    // Storage can be unavailable, or hold something unreadable.
  }
  return DEFAULT_DEPLOYMENT_DEFAULTS;
}

let defaults = readDefaults();
/** Bumped when the defaults change, so each preference works out its value again. */
let defaultsVersion = 0;
const defaultsListeners = new Set<() => void>();

export function deploymentDefaults(): DeploymentDefaults {
  return defaults;
}

/** Takes the deployment's defaults from /v1/me, and repaints if they changed. */
export function setDeploymentDefaults(next: DeploymentDefaults) {
  const merged = { ...DEFAULT_DEPLOYMENT_DEFAULTS, ...next };
  if (JSON.stringify(merged) === JSON.stringify(defaults)) return;
  defaults = merged;
  defaultsVersion++;
  try {
    localStorage.setItem(DEFAULTS_KEY, JSON.stringify(merged));
  } catch {
    // Optional.
  }
  for (const listener of defaultsListeners) listener();
  applyLook();
}

// ---------------------------------------------------------------- preferences

interface Pref<T> {
  get(): T;
  set(value: T): void;
  use(): T;
}

/** A preference stored as text under `key`, or as JSON, falling back to the deployment's default. */
function pref<T>(key: string, fallback: (d: DeploymentDefaults) => T, read: (raw: string) => T | undefined): Pref<T> {
  const listeners = new Set<() => void>();
  defaultsListeners.add(() => {
    for (const listener of listeners) listener();
  });
  // The same value each time while storage and the defaults are unchanged, as useSyncExternalStore needs.
  let lastRaw: string | null | undefined;
  let lastVersion = -1;
  let last: T;
  const get = (): T => {
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(key);
    } catch {
      // Storage can be unavailable; preferences are optional.
    }
    if (raw !== lastRaw || lastVersion !== defaultsVersion) {
      lastRaw = raw;
      lastVersion = defaultsVersion;
      last = (raw !== null ? read(raw) : undefined) ?? fallback(defaults);
    }
    return last;
  };
  return {
    get,
    set(value) {
      try {
        localStorage.setItem(key, typeof value === "string" ? value : JSON.stringify(value));
      } catch {
        // As above.
      }
      for (const listener of listeners) listener();
    },
    use() {
      return useSyncExternalStore((onChange) => {
        listeners.add(onChange);
        return () => listeners.delete(onChange);
      }, get);
    },
  };
}

const oneOf =
  <T extends string>(allowed: readonly T[]) =>
  (raw: string): T | undefined =>
    allowed.includes(raw as T) ? (raw as T) : undefined;

// ---------------------------------------------------------------- density

export type Density = "default" | "comfortable" | "compact";
/** Default shows attachments under a message; Comfortable leaves them out; Compact also fits more rows. */
export const density = pref<Density>("flaremail:density", (d) => d.density, oneOf(["default", "comfortable", "compact"] as const));

// ---------------------------------------------------------------- reading pane

export type ReadingPane = "none" | "vertical" | "horizontal";
/** Gmail's split: the open message beside the list (vertical) or below it (horizontal), or in its place (none). */
export const readingPane = pref<ReadingPane>(
  "flaremail:reading-pane",
  (d) => d.reading_pane,
  oneOf(["none", "vertical", "horizontal"] as const),
);
/** The split the pane button turns back on. */
export const lastSplit = pref<Exclude<ReadingPane, "none">>(
  "flaremail:last-split",
  (d) => (d.reading_pane === "horizontal" ? "horizontal" : "vertical"),
  oneOf(["vertical", "horizontal"] as const),
);

export function setReadingPane(pane: ReadingPane) {
  if (pane !== "none") lastSplit.set(pane);
  readingPane.set(pane);
}

/** How much of the split the list takes, in percent, for each direction. */
export const paneSize = pref<Record<Exclude<ReadingPane, "none">, number>>("flaremail:pane-size", () => ({ vertical: 45, horizontal: 50 }), (raw) => {
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    const size = (n: unknown, fallback: number) => (typeof n === "number" && n >= 20 && n <= 80 ? n : fallback);
    return { vertical: size(v.vertical, 45), horizontal: size(v.horizontal, 50) };
  } catch {
    return undefined;
  }
});

// ---------------------------------------------------------------- sidebar

/** Whether the sidebar's More is open, showing the folders Gmail keeps under it. */
export const sidebarMore = pref<boolean>("flaremail:sidebar-more", () => false, (raw) => (raw === "true" ? true : raw === "false" ? false : undefined));

/**
 * Whether messages show replies the writing model suggests, when the mailbox has writing
 * help on. Suggestions are made as a message opens, so each person can turn them off here.
 */
export const suggestedReplies = pref<boolean>("flaremail:suggested-replies", () => true, (raw) =>
  raw === "true" ? true : raw === "false" ? false : undefined,
);

// ---------------------------------------------------------------- inbox type

export type InboxType = "default" | "unread" | "starred";
/** Unread first and Starred first split the inbox into two sections, as Gmail does. */
export const inboxType = pref<InboxType>("flaremail:inbox-type", (d) => d.inbox_type, oneOf(["default", "unread", "starred"] as const));

// ---------------------------------------------------------------- backgrounds

export interface Backdrop {
  id: string;
  name: string;
  kind: "photo" | "gradient" | "color";
  /**
   * How light the picture is. The sidebar and top bar over it take white text
   * on a dark one and dark text on a light one, as in Gmail.
   */
  tone: Theme;
  /** Image layers: a photo under a shade, or gradients. None for a solid color. */
  image?: string;
  /** The color under the image, and all of a solid color. */
  color: string;
  /** A small copy of a photo, for the picker. */
  thumb?: string;
  /** Who took a photo. They are from Unsplash; see public/backgrounds/CREDITS.md. */
  credit?: string;
}

const base = import.meta.env.BASE_URL;
// A light shade over each photo, so the folder names over it stay readable
// while the photo still shows through the mail panel.
const SHADE: Record<Theme, string> = {
  dark: "linear-gradient(rgb(0 0 0 / 0.22), rgb(0 0 0 / 0.22))",
  light: "linear-gradient(rgb(255 255 255 / 0.42), rgb(255 255 255 / 0.42))",
};

const photo = (id: string, name: string, tone: Theme, credit: string): Backdrop => ({
  id,
  name,
  kind: "photo",
  tone,
  image: `${SHADE[tone]}, url(${base}backgrounds/${id}.jpg)`,
  color: tone === "dark" ? "#121212" : "#f6f8fc",
  thumb: `${base}backgrounds/${id}-thumb.jpg`,
  credit,
});

const gradient = (id: string, name: string, tone: Theme, image: string, color: string): Backdrop => ({
  id,
  name,
  kind: "gradient",
  tone,
  image,
  color,
});

const solid = (id: string, name: string, tone: Theme, color: string): Backdrop => ({ id, name, kind: "color", tone, color });

export const BACKDROPS: Backdrop[] = [
  photo("aurora", "Aurora", "dark", "Vashishtha Jogi"),
  photo("wave", "Wave", "dark", "Tim Marshall"),
  photo("fjord", "Fjord", "dark", "Alexey Topolyanskiy"),
  photo("canyon", "Canyon", "dark", "Philippe Wuyts"),
  photo("storm", "Storm", "dark", "Patrick Fore"),
  photo("meadow", "Meadow", "dark", "Kenneth Thewissen"),
  photo("earth", "Earth", "dark", "NASA"),
  photo("jellyfish", "Jellyfish", "dark", "Marat Gilyadzinov"),
  photo("highlands", "Highlands", "light", "Andrew Ridley"),
  photo("peaks", "Peaks", "light", "Go Wild"),
  gradient(
    "night",
    "Night sky",
    "dark",
    "radial-gradient(85% 65% at 75% -10%, #2b3a70 0%, transparent 60%), radial-gradient(65% 55% at 0% 100%, #22124a 0%, transparent 60%)",
    "#070a14",
  ),
  gradient(
    "glow",
    "Glow",
    "dark",
    "radial-gradient(65% 60% at 15% 0%, #0f6150 0%, transparent 60%), radial-gradient(60% 65% at 85% 10%, #3d2a7d 0%, transparent 60%)",
    "#08101a",
  ),
  gradient("ocean", "Ocean", "dark", "linear-gradient(160deg, #03203d 0%, #05486a 55%, #0a6f78 100%)", "#05486a"),
  gradient("sunset", "Sunset", "dark", "linear-gradient(160deg, #24104a 0%, #6b2459 50%, #a8483b 100%)", "#6b2459"),
  gradient("forest", "Forest", "dark", "linear-gradient(160deg, #0a1a12 0%, #173626 55%, #2c5233 100%)", "#173626"),
  gradient("blossom", "Blossom", "light", "linear-gradient(160deg, #fde4ec 0%, #f6d3e6 45%, #e3ecf7 100%)", "#f6d3e6"),
  gradient("sky", "Sky", "light", "linear-gradient(160deg, #dff1ff 0%, #cfdcff 55%, #efe9ff 100%)", "#cfdcff"),
  gradient("sand", "Sand", "light", "linear-gradient(160deg, #fbf3e4 0%, #f1e2c7 55%, #e6d3b3 100%)", "#f1e2c7"),
  solid("midnight", "Midnight", "dark", "#0e1a2f"),
  solid("plum", "Plum", "dark", "#2a1730"),
  solid("pine", "Pine", "dark", "#10281f"),
  solid("graphite", "Graphite", "dark", "#26292e"),
  solid("cocoa", "Cocoa", "dark", "#2e211b"),
  solid("mist", "Mist", "light", "#e4ebf5"),
  solid("blush", "Blush", "light", "#f8e1e7"),
  solid("mint", "Mint", "light", "#dcf0e5"),
  solid("butter", "Butter", "light", "#f8edcc"),
  solid("lavender", "Lavender", "light", "#e8e2f8"),
];

const knownBackdrop = (id: string | null) => (id && BACKDROPS.some((b) => b.id === id) ? id : "none");

const backdrop = pref<string>("flaremail:backdrop", (d) => knownBackdrop(d.background), oneOf(["none", ...BACKDROPS.map((b) => b.id)]));

/**
 * Gmail's "text background": the color of the mail panel over a background,
 * which the photo shows through. It is the page's theme while a background is
 * chosen, and light unless changed, as in Gmail.
 */
export const textBackground = pref<Theme>("flaremail:text-background", (d) => (d.background ? d.theme : "light"), oneOf(["light", "dark"] as const));

/** Puts a theme and background on the page, without keeping them. */
export function paintLook(backdropId: string | null, theme: Theme) {
  const root = document.documentElement;
  const chosen = BACKDROPS.find((b) => b.id === backdropId);
  root.dataset.theme = theme;
  if (chosen) {
    root.dataset.backdrop = chosen.id;
    root.dataset.backdropKind = chosen.kind;
    root.dataset.backdropTone = chosen.tone;
    root.style.setProperty("--app-backdrop-image", chosen.image ?? "none");
    root.style.setProperty("--app-backdrop-color", chosen.color);
  } else {
    delete root.dataset.backdrop;
    delete root.dataset.backdropKind;
    delete root.dataset.backdropTone;
    root.style.removeProperty("--app-backdrop-image");
    root.style.removeProperty("--app-backdrop-color");
  }
}

/**
 * Puts the chosen theme and background on the page, or the deployment's when
 * this browser has chosen none. main.tsx calls it before the first render.
 */
export function applyLook() {
  const chosen = backdrop.get();
  if (chosen !== "none") paintLook(chosen, textBackground.get());
  else paintLook(null, themePreference.get() ?? defaults.theme);
}

/** "light", "dark", or a background's ID. */
export type Look = string;

export function useLook(theme: Theme): Look {
  const id = backdrop.use();
  return id !== "none" ? id : theme;
}

/** Keeps and shows a look, fading it in over the one before. */
export function chooseLook(look: Look) {
  const chosen = BACKDROPS.find((b) => b.id === look);
  crossfade(() => {
    backdrop.set(chosen ? chosen.id : "none");
    setTheme(chosen ? textBackground.get() : look === "light" ? "light" : "dark");
    applyLook();
  }, chosen?.image);
}

/** Shows a look without keeping it, fading it in over the one before, as setup's Theme step does. */
export function previewLook(backdropId: string | null, theme: Theme) {
  crossfade(() => paintLook(backdropId, theme), BACKDROPS.find((b) => b.id === backdropId)?.image);
}

/** A look and its text background, as the deployment's defaults hold them. */
export function lookOfDefaults(d: Pick<DeploymentDefaults, "theme" | "background">): { look: Look; pane: Theme } {
  const id = knownBackdrop(d.background);
  return id !== "none" ? { look: id, pane: d.theme } : { look: d.theme, pane: "light" };
}

export function defaultsOfLook(look: Look, pane: Theme): Pick<DeploymentDefaults, "theme" | "background"> {
  return BACKDROPS.some((b) => b.id === look) ? { theme: pane, background: look } : { theme: look === "light" ? "light" : "dark", background: null };
}

export function chooseTextBackground(theme: Theme) {
  crossfade(() => {
    textBackground.set(theme);
    if (backdrop.get() !== "none") setTheme(theme);
  });
}

// ---------------------------------------------------------------- categories

export interface CategoryPrefs {
  /** Categories with their own inbox tab. Mail in the others shows under Primary. */
  tabs: Category[];
  /** Categories listed in the sidebar. */
  label: Category[];
  /** Categories named on the messages in them, in message lists. */
  chips: Category[];
}

/** The categories that can have an inbox tab, in Gmail's order. Purchases is never a tab. */
export const TAB_CATEGORIES: Category[] = ["promotions", "social", "updates", "forums"];

const DEFAULT_CATEGORY_PREFS: CategoryPrefs = { tabs: ["promotions", "social", "updates"], label: ["purchases"], chips: [] };

export const categoryPrefs = pref<CategoryPrefs>("flaremail:categories", (d) => ({ ...DEFAULT_CATEGORY_PREFS, tabs: d.inbox_tabs }), (raw) => {
  try {
    const v = JSON.parse(raw) as Partial<CategoryPrefs>;
    const list = (value: unknown, allowed: readonly Category[], fallback: Category[]) =>
      Array.isArray(value) ? (value as Category[]).filter((c) => allowed.includes(c)) : fallback;
    return {
      tabs: list(v.tabs, TAB_CATEGORIES, defaults.inbox_tabs),
      label: list(v.label, CATEGORIES, DEFAULT_CATEGORY_PREFS.label),
      chips: list(v.chips, TAB_CATEGORIES, DEFAULT_CATEGORY_PREFS.chips),
    };
  } catch {
    return undefined;
  }
});
