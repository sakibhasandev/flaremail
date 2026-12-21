// The flaremail Worker: hands what Cloudflare calls it with to flaremail's entry points
// (@flaremail/core/engine), with Cloudflare's services as the platform (cloudflare/platform.ts).

import { dailyTasks, handleJobs, receiveEmail } from "@flaremail/core/engine";
import type { EventsMessage } from "@flaremail/core/queues/events";
import { app } from "./cloudflare/app";
import type { Bindings } from "./cloudflare/bindings";
import { cloudflarePlatform } from "./cloudflare/platform";
import { handleSendingEventsBatch } from "./cloudflare/sending-events";

export { MailboxObject as Mailbox, MailImportObject as MailImport } from "./cloudflare/objects";

export default {
  fetch(request, env, ctx) {
    return app.fetch(request, cloudflarePlatform(env), ctx);
  },

  /** Email Routing calls this once for each recipient. */
  async email(message, env) {
    const { from, to, raw } = message;
    await receiveEmail({ from, to, raw, reject: (reason) => message.setReject(reason) }, cloudflarePlatform(env));
  },

  async queue(batch, env) {
    if (batch.queue === "flaremail-email-events") {
      await handleSendingEventsBatch(batch, cloudflarePlatform(env));
    } else {
      await handleJobs((batch as MessageBatch<EventsMessage>).messages, cloudflarePlatform(env));
    }
  },

  async scheduled(_controller, env, ctx) {
    for (const task of dailyTasks(cloudflarePlatform(env))) ctx.waitUntil(task);
  },
} satisfies ExportedHandler<Bindings, unknown>;
