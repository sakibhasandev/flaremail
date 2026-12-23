// Raw messages and mailboxes' pictures in R2.

import type { FileStore } from "@flaremail/core/platform";
import type { Bindings } from "./bindings";

/** The most keys R2 deletes in one call. */
const DELETE_BATCH = 1000;

export function r2Files(bindings: Bindings): FileStore {
  return {
    async put(key, bytes, contentType) {
      await bindings.MESSAGES.put(key, bytes, { httpMetadata: { contentType } });
    },
    get: (key, range) => bindings.MESSAGES.get(key, range ? { range } : undefined),
    async delete(keys) {
      const all = typeof keys === "string" ? [keys] : keys;
      for (let i = 0; i < all.length; i += DELETE_BATCH) await bindings.MESSAGES.delete(all.slice(i, i + DELETE_BATCH));
    },
    async list(opts) {
      const page = await bindings.MESSAGES.list(opts);
      return { files: page.objects, cursor: page.truncated ? page.cursor : undefined };
    },
  };
}
