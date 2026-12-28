// Drafts whose compose window closed before they could be saved.
//
// A window that closes (another reply opens, the mailbox changes, Settings opens) saves its draft
// as it goes, without making the click wait. Should that save fail, the window is no longer there
// to say so or to try again, and what was typed would be lost with it. The draft is kept here
// instead, in this tab's memory: it is tried again after a moment, since a connection or a server
// that was away is often back, and if it still cannot be saved the person is told, with a way to
// try again. Leaving the page meanwhile asks first.

/** How long after the window closed each further try waits. */
const RETRY_AFTER_MS = [3000, 15_000];

/** A draft the window could not save, and how to save it: `save` rejects when it could not. */
export interface UnsavedDraft {
  subject: string;
  save: () => Promise<unknown>;
}

/** How the person hears of a draft that is still not saved, and of one saved after they asked again. */
export interface DraftNotices {
  /** Stays until dismissed. `retry` tries again; `forget` is for a notice dismissed without it. */
  failed: (draft: UnsavedDraft, retry: () => void, forget: () => void) => void;
  saved: (draft: UnsavedDraft) => void;
}

const unsaved = new Set<UnsavedDraft>();
let asking = false;

function askBeforeLeaving(e: BeforeUnloadEvent) {
  if (unsaved.size > 0) e.preventDefault();
}

/** Keeps `draft` until it is saved or given up, and has the browser ask before the page is left meanwhile. */
function keep(draft: UnsavedDraft) {
  unsaved.add(draft);
  if (!asking && typeof window !== "undefined") {
    window.addEventListener("beforeunload", askBeforeLeaving);
    asking = true;
  }
}

/** How many drafts are waiting to be saved. */
export const unsavedDraftCount = () => unsaved.size;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Takes over a draft whose window closed after its save failed. Tries again after each of `waits`;
 * when none saves it, tells the person, who can try again (which says when it worked) or dismiss
 * the notice, and with it the draft. Resolves to whether the draft was saved.
 */
export async function saveClosedDraft(
  draft: UnsavedDraft,
  notices: DraftNotices,
  opts: { waits?: number[]; sleep?: (ms: number) => Promise<void>; asked?: boolean } = {},
): Promise<boolean> {
  const { waits = RETRY_AFTER_MS, sleep = wait, asked = false } = opts;
  keep(draft);
  for (const ms of waits) {
    await sleep(ms);
    try {
      await draft.save();
      unsaved.delete(draft);
      if (asked) notices.saved(draft);
      return true;
    } catch {
      // Tried again below, or the person is told.
    }
  }
  notices.failed(
    draft,
    // Asked for, so it is tried at once, and its outcome is said either way.
    () => void saveClosedDraft(draft, notices, { waits: [0], sleep, asked: true }),
    () => unsaved.delete(draft),
  );
  return false;
}
