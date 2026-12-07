// The HTTP side of the Worker: the web inbox and the API under /v1.
//
// The Worker answers on two hostnames and decides by hostname which
// credential it accepts. The web hostname accepts only the Access token and
// serves the web inbox; every other hostname, including workers.dev,
// accepts only API keys and proxy tokens and serves only the API.

import { Hono } from "hono";
import type { ApiErrorBody } from "@flaremail/api";
import { accessIdentity } from "../auth/access";
import { accessAuth, bearerAuth } from "../auth/context";
import { ApiError, forbidden, toApiError } from "../lib/errors";
import type { HonoEnv } from "./util";
import { accountRoutes } from "./routes/account";
import { adminRoutes } from "./routes/admin";
import { credentialRoutes } from "./routes/credentials";
import { importRoutes } from "./routes/imports";
import { mailRoutes } from "./routes/mail";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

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

function isWebHost(env: HonoEnv["Bindings"], hostname: string): boolean {
  return Boolean(env.WEB_HOSTNAME) && hostname === env.WEB_HOSTNAME.trim().toLowerCase();
}

function errorResponse(err: ApiError): Response {
  const body: ApiErrorBody = {
    error: { code: err.code, message: err.text, ...(err.details === undefined ? {} : { details: err.details }) },
  };
  return Response.json(body, { status: err.status });
}

export const app = new Hono<HonoEnv>();

app.onError((err) => {
  const apiError = toApiError(err);
  if (apiError) return errorResponse(apiError);
  console.error(err);
  return errorResponse(new ApiError(500, "internal", "Something went wrong."));
});

app.notFound(() => errorResponse(new ApiError(404, "not_found", "No such endpoint.")));

app.use("*", async (c, next) => {
  const url = new URL(c.req.url);
  const web = isWebHost(c.env, url.hostname);
  c.set("web", web);
  const isApi = url.pathname === "/v1" || url.pathname.startsWith("/v1/");

  if (web) {
    // Refuse anything without a valid Access token, including static files.
    const identity = await accessIdentity(c.env, c.req.raw);
    // The Access cookie is sent with cross-site requests, so changes and
    // WebSocket upgrades must come from the web inbox itself.
    const upgrade = c.req.header("Upgrade")?.toLowerCase() === "websocket";
    if (!SAFE_METHODS.has(c.req.method) || upgrade) {
      if (c.req.header("Origin") !== url.origin) throw forbidden("Cross-site request refused.");
    }
    if (!isApi) {
      // Every /mail/ path is the inbox app's one page. Ask for the page itself: a folder's name in
      // the path (/label/City+Bank, /label/Projects%2F2026) would otherwise be redirected by the
      // assets handler to an encoding that names a different route.
      const asset = url.pathname.startsWith("/mail/") ? new Request(new URL("/", url), c.req.raw) : c.req.raw;
      const res = await c.env.ASSETS.fetch(asset);
      const headers = new Headers(res.headers);
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("X-Frame-Options", "DENY");
      if (headers.get("Content-Type")?.startsWith("text/html")) headers.set("Content-Security-Policy", WEB_CSP);
      return new Response(res.body, { status: res.status, headers });
    }
    if (url.pathname === "/v1/sessions") throw forbidden("Sessions are for the API hostname.");
    c.set("auth", await accessAuth(c.env, identity.email));
    return next();
  }

  if (!isApi) {
    if (url.pathname === "/") return c.json({ name: "flaremail", api: "/v1" });
    return errorResponse(new ApiError(404, "not_found", "No such endpoint."));
  }
  // The proxy exchanges an app password for a token here, so this one route takes no credential.
  if (url.pathname === "/v1/sessions" && c.req.method === "POST") return next();
  c.set("auth", await bearerAuth(c.env, c.req.header("Authorization") ?? null));
  return next();
});

app.route("/v1", accountRoutes);
app.route("/v1", adminRoutes);
app.route("/v1", credentialRoutes);
app.route("/v1", mailRoutes);
app.route("/v1", importRoutes);
