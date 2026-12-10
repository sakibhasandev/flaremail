// The flaremail Worker.

import type { AppEnv } from "./env";
import { app } from "./http/app";
import { handleEmail } from "./mail/receive";
import { handleEventsBatch, type EventsMessage } from "./queues/events";
import { handleSendingEventsBatch } from "./queues/sending-events";
import { sweep } from "./queues/sweep";
import { checkForUpdates } from "./updates";
import { sendInstallCount } from "./install-count";

export { Mailbox } from "./mailbox/mailbox";
export { MailImport } from "./import/job";

export default {
  fetch(request, env, ctx) {
    return app.fetch(request, env, ctx);
  },

  async email(message, env) {
    await handleEmail(message, env);
  },

  async queue(batch, env) {
    if (batch.queue === "flaremail-email-events") {
      await handleSendingEventsBatch(batch, env);
    } else {
      await handleEventsBatch(batch as MessageBatch<EventsMessage>, env);
    }
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(sweep(env).then((r) => console.log("sweep", JSON.stringify(r))));
    // Reads the latest flaremail release from GitHub, which Admin shows (updates.ts).
    ctx.waitUntil(checkForUpdates(env));
    // Tells flaremail's install counter that this deployment exists, unless the owner turned it off (install-count.ts).
    ctx.waitUntil(sendInstallCount(env));
  },
} satisfies ExportedHandler<AppEnv, unknown>;
