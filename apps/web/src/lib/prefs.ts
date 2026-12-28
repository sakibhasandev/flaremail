// Preferences kept in this browser only. Most say how the inbox looks on this device and stay
// when the person signs out. A few are about the person, and go with them (`forgetPerson`).

function stored<T extends string>(key: string) {
  return {
    get: (): T | null => {
      try {
        return localStorage.getItem(key) as T | null;
      } catch {
        return null;
      }
    },
    set: (value: T) => {
      try {
        localStorage.setItem(key, value);
      } catch {
        // Storage can be unavailable (private mode); preferences are optional.
      }
    },
  };
}

export const sidebarPreference = stored<"collapsed" | "expanded">("flaremail:sidebar");
export const themePreference = stored<"dark" | "light">("flaremail:theme");
export const lastMailbox = stored<string>("flaremail:last-mailbox");
/** The release whose notice the owner closed on Admin, which stays closed until the next one. */
export const dismissedRelease = stored<string>("flaremail:dismissed-release");
/** Whether the account panel lists the other mailboxes, or folds them away under the open one. */
export const mailboxListPreference = stored<"collapsed" | "expanded">("flaremail:mailbox-list");
const keepMail = stored<"on" | "off">("flaremail:keep-mail");
/** Whether this browser keeps a copy of the inbox between visits (lib/persist.ts): on, unless turned off. */
export const keepMailPreference = {
  on: () => keepMail.get() !== "off",
  set: (on: boolean) => keepMail.set(on ? "on" : "off"),
};
/** Whether opening a message loads its remote images ("always", the default) or waits to be asked ("ask"). */
export const imagePreference = stored<"always" | "ask">("flaremail:images");
/** This browser's choice, or the deployment's default (kept in this browser by lib/display). */
export const showImagesByDefault = () => {
  const own = imagePreference.get();
  if (own) return own !== "ask";
  try {
    return (JSON.parse(localStorage.getItem("flaremail:defaults") ?? "{}") as { show_images?: boolean }).show_images !== false;
  } catch {
    return true;
  }
};
/** Senders whose remote images this browser always shows, when images otherwise wait to be asked. */
export const trustedImageSenders = {
  list(): string[] {
    try {
      return JSON.parse(localStorage.getItem("flaremail:image-senders") ?? "[]") as string[];
    } catch {
      return [];
    }
  },
  clear() {
    try {
      localStorage.removeItem("flaremail:image-senders");
    } catch {
      // Optional.
    }
  },
  has(address: string): boolean {
    try {
      const list = JSON.parse(localStorage.getItem("flaremail:image-senders") ?? "[]") as string[];
      return list.includes(address.toLowerCase());
    } catch {
      return false;
    }
  },
  add(address: string) {
    try {
      const list = JSON.parse(localStorage.getItem("flaremail:image-senders") ?? "[]") as string[];
      if (!list.includes(address.toLowerCase())) list.push(address.toLowerCase());
      localStorage.setItem("flaremail:image-senders", JSON.stringify(list.slice(-500)));
    } catch {
      // Optional.
    }
  },
};

/** How the keys start that remember how far a file's import got (lib/fileImport.ts); the file's name is in them. */
export const IMPORT_PLACE_PREFIX = "flaremail.import.";

/** What this browser keeps about the person rather than the device: the senders they trust, and the mailbox they last opened. */
const PERSONAL_KEYS = ["flaremail:image-senders", "flaremail:last-mailbox"];
/** Whose those are: the tag the inbox's page names its person by (lib/persist.ts). */
const PERSON_KEY = "flaremail:person";

/**
 * Removes what this browser keeps about the person, so the next one to sign in here inherits
 * none of it. How the inbox looks (theme, density, reading pane) is the device's, and stays.
 */
export function forgetPerson(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key !== null && (PERSONAL_KEYS.includes(key) || key.startsWith(IMPORT_PLACE_PREFIX))) keys.push(key);
    }
    for (const key of [...keys, PERSON_KEY]) localStorage.removeItem(key);
  } catch {
    // Storage can be unavailable; then nothing was kept either.
  }
}

/**
 * Notes that what is kept from now on is `tag`'s, first removing what was kept for someone else:
 * a person who did not sign out before the next one signed in. What an earlier release kept,
 * without saying whose, stays with the person who opens the inbox first.
 */
export function keepFor(tag: string): void {
  try {
    const owner = localStorage.getItem(PERSON_KEY);
    if (owner !== null && owner !== tag) forgetPerson();
    localStorage.setItem(PERSON_KEY, tag);
  } catch {
    // Optional, as the preferences are.
  }
}
