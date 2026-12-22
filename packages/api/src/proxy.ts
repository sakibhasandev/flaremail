// The proxy for mail apps.

import type { Millis } from "./common";

/** The proxy's server, as `GET`, `PUT /v1/proxy` describe it. */
export interface ProxySettings {
  /** The proxy's own name, such as `mail.example.com`, once its DNS record is made. Mail apps use it as their server. */
  hostname: string | null;
  ipv4: string | null;
  ipv6: string | null;
  /** Where the proxy reaches the API: an API hostname of the Worker, such as its workers.dev address. */
  api_url: string | null;
  /** The command that installs the proxy on the server, once `hostname` and `api_url` are known. */
  install_command: string | null;
}

/** `PUT /v1/proxy`: point the proxy's name at the server, with DNS-only records. */
export interface ProxyServerRequest {
  hostname: string;
  ipv4: string;
  ipv6?: string | null;
}

/** `GET /v1/proxy/hostname-check`: whether a name can be pointed at the server, before anything changes. */
export interface ProxyHostnameCheck {
  hostname: string;
  zone_name: string | null;
  /** Stop the change. */
  problems: string[];
  /** Records the change replaces or removes. */
  warnings: string[];
}

export interface ProxyTestCheck {
  id: "dns" | "imap" | "pop3" | "smtps" | "submission" | "api";
  label: string;
  ok: boolean;
  detail: string;
}

/** `POST /v1/proxy/test`: what the Worker found when it connected to the proxy like a mail app. */
export interface ProxyTestResult {
  hostname: string;
  ok: boolean;
  checks: ProxyTestCheck[];
}

/**
 * Where updating the proxy stands:
 * - `current`: the proxy runs this deployment's version.
 * - `outdated`: it runs another version, or one that could not be read.
 * - `waiting`: the owner asked for an update, and the server's updater has not asked for it yet.
 * - `updating`: the updater has it, and is building the new version.
 * - `failed`: the updater reported that the update failed. The previous proxy keeps running.
 * - `unavailable`: this deployment was built without the proxy's source, so there is nothing to update to.
 */
export type ProxyUpdateState = "current" | "outdated" | "waiting" | "updating" | "failed" | "unavailable";

/** `GET`, `POST /v1/proxy/update`: which version of the proxy runs, and the update the owner asked for. */
export interface ProxyUpdateStatus {
  state: ProxyUpdateState;
  /** This deployment's version of the proxy, which an update installs: the start of the SHA-256 of its source. */
  latest: string | null;
  /** The version the proxy says it runs, on port 80. Null when that could not be read; `running_error` says why. */
  running: string | null;
  running_error: string | null;
  /** Whether a flaremail proxy answered at the name, or its updater has asked for updates. */
  installed: boolean;
  /**
   * When the updater on the server last asked whether to update; it asks once a minute. Null when it never
   * has: the proxy was installed before flaremail could update it, or without the install command.
   */
  checked_at: Millis | null;
  /** When the owner last asked for an update. */
  requested_at: Millis | null;
}
