// CF_ACCOUNT_ID, which the Deploy button asks for, is kept in D1 as well: a
// later deploy resets the variable to wrangler.jsonc's "". A deploy starts new
// isolates, so each step here forgets the cached configuration.

import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { Bindings } from "../src/cloudflare/bindings";
import { accountId } from "../src/cloudflare/api";
import { invalidateConfig } from "@flaremail/core/config";
import { cloudflarePlatform } from "../src/cloudflare/platform";

const deployedWith = (id: string): Bindings => {
  invalidateConfig();
  return { ...(env as unknown as Bindings), CF_ACCOUNT_ID: id };
};

describe("account ID", () => {
  it("keeps CF_ACCOUNT_ID after a deploy resets it, and follows a new one", async () => {
    expect(await accountId(cloudflarePlatform(deployedWith("acc_deploy")))).toBe("acc_deploy");
    expect(await accountId(cloudflarePlatform(deployedWith("")))).toBe("acc_deploy");

    expect(await accountId(cloudflarePlatform(deployedWith("acc_new")))).toBe("acc_new");
    expect(await accountId(cloudflarePlatform(deployedWith("")))).toBe("acc_new");
  });
});
