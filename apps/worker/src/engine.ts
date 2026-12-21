// flaremail's entry points, whatever runs it. A platform (platform/index.ts) calls them when
// something happens: the Cloudflare Worker from its fetch, email, queue and scheduled handlers
// (index.ts); a server of one's own would from its HTTP server, its mail server, its job runner
// and a daily timer.

import { app } from "./http/app";
import { sendInstallCount } from "./install-count";
import { applyDeliveryReport } from "./mail/delivery";
import { handleEmail } from "./mail/receive";
import type { DeliveryReport, IncomingEmail, JobMessage, Platform } from "./platform";
import { handleEventsBatch, type EventsMessage } from "./queues/events";
import { sweep } from "./queues/sweep";
import { checkForUpdates } from "./updates";

/** Keeps the process alive for work that goes on after the response is sent. */
interface RequestContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

/** Answers an HTTP request: the web inbox, the API, the MCP server and setup. */
export function handleRequest(request: Request, env: Platform, ctx: RequestContext): Response | Promise<Response> {
  return app.fetch(request, env, ctx as Parameters<typeof app.fetch>[2]);
}

/** Takes in a message for one recipient. When it throws, the sending server should be told to try again later. */
export function receiveEmail(message: IncomingEmail, env: Platform): Promise<void> {
  return handleEmail(message, env);
}

/** Runs queued jobs (Platform.jobs), and acknowledges each or asks for it again later. */
export function handleJobs(jobs: readonly JobMessage<EventsMessage>[], env: Platform): Promise<void> {
  return handleEventsBatch({ messages: jobs }, env);
}

/** Records what became of a sent message: a delivery, a bounce or a complaint. */
export function handleDeliveryReport(report: DeliveryReport, env: Platform): Promise<void> {
  return applyDeliveryReport(env, report);
}

/** Starts the day's maintenance. Each promise settles when its part is done. */
export function dailyTasks(env: Platform): Promise<unknown>[] {
  return [
    sweep(env).then((r) => console.log("sweep", JSON.stringify(r))),
    // Reads the latest flaremail release from GitHub, which Admin shows (updates.ts).
    checkForUpdates(env),
    // Tells flaremail's install counter that this deployment exists, unless the owner turned it off (install-count.ts).
    sendInstallCount(env),
  ];
}
