// The HTTP side of the Worker: the web inbox and the API under /v1.
//
// The Worker answers on two hostnames and decides by hostname which
// credential it accepts. The web hostname accepts only a person's sign-in and
// serves the web inbox; every other hostname, including workers.dev,
// accepts only API keys and proxy tokens and serves only the API.
//
// API hostnames also serve the proxy's install script and source, for the
// owner's server (proxy/install.ts), and tell the updater that the script
// leaves there whether to update (proxy/update.ts).
//
// API hostnames also serve the MCP server, where AI agents such as Claude work in one mailbox
// with an agent key (mcp/server.ts). Agent keys work there and nowhere else.
//
// Until a new deployment is set up, every hostname but the web inbox's also
// serves the onboarding page, and accepts the setup session's cookie from the
// browser that proved it belongs to the person who deployed
// (auth/setup-session.ts).

import { Hono, type Env, type Next } from "hono";
import { MCP_PATH, type ApiErrorBody } from "@flaremail/api";
import { accessAuth, bearerAuth } from "../auth/context";
import { hasSetupSession } from "../auth/setup-session";
import { getConfig, type Config } from "../config";
import { ApiError, forbidden, toApiError } from "../lib/errors";
import type { Ctx, HonoEnv } from "./util";
import { accountRoutes } from "./routes/account";
import { assistantRoutes } from "./routes/assistant";
import { addressRoutes } from "./routes/addresses";
import { contactRoutes } from "./routes/contacts";
import { domainRoutes } from "./routes/domains";
import { folderRoutes } from "./routes/folders";
import { credentialRoutes } from "./routes/credentials";
import { importRoutes } from "./routes/imports";
import { mailboxAiRoutes } from "./routes/mailbox-ai";
import { mailboxRoutes } from "./routes/mailboxes";
import { messageRoutes } from "./routes/messages";
import { sendingRoutes } from "./routes/sending";
import { userRoutes } from "./routes/users";
import { onboardingRoutes } from "./routes/onboarding";
import { pictureRoutes } from "./routes/pictures";
import { proxyRoutes } from "./routes/proxy";
import { updateRoutes } from "./routes/updates";
import { installCountRoutes } from "./routes/install-count";
import { installScript } from "../proxy/install";
import { updaterCheckIn } from "../proxy/update";
import { handleMcp, isAgentCall } from "../mcp/server";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Files every hostname serves: the brand, which setup's last page shows after the API hostname stops serving the rest. */
const BRAND_FILES = new Set(["/favicon.svg", "/flaremail-mark.png"]);

/**
 * The web inbox's policy. Messages are shown in `srcdoc` frames, which inherit
 * it, so it also limits what a message can load: remote images are allowed
 * here only so that the reader can choose to show them; each frame's own
 * policy blocks them until then.
 */
const WEB_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:",
  "font-src 'self' data: https:",
  "connect-src 'self'",
  "media-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * The API reference's policy, on API hostnames. Its "Test request" sends the
 * reader's API key, so the page may connect to this hostname only: nothing it
 * loads can reach a third party, whatever the viewer's own settings say.
 */
const DOCS_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

function isWebHost(config: Config, hostname: string): boolean {
  return Boolean(config.webHostname) && hostname === config.webHostname;
}

/** A mailbox's pages in the web inbox, such as /mbx_…/inbox and /mbx_…/settings/ai. */
const MAILBOX_PAGE = /^\/mbx_[^/]+(\/|$)/;

/**
 * Names the person Access signed in without saying who they are: a fingerprint of their address.
 * The inbox keeps the mail it saves in the browser under it (apps/web/src/lib/persist.ts), so a
 * second person who signs in on the same browser never sees the first one's.
 */
export async function personTag(email: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`flaremail-person:${email.trim().toLowerCase()}`));
  return [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The request for a file, without what lets the browser keep its own copy of a page. */
function withoutValidators(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.delete("If-None-Match");
  headers.delete("If-Modified-Since");
  return new Request(request, { headers });
}

/**
 * A file of the web inbox, with the headers every page of it gets. Given who is signed in, the
 * page names them to the inbox (see personTag). The page then differs from person to person,
 * so the browser fetches it whole each time rather than reusing a copy made for someone else.
 */
async function serveAsset(env: HonoEnv["Bindings"], url: URL, request: Request, person?: string): Promise<Response> {
  // A mailbox's pages were once under /mail/, as in /mail/mbx_…/inbox: links to them still work.
  if (url.pathname.startsWith("/mail/mbx_")) return Response.redirect(new URL(url.pathname.slice("/mail".length) + url.search, url).href, 301);
  // Every mailbox page is the inbox app's one page. Ask for the page itself: a folder's name in
  // the path (/label/City+Bank, /label/Projects%2F2026) would otherwise be redirected by the
  // assets handler to an encoding that names a different route.
  let asset = MAILBOX_PAGE.test(url.pathname) ? new Request(new URL("/", url), request) : request;
  // A browser opening the page may still hold a copy without the tag, or with another person's.
  if (person !== undefined && request.headers.get("Accept")?.includes("text/html")) asset = withoutValidators(asset);
  const res = await env.assets.fetch(asset);
  const headers = new Headers(res.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  const html = headers.get("Content-Type")?.startsWith("text/html");
  if (html) headers.set("Content-Security-Policy", WEB_CSP);
  if (html && person !== undefined && res.status === 200 && request.method === "GET") {
    const meta = `<meta name="flaremail-person" content="${await personTag(person)}" />`;
    const body = (await res.text()).replace("<head>", `<head>\n    ${meta}`);
    headers.delete("ETag");
    headers.delete("Last-Modified");
    headers.delete("Content-Length");
    headers.set("Cache-Control", "private, no-cache");
    return new Response(body, { status: res.status, headers });
  }
  return new Response(res.body, { status: res.status, headers });
}

/** The assets handler's answer to a request that carries the file's current ETag. */
function isNotModified(res: Response): boolean {
  return res.status === 304;
}

/**
 * The proxy's install script and source, for `curl … | sudo sh` on the owner's server, and
 * whether its updater should update it. Served on API hostnames without a credential: they hold
 * nothing that DNS does not already show, but when the owner last asked for an update.
 */
async function proxyFile(env: HonoEnv["Bindings"], config: Config, url: URL, method: string): Promise<Response | null> {
  if (method !== "GET" && method !== "HEAD") return null;
  if (url.pathname === "/proxy/update" && method === "GET") return updaterCheckIn(env, config.proxyHostname, url);
  if (url.pathname === "/proxy/install.sh") {
    return new Response(installScript({ hostname: config.proxyHostname, apiUrl: url.origin }), {
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  if (url.pathname === "/proxy/source.tar.gz") {
    const res = await env.assets.fetch(new Request(url, { method }));
    // A build without it would get the inbox's page from the single-page fallback.
    if (!isNotModified(res) && (!res.ok || res.headers.get("Content-Type")?.startsWith("text/html"))) {
      return errorResponse(new ApiError(404, "not_found", "This deployment was built without the proxy's source."));
    }
    return res;
  }
  return null;
}

/**
 * The API reference (apps/web/docs), at /docs/ on API hostnames without a credential: it
 * describes the API, which is the same for every deployment, and holds nothing of this one.
 * The web hostname serves it too, as one of the inbox's files.
 */
async function docsFile(env: HonoEnv["Bindings"], url: URL, request: Request): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const path = url.pathname;
  if (path === "/docs") return Response.redirect(new URL("/docs/", url).href, 301);
  const page = path === "/docs/" || path === "/docs/index.html";
  if (!page && path !== "/docs/openapi.json" && !path.startsWith("/docs/assets/")) return null;
  const res = await env.assets.fetch(request);
  // A missing file gets the inbox's page from the single-page fallback. A browser that already
  // has the file asks with its ETag and gets 304 Not Modified, which is not a missing file.
  if (!isNotModified(res) && (!res.ok || (!page && res.headers.get("Content-Type")?.startsWith("text/html")))) {
    return errorResponse(new ApiError(404, "not_found", "This deployment was built without the API reference."));
  }
  const headers = new Headers(res.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  if (page) headers.set("Content-Security-Policy", DOCS_CSP);
  return new Response(res.body, { status: res.status, headers });
}

/** Onboarding's routes that need no credential: where setup stands, and starting a setup session. */
function isOpenOnboardingRoute(method: string, pathname: string): boolean {
  return (method === "GET" && pathname === "/v1/onboarding") || (method === "POST" && pathname === "/v1/onboarding/session");
}

function errorResponse(err: ApiError): Response {
  const body: ApiErrorBody = {
    error: { code: err.code, message: err.text, ...(err.details === undefined ? {} : { details: err.details }) },
  };
  return Response.json(body, { status: err.status });
}

/** Paths of the API, which every hostname serves. */
function isApiPath(pathname: string): boolean {
  return pathname === "/v1" || pathname.startsWith("/v1/");
}

/**
 * Refuses a change, or a WebSocket upgrade, that does not come from the page itself: a cookie
 * is sent with cross-site requests.
 */
function requireSameOrigin(c: Ctx, url: URL): void {
  const upgrade = c.req.header("Upgrade")?.toLowerCase() === "websocket";
  if ((!SAFE_METHODS.has(c.req.method) || upgrade) && c.req.header("Origin") !== url.origin) {
    throw forbidden("Cross-site request refused.");
  }
}

/** The web hostname: the web inbox and the API, for the person signed in. */
async function webHostRequest(c: Ctx, next: Next, url: URL): Promise<Response | void> {
  // Refuse anything from someone who is not signed in, including static files.
  const identity = await c.env.signIn.identify(c.req.raw);
  requireSameOrigin(c, url);
  if (url.pathname === MCP_PATH) {
    return errorResponse(new ApiError(404, "not_found", "AI agents connect at /mcp on the API hostname, not on the web inbox's."));
  }
  if (!isApiPath(url.pathname)) return serveAsset(c.env, url, c.req.raw, identity.email);
  if (url.pathname === "/v1/sessions") throw forbidden("Sessions are for the API hostname.");
  if (url.pathname.startsWith("/v1/onboarding/")) throw forbidden("Setup happens on the Worker's workers.dev address.");
  c.set("auth", await accessAuth(c.env, identity.email));
  return next();
}

/** What an API hostname serves outside the API: the proxy's files, the API reference, onboarding until setup is over, and the brand. */
async function apiHostFile(c: Ctx, config: Config, url: URL): Promise<Response> {
  const file = (await proxyFile(c.env, config, url, c.req.method)) ?? (await docsFile(c.env, url, c.req.raw));
  if (file) return file;
  if (!config.setupComplete) {
    if (url.pathname === "/") return c.redirect("/onboarding", 302);
    return serveAsset(c.env, url, c.req.raw);
  }
  if (url.pathname === "/") return c.json({ name: "flaremail", api: "/v1", docs: "/docs/" });
  if (BRAND_FILES.has(url.pathname) && SAFE_METHODS.has(c.req.method)) return serveAsset(c.env, url, c.req.raw);
  return errorResponse(new ApiError(404, "not_found", "No such endpoint."));
}

/** Every other hostname: the API for bearer credentials, the MCP server, and the few routes that need no credential. */
async function apiHostRequest(c: Ctx, next: Next, config: Config, url: URL): Promise<Response | void> {
  if (url.pathname === MCP_PATH) return handleMcp(c.req.raw, c.env, c.get("call"));
  if (!isApiPath(url.pathname)) return apiHostFile(c, config, url);
  // The proxy exchanges an app password for a token here, so this one route takes no credential.
  if (url.pathname === "/v1/sessions" && c.req.method === "POST") return next();
  if (isOpenOnboardingRoute(c.req.method, url.pathname)) {
    requireSameOrigin(c, url);
    return next();
  }
  if (!config.setupComplete && (await hasSetupSession(c.env, c.req.header("Cookie")))) {
    requireSameOrigin(c, url);
    c.set("auth", { kind: "setup" });
    return next();
  }
  const auth = await bearerAuth(c.env, c.req.header("Authorization") ?? null);
  // An agent key reaches the API only through the MCP server's tools, which do less than its
  // permissions allow here (no deleting, imports or sender lists).
  if (auth.kind === "api_key" && auth.key.kind === "mcp" && !isAgentCall(c.req.raw)) {
    throw forbidden(`This key is for an AI agent, and works only at ${MCP_PATH}.`);
  }
  c.set("auth", auth);
  return next();
}

/**
 * The HTTP app. `platformRoutes` are the ones the platform adds under /v1: its part of
 * onboarding (routes/onboarding.ts), and whatever else only it has.
 */
export function createApp<E extends Env>(platformRoutes: Hono<E>): Hono<HonoEnv> {
  const app = new Hono<HonoEnv>();

  app.onError((err) => {
    const apiError = toApiError(err);
    if (apiError) return errorResponse(apiError);
    console.error(err);
    return errorResponse(new ApiError(500, "internal", "Something went wrong."));
  });

  app.notFound(() => errorResponse(new ApiError(404, "not_found", "No such endpoint.")));

  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    const config = await getConfig(c.env);
    const web = isWebHost(config, url.hostname);
    c.set("web", web);
    const call = async (request: Request): Promise<Response> => app.fetch(request, c.env, c.executionCtx);
    c.set("call", call);
    return web ? webHostRequest(c, next, url) : apiHostRequest(c, next, config, url);
  });

  app.route("/v1", accountRoutes);
  app.route("/v1", domainRoutes);
  app.route("/v1", mailboxRoutes);
  app.route("/v1", pictureRoutes);
  app.route("/v1", addressRoutes);
  app.route("/v1", userRoutes);
  app.route("/v1", credentialRoutes);
  app.route("/v1", folderRoutes);
  app.route("/v1", messageRoutes);
  app.route("/v1", sendingRoutes);
  app.route("/v1", contactRoutes);
  app.route("/v1", mailboxAiRoutes);
  app.route("/v1", assistantRoutes);
  app.route("/v1", importRoutes);
  app.route("/v1", onboardingRoutes);
  app.route("/v1", proxyRoutes);
  app.route("/v1", updateRoutes);
  app.route("/v1", installCountRoutes);
  app.route("/v1", platformRoutes);
  return app;
}
