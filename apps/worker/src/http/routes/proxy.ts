// /v1/proxy: setting up the proxy for mail apps (design section 7.2), for the
// owner, during setup and afterwards. flaremail points the proxy's name at the
// owner's server through the Cloudflare API, gives the command that installs
// the proxy there, tests it the way a mail app would reach it, and asks the
// updater that the install command leaves there to update it.

import { Hono } from "hono";
import type { ProxyHostnameCheck, ProxyServerRequest, ProxySettings, ProxyTestResult, ProxyUpdateStatus } from "@flaremail/api";
import type { AppEnv } from "../../env";
import { requireOwner } from "../../auth/context";
import { getConfig, saveSettings, SETTING } from "../../config";
import { checkProxyHostname, setProxyServer, workersDevUrl } from "../../cloudflare/proxy";
import { installCommand } from "../../proxy/install";
import { testProxy } from "../../proxy/test";
import { latestProxyVersion, proxyUpdateStatus, requestProxyUpdate } from "../../proxy/update";
import { isValidDomain, normalizeDomain } from "../../lib/address";
import { badRequest } from "../../lib/errors";
import { readJson, requireString, type HonoEnv } from "../util";

export const proxyRoutes = new Hono<HonoEnv>();

function hostnameParam(raw: unknown): string {
  const hostname = normalizeDomain(requireString(raw, "hostname", 253));
  if (!isValidDomain(hostname) || hostname.split(".").length < 3) {
    throw badRequest("Use a name under one of your domains, such as mail.example.com.");
  }
  return hostname;
}

const optional = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * Where the proxy reaches the API. Asked on an API hostname (the workers.dev address, during
 * setup), it is that hostname, remembered for when the owner asks from the web inbox.
 */
async function apiUrl(env: AppEnv, requestUrl: string, web: boolean): Promise<string | null> {
  const config = await getConfig(env);
  if (!web) {
    const origin = new URL(requestUrl).origin;
    if (config.apiUrl !== origin) await saveSettings(env, { [SETTING.apiUrl]: origin });
    return origin;
  }
  return config.apiUrl ?? (config.apiToken ? await workersDevUrl(env) : null);
}

async function settings(env: AppEnv, requestUrl: string, web: boolean): Promise<ProxySettings> {
  const config = await getConfig(env);
  const api = await apiUrl(env, requestUrl, web);
  return {
    hostname: config.proxyHostname,
    ipv4: config.proxyIpv4,
    ipv6: config.proxyIpv6,
    api_url: api,
    install_command: config.proxyHostname && api ? installCommand(api) : null,
  };
}

proxyRoutes.get("/proxy", async (c) => {
  requireOwner(c.get("auth"));
  return c.json(await settings(c.env, c.req.url, c.get("web")));
});

proxyRoutes.get("/proxy/hostname-check", async (c) => {
  requireOwner(c.get("auth"));
  const hostname = hostnameParam(c.req.query("hostname"));
  const { records: _records, zone_id: _zone, ...check } = await checkProxyHostname(
    c.env,
    hostname,
    optional(c.req.query("ipv4")),
    optional(c.req.query("ipv6")),
  );
  const res: ProxyHostnameCheck = check;
  return c.json(res);
});

proxyRoutes.put("/proxy", async (c) => {
  requireOwner(c.get("auth"));
  const body = await readJson<ProxyServerRequest>(c);
  const ipv4 = optional(body.ipv4);
  if (!ipv4) throw badRequest("Enter the server's public IPv4 address.");
  await setProxyServer(c.env, { hostname: hostnameParam(body.hostname), ipv4, ipv6: optional(body.ipv6) });
  return c.json(await settings(c.env, c.req.url, c.get("web")));
});

proxyRoutes.post("/proxy/test", async (c) => {
  requireOwner(c.get("auth"));
  const hostname = await proxyHostname(c.env);
  const config = await getConfig(c.env);
  const result: ProxyTestResult = await testProxy(hostname, { ipv4: config.proxyIpv4, ipv6: config.proxyIpv6 });
  return c.json(result);
});

async function proxyHostname(env: AppEnv): Promise<string> {
  const config = await getConfig(env);
  if (!config.proxyHostname) throw badRequest("Point a name at the server first.");
  return config.proxyHostname;
}

proxyRoutes.get("/proxy/update", async (c) => {
  requireOwner(c.get("auth"));
  const res: ProxyUpdateStatus = await proxyUpdateStatus(c.env, await proxyHostname(c.env));
  return c.json(res);
});

proxyRoutes.post("/proxy/update", async (c) => {
  requireOwner(c.get("auth"));
  const hostname = await proxyHostname(c.env);
  if (!(await latestProxyVersion(c.env))) {
    throw badRequest("This deployment was built without the proxy's source, so there is nothing to update the proxy to.");
  }
  await requestProxyUpdate(c.env);
  const res: ProxyUpdateStatus = await proxyUpdateStatus(c.env, hostname);
  return c.json(res);
});
