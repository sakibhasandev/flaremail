// Preferences kept in this browser only.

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
