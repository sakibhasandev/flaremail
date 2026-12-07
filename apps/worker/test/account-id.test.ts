// CF_ACCOUNT_ID, which the Deploy button asks for, is kept in D1 as well: a
// later deploy resets the variable to wrangler.jsonc's "". A deploy starts new
// isolates, so each step here forgets the cached configuration.

import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { AppEnv } from "../src/env";
import { accountId } from "../src/cloudflare/api";
import { invalidateConfig } from "../src/config";

const deployedWith = (id: string): AppEnv => {
  invalidateConfig();
  return { ...(env as unknown as AppEnv), CF_ACCOUNT_ID: id };
};

describe("account ID", () => {
  it("keeps CF_ACCOUNT_ID after a deploy resets it, and follows a new one", async () => {
    expect(await accountId(deployedWith("acc_deploy"))).toBe("acc_deploy");
    expect(await accountId(deployedWith(""))).toBe("acc_deploy");

    expect(await accountId(deployedWith("acc_new"))).toBe("acc_new");
    expect(await accountId(deployedWith(""))).toBe("acc_new");
  });
});
