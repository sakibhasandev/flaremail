// Endpoints: the proxy for mail apps.

import type { RouteDoc } from "./types";

export const PROXY_ROUTES: readonly RouteDoc[] = [
  {
    method: "GET",
    path: "/v1/proxy",
    tag: "Mail apps",
    summary: "Get the proxy's settings",
    description:
      "The proxy's hostname and server addresses, the API address it uses, and the command that installs it. Asked on an API hostname, `api_url` is that hostname, and flaremail remembers it for the install command.",
    access: "owner",
    response: { type: "ProxySettings" },
  },
  {
    method: "GET",
    path: "/v1/proxy/hostname-check",
    tag: "Mail apps",
    summary: "Check a name for the proxy",
    description:
      "Whether the name can point at the server, and which DNS records that would replace. Changes nothing. The name must be under one of your zones, such as `mail.example.com`.",
    access: "owner",
    query: [
      { name: "hostname", type: "string", required: true, description: "The proxy's name, such as `mail.example.com`." },
      { name: "ipv4", type: "string", description: "The server's public IPv4 address." },
      { name: "ipv6", type: "string", description: "The server's public IPv6 address, if it has one." },
    ],
    response: { type: "ProxyHostnameCheck" },
  },
  {
    method: "PUT",
    path: "/v1/proxy",
    tag: "Mail apps",
    summary: "Point the proxy's name at a server",
    description:
      "Points `hostname` at the server with DNS-only A (and AAAA) records through `FLAREMAIL_CF_API_TOKEN`, replacing other records of those types on that name, and removes the records it made for a previous name. `400` with the problems the hostname check finds.",
    access: "owner",
    body: { type: "ProxyServerRequest" },
    response: { type: "ProxySettings" },
  },
  {
    method: "POST",
    path: "/v1/proxy/test",
    tag: "Mail apps",
    summary: "Test the proxy",
    description:
      "The Worker connects to the proxy on ports 993, 995, 465 and 587 (STARTTLS) with certificate checks, looks the name up in public DNS, and tries a login meant to fail, which the proxy can only refuse after reaching this API. Takes up to about 40 seconds the first time, while the proxy gets its certificate. `400` until a name is set.",
    access: "owner",
    response: { type: "ProxyTestResult" },
  },
  {
    method: "GET",
    path: "/v1/proxy/update",
    tag: "Mail apps",
    summary: "Get the proxy's version and update status",
    description:
      "The version the proxy says it runs (read from `http://<proxy hostname>/flaremail-proxy/version`), this deployment's version, and where an update the owner asked for stands. `400` until a name is set.",
    access: "owner",
    response: { type: "ProxyUpdateStatus" },
  },
  {
    method: "POST",
    path: "/v1/proxy/update",
    tag: "Mail apps",
    summary: "Update the proxy",
    description:
      "Asks the updater on the proxy's server to update the proxy to this deployment's version. The updater asks once a minute, so the update starts within about a minute and takes a minute or two. `400` until a name is set, or when this deployment was built without the proxy's source.",
    access: "owner",
    response: { type: "ProxyUpdateStatus" },
  },

];
