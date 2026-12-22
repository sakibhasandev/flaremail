// Endpoints: first-run setup, used only by the web inbox's setup pages.

import type { RouteDoc } from "./types";

export const SETUP_ROUTES: readonly RouteDoc[] = [
  {
    method: "GET",
    path: "/v1/onboarding",
    tag: "Setup",
    summary: "Setup status",
    description:
      "Whether setup is done, whether the `FLAREMAIL_CF_API_TOKEN` secret is set, and, for a browser with a setup session, `setup`: the account, the Zero Trust team, and what the token can reach. After setup, `web_url` is the web inbox's address.",
    access: "none",
    response: { type: "OnboardingStatus" },
    internal: true,
  },
  {
    method: "POST",
    path: "/v1/onboarding/session",
    tag: "Setup",
    summary: "Start a setup session",
    description:
      "`token` is the API token the Worker was deployed with, compared with `FLAREMAIL_CF_API_TOKEN` and never stored. Sets an `HttpOnly`, `SameSite=Strict` cookie for 24 hours that acts as the owner on this hostname until setup finishes, and cannot open mail. `403` for another token, `409` after setup, `503` when the secret is not set, `429` after 10 wrong tokens from one client IP or 100 in all, in 15 minutes.",
    access: "none",
    body: { type: "OnboardingSessionRequest" },
    response: { type: "OnboardingStatus" },
    internal: true,
  },
  {
    method: "PUT",
    path: "/v1/onboarding/owner",
    tag: "Setup",
    summary: "Set the owner",
    description:
      "The owner signs in to the web inbox with this address. Someone already added as a person becomes the owner instead of a new one.",
    access: "setup",
    body: { description: "`{ \"email\": \"you@example.com\" }`" },
    response: { type: "User" },
    internal: true,
  },
  {
    method: "GET",
    path: "/v1/onboarding/domain-check",
    tag: "Setup",
    summary: "Check a domain",
    description: "Whether a domain can receive mail here, before anything changes: problems that stop setup, and changes the owner should know about.",
    access: "setup",
    query: [{ name: "name", type: "string", required: true, description: "The domain, such as `example.com`." }],
    response: { type: "DomainCheck" },
    internal: true,
  },
  {
    method: "GET",
    path: "/v1/onboarding/hostname-check",
    tag: "Setup",
    summary: "Check a hostname for the web inbox",
    description: "Whether the web inbox can be served at a hostname in one of the account's zones, before anything changes.",
    access: "setup",
    query: [{ name: "hostname", type: "string", required: true, description: "The hostname, such as `webmail.example.com`." }],
    response: { type: "HostnameCheck" },
    internal: true,
  },
  {
    method: "POST",
    path: "/v1/onboarding/team",
    tag: "Setup",
    summary: "Create the Zero Trust team",
    description: "Creates the account's Zero Trust organization, `<name>.cloudflareaccess.com`, when it has none.",
    access: "setup",
    body: { type: "CreateTeamRequest" },
    response: { description: "`{ \"team_domain\", \"name\" }`: the organization." },
    internal: true,
  },
  {
    method: "POST",
    path: "/v1/onboarding/web-address",
    tag: "Setup",
    summary: "Set the web inbox's address",
    description:
      "Makes the hostname a Custom Domain of the Worker, and the web inbox's hostname. `400` with the problems the hostname check finds; `409` when the `WEB_HOSTNAME` variable is set on the Worker.",
    access: "setup",
    body: { type: "WebAddressRequest" },
    response: { type: "OnboardingStepResult" },
    internal: true,
  },
  {
    method: "POST",
    path: "/v1/onboarding/access",
    tag: "Setup",
    summary: "Set up Cloudflare Access",
    description:
      "With an empty body, creates the Access application on the web hostname, with a reusable policy listing flaremail's people, and turns on one-time PIN. With `team_domain` and `aud`, uses an application made by hand. `409` when `WEB_HOSTNAME` is set as a Worker variable.",
    access: "setup",
    body: { type: "AccessSetupRequest" },
    response: { type: "OnboardingStepResult" },
    internal: true,
  },
  {
    method: "POST",
    path: "/v1/onboarding/finish",
    tag: "Setup",
    summary: "Finish setup",
    description:
      "Needs an owner, a web hostname and Access (`400` otherwise). Ends setup: the cookie is cleared, and `workers.dev` serves only the API again.",
    access: "setup",
    response: { type: "OnboardingFinishResponse" },
    internal: true,
  },
];
