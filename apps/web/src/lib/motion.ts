// Helpers for the few animations CSS cannot do alone. The keyframes and timings
// live in index.css; with reduced motion they shrink to nothing there, and
// crossfade below skips the fade.

import { createContext, createElement, useContext, useEffect, useRef, useState, type AnimationEvent, type ReactNode } from "react";

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The image URLs in a CSS background-image value, such as a backdrop's. */
function imageUrls(value: string): string[] {
  return [...value.matchAll(/url\((['"]?)(.*?)\1\)/g)].map((m) => m[2]!).filter(Boolean);
}

/**
 * Loads a background's photos before it is shown, so the crossfade ends on the
 * picture rather than on its plain color. Gives up after a moment: a slow photo
 * then fades in by itself, as without this.
 */
function preload(image: string | null | undefined): Promise<void> {
  const urls = image ? imageUrls(image) : [];
  if (urls.length === 0) return Promise.resolve();
  const loads = urls.map((src) => {
    const img = new Image();
    img.src = src;
    return img.decode().catch(() => undefined);
  });
  return Promise.race([Promise.all(loads).then(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, 400))]);
}

/**
 * Changes the page's look (theme or background) with the new one fading in over
 * the old, rather than every color snapping at once. `image` is the coming
 * background's CSS image, loaded first so the fade ends on it.
 */
export function crossfade(change: () => void, image?: string | null): void {
  if (!document.startViewTransition || reducedMotion() || document.visibilityState !== "visible") {
    change();
    return;
  }
  void preload(image).then(() => {
    document.startViewTransition(change);
  });
}

/**
 * For `usePresence`: whether to render something that animates out (`shown`), and whether
 * it is leaving, which it is while still mounted after it has closed.
 */
export function presence(open: boolean, mounted: boolean): { shown: boolean; leaving: boolean } {
  return { shown: mounted || open, leaving: mounted && !open };
}

/**
 * Keeps something on the page while it animates out. Returns whether to render
 * it, and whether it is leaving, for the element to take its exit animation.
 * It is removed once that animation ends (`onAnimationEnd`), or after `maxMs`
 * should the animation not run, as on a hidden element.
 */
export function usePresence(
  open: boolean,
  maxMs = 400,
): { mounted: boolean; leaving: boolean; onAnimationEnd: (e: AnimationEvent<Element>) => void } {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const { shown, leaving } = presence(open, mounted);
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => setMounted(false), maxMs);
    return () => window.clearTimeout(timer);
  }, [leaving, maxMs]);
  return {
    mounted: shown,
    leaving,
    // Only the element's own animation: its children's bubble up here too.
    onAnimationEnd: (e) => {
      if (!open && e.target === e.currentTarget) setMounted(false);
    },
  };
}

/** Whether the scope around has been on screen: set once it first commits. */
const ScopeShown = createContext<{ current: boolean } | null>(null);

/**
 * A part of the page, such as a list or an open message, inside which entrances play only for
 * what arrives once it is on screen: rows after the list's spinner, new mail, a summary that
 * loads. What is there from the start, as when it opens again from the cache, shows as it is,
 * so moving between pages does not flicker. Key it by what it shows, to start over for each.
 */
export function ArrivalScope({ children }: { children: ReactNode }) {
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
  }, []);
  return createElement(ScopeShown.Provider, { value: shown }, children);
}

/**
 * Whether something plays its entrance animation: when it first shows (`ready`) after its
 * ArrivalScope was on screen. Decided once, when it first shows. Outside a scope it always does.
 */
export function useArrival(ready = true): boolean {
  const shown = useContext(ScopeShown);
  const [late, setLate] = useState<boolean | null>(() => (ready ? (shown?.current ?? true) : null));
  if (late === null && ready) {
    const now = shown?.current ?? true;
    setLate(now);
    return now;
  }
  return late ?? false;
}
