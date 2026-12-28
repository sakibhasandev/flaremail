// The flaremail Worker: hands what Cloudflare calls it with to flaremail's entry points
// (@flaremail/core/engine), with Cloudflare's services as the platform (cloudflare/platform.ts).

import { dailyTasks, handleJobs, receiveEmail } from "@flaremail/core/engine";
import { app } from "./cloudflare/app";
import type { Bindings } from "./cloudflare/bindings";
import { cloudflarePlatform } from "./cloudflare/platform";
import { EMAIL_EVENTS_QUEUE, JOBS_QUEUE, sortBatch } from "./cloudflare/queues";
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
    const { jobs, sendingEvents, unknownQueue } = sortBatch(batch.queue, batch.messages);
    if (unknownQueue) {
      console.warn(
        `A batch came from the queue "${batch.queue}", which is neither ${JOBS_QUEUE} nor ${EMAIL_EVENTS_QUEUE}. Its messages were told apart by their shape: ${sendingEvents.length} from Email Sending, ${jobs.length} of flaremail's own. Give the queue the name wrangler.jsonc has for it.`,
      );
    }
    const platform = cloudflarePlatform(env);
    if (sendingEvents.length) await handleSendingEventsBatch({ messages: sendingEvents }, platform);
    if (jobs.length) await handleJobs(jobs, platform);
  },

  async scheduled(_controller, env, ctx) {
    for (const task of dailyTasks(cloudflarePlatform(env))) ctx.waitUntil(task);
  },
} satisfies ExportedHandler<Bindings, unknown>;
