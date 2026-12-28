// Raw MIME, as mail apps send it, goes out in one REST call when there is an API token. A token
// the API turns away (expired, rolled, or without Email Sending: Edit) must not stop that mail:
// it goes through the binding, which needs no token, as it does without one.

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { env } from "cloudflare:workers";
import type { Bindings } from "../src/cloudflare/bindings";
import { emailSending } from "../src/cloudflare/email";
import { cloudflarePlatform } from "../src/cloudflare/platform";
import { cfError, mime, stubCloudflare, type CloudflareCall } from "./helpers";

const recipients = ["a@sender.test", "b@sender.test"];
const message = mime(["From: alice@example.com", "To: a@sender.test", "Subject: hello", "Message-ID: <m1@example.com>", "", "hello", ""]);

let restAnswer: () => Response;
const cloudflare: CloudflareCall[] = [];
stubCloudflare(cloudflare, (method, path) =>
  method === "POST" && path === "/accounts/acc_1/email/sending/send_raw" ? restAnswer() : undefined,
);

/** Bindings with an API token, whose Email Sending binding records who it sent to. */
function bindings(sent: string[]): Bindings {
  const EMAIL = {
    async send(m: { to: string }) {
      sent.push(m.to);
      return { messageId: `<${m.to}@cf.test>` };
    },
  };
  return { ...(env as unknown as Bindings), FLAREMAIL_CF_API_TOKEN: "token", CF_ACCOUNT_ID: "acc_1", EMAIL } as unknown as Bindings;
}

const restCalls = () => cloudflare.filter((c) => c.path.endsWith("/send_raw"));

// Only this spy is restored: restoring every mock would undo the Cloudflare API's stand-in.
let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
  cloudflare.length = 0;
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
});

describe("raw MIME with an API token the API refuses", () => {
  for (const [status, error] of [
    [401, { code: 1000, message: "Invalid API Token" }],
    [403, { code: 10000, message: "Authentication error" }],
  ] as const) {
    it(`goes through the binding after a ${status}, and says so once`, async () => {
      restAnswer = () => cfError(status, error);
      const sent: string[] = [];
      const result = await emailSending(cloudflarePlatform(bindings(sent))).sendMime({ from: "alice@example.com", recipients, mime: message });
      expect(restCalls()).toHaveLength(1);
      expect(sent).toEqual(recipients);
      expect(result).toEqual({ ids: ["<a@sender.test@cf.test>", "<b@sender.test@cf.test>"], dropped: [], failed: [] });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("refused FLAREMAIL_CF_API_TOKEN"), expect.anything());
    });
  }

  it("still fails when Email Sending itself refuses the message, with no second try", async () => {
    const sent: string[] = [];
    const platform = cloudflarePlatform(bindings(sent));
    // Email Sending's own refusal, though it comes with a 403.
    restAnswer = () => cfError(403, { message: "E_SENDER_NOT_VERIFIED: the sender is not verified" });
    await expect(emailSending(platform).sendMime({ from: "alice@example.com", recipients, mime: message })).rejects.toMatchObject({
      code: "sender_not_allowed",
    });
    // Anything else that goes wrong.
    restAnswer = () => cfError(500, { message: "Internal error" });
    await expect(emailSending(platform).sendMime({ from: "alice@example.com", recipients, mime: message })).rejects.toMatchObject({
      code: "sending_failed",
    });
    expect(restCalls()).toHaveLength(2);
    expect(sent).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
