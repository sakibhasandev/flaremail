// Endpoints: who the credential is, and deployment-wide defaults.

import type { RouteDoc } from "./types";

export const ACCOUNT_ROUTES: readonly RouteDoc[] = [
  {
    method: "GET",
    path: "/v1/me",
    tag: "Account",
    summary: "Who am I",
    description: "The credential's kind, its user, the mailboxes it can open, and whether it can administer anything.",
    access: "any",
    response: { type: "Me" },
  },
  {
    method: "POST",
    path: "/v1/sessions",
    tag: "Account",
    summary: "Exchange an app password for a proxy token",
    description:
      "API hostname only. Exchanges an address and an app password for a proxy token (`fmp_…`) that opens that one mailbox for 10 minutes. This is how the mail proxy signs mail apps in. Failed attempts are throttled: `429` after 10 failures for one address from one client or 30 from one client, in 15 minutes. After 100 failures for one address, further wrong passwords get `429` too, but the right one still signs in.",
    access: "none",
    body: { type: "SessionRequest" },
    response: { type: "SessionResponse" },
  },
  {
    method: "GET",
    path: "/v1/setup",
    tag: "Account",
    summary: "Configuration status",
    description:
      "Which configuration is in place: the web inbox's hostname, Cloudflare Access, the owner, the Cloudflare API token, the proxy's hostname, and how many domains, mailboxes and users there are.",
    access: "owner",
    response: { type: "SetupStatus" },
  },
  {
    method: "GET",
    path: "/v1/defaults",
    tag: "Account",
    summary: "Get the deployment's defaults",
    description:
      "How the web inbox starts out for people who have not chosen for themselves (theme, background, density, reading pane, inbox type and tabs, images), and what new mailboxes get (quota, daily send limit, AI features). Also in `Me.defaults`.",
    access: "any",
    response: { type: "DeploymentDefaults" },
  },
  {
    method: "PUT",
    path: "/v1/defaults",
    tag: "Account",
    summary: "Change the deployment's defaults",
    description:
      "Send only the fields to change; the others keep their values. Returns the whole set. The mailbox quota, daily send limit (1 to 100,000) and AI features (`mailbox_ai`, where features left out keep their value) apply to mailboxes created afterwards.",
    access: "owner",
    body: { type: "DeploymentDefaults", description: "Any of the fields." },
    response: { type: "DeploymentDefaults" },
  },

];
