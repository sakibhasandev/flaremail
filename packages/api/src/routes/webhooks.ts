// Endpoints: webhooks.

import type { RouteDoc } from "./types";

export const WEBHOOK_ROUTES: readonly RouteDoc[] = [
  {
    method: "GET",
    path: "/v1/webhooks",
    tag: "Webhooks",
    summary: "List webhooks",
    description:
      "For people signed in to the web inbox, who see the webhooks they registered, and API keys with `manage`, which see those with exactly their own scope; the owner and deployment-wide keys see all. Proxy tokens get `403`. In one page.",
    access: "manage",
    response: { type: "Page<Webhook>" },
  },
  {
    method: "POST",
    path: "/v1/webhooks",
    tag: "Webhooks",
    summary: "Register a webhook",
    description: [
      "For people signed in to the web inbox and API keys with `manage`, with the scope rules of API keys. An API key registers webhooks only within its own scope, and needs `read` too for the `message.*` events, which carry senders, recipients and subjects. URLs must use `https` (`http` only for `localhost`). The signing secret is shown once, in this response.",
      "",
      "flaremail `POST`s a `WebhookEvent` with the headers `Flaremail-Event`, `Flaremail-Delivery` (the same on retries) and `Flaremail-Signature: t=<unix seconds>,v1=<hex>`, where `v1` is the HMAC-SHA256 of `<t>.<raw body>` with the signing secret. Answer with a `2xx` within 10 seconds; anything else is retried with backoff (30 seconds, doubling, at most an hour apart), up to 8 times. A webhook stops firing when the person who registered it, or made the API key that did, loses the access its scope stands for.",
    ].join("\n"),
    access: "manage",
    body: { type: "CreateWebhookRequest" },
    response: { type: "CreateWebhookResponse", status: 201 },
  },
  {
    method: "DELETE",
    path: "/v1/webhooks/:id",
    tag: "Webhooks",
    summary: "Delete a webhook",
    description: "For the same callers as listing webhooks. `404` for a webhook the caller cannot see.",
    access: "manage",
    params: { id: "A webhook ID (`whk_…`)." },
  },

];
