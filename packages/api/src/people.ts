// People, app passwords, API keys and sessions.

import type { Id, Millis } from "./common";
import type { Mailbox } from "./domains";
import type { DeploymentDefaults } from "./setup";

export type Role = "owner" | "domain_admin" | "member";

export type Permission = "read" | "send" | "manage";

export type ScopeType = "deployment" | "domain" | "mailbox";

/**
 * `setup` is the browser that is setting up a new deployment: it proved that it is the owner by
 * giving the Cloudflare API token set as the Worker's FLAREMAIL_CF_API_TOKEN secret, and acts as the owner
 * until setup is finished.
 */
export type CredentialType = "access" | "api_key" | "proxy" | "setup";

export interface User {
  id: Id;
  email: string;
  role: Role;
  mailbox_ids: Id[];
  /** Domains this user administers. Only meaningful for `domain_admin`. */
  domain_ids: Id[];
  created_at: Millis;
  last_sign_in_at: Millis | null;
  /** True when the sign-in address is on one of this deployment's domains (see design section 9). */
  sign_in_address_on_own_domain: boolean;
}

export interface CreateUserRequest {
  email: string;
  role: Role;
  mailbox_ids?: Id[];
  domain_ids?: Id[];
}

export interface UpdateUserRequest {
  role?: Role;
  mailbox_ids?: Id[];
  domain_ids?: Id[];
}

/** `GET /v1/me`: who the credential belongs to and what it can open. */
export interface Me {
  credential: CredentialType;
  user: User | null;
  /** Mailboxes this credential can open. */
  mailboxes: Mailbox[];
  /** Whether admin screens apply: owner, domain admin, or an API key with `manage`. */
  can_admin: boolean;
  is_owner: boolean;
  /** Domains this credential administers. All domains for the owner. */
  admin_domain_ids: Id[];
  permissions: Permission[];
  /** How the web inbox looks and behaves for people who have not chosen for themselves. */
  defaults: DeploymentDefaults;
  /** The proxy's hostname, which mail apps use as their server, once the owner has set it up. */
  mail_server: string | null;
  /**
   * Where programs reach the API with an API key, such as the Worker's workers.dev address.
   * Its API reference is at `{api_url}/docs/`. Null when it is not known yet.
   */
  api_url: string | null;
  /**
   * For a person signed in to the web inbox: a fingerprint of the address they signed in with,
   * the same one the inbox's page carries. The inbox keeps its copy of their mail in the browser
   * under it, and drops the copy when the two differ. Absent for API keys and proxy tokens.
   */
  person?: string;
}

export interface AppPassword {
  id: Id;
  user_id: Id;
  mailbox_id: Id;
  label: string;
  created_at: Millis;
  last_used_at: Millis | null;
}

export interface CreateAppPasswordRequest {
  mailbox_id: Id;
  label: string;
}

export interface CreateAppPasswordResponse {
  app_password: AppPassword;
  /** Shown once. Formatted as four groups of four characters. */
  password: string;
}

/**
 * What a key is for. `api`: the HTTP API under `/v1`. `mcp`: an AI agent, such as Claude, at the
 * MCP server (`{api_url}/mcp`), and nowhere else. An `mcp` key opens one mailbox, always with
 * `read`; only the owner, or an administrator of every domain the mailbox has an address on,
 * can make one, and it stops working when its maker no longer administers the mailbox.
 */
export type ApiKeyKind = "api" | "mcp";
export const API_KEY_KINDS: readonly ApiKeyKind[] = ["api", "mcp"];

/** Where AI agents connect, on the API hostname: `{api_url}/mcp`. */
export const MCP_PATH = "/mcp";

export interface ApiKey {
  id: Id;
  label: string;
  kind: ApiKeyKind;
  scope_type: ScopeType;
  /** Null for `deployment` scope. */
  scope_id: Id | null;
  permissions: Permission[];
  created_by: Id | null;
  created_at: Millis;
  last_used_at: Millis | null;
}

export interface CreateApiKeyRequest {
  label: string;
  /** `api` unless given. An `mcp` key needs `scope_type` `mailbox` and the `read` permission. */
  kind?: ApiKeyKind;
  scope_type: ScopeType;
  scope_id?: Id | null;
  permissions: Permission[];
}

/**
 * `GET …/agents`: an AI agent an admin connected to the mailbox, with an `mcp` key. Every
 * person who can open the mailbox sees them, since their mail goes to the agent.
 */
export interface ConnectedAgent {
  /** The key's ID (`key_…`). */
  id: Id;
  label: string;
  /** `read` lets it search and read mail; `manage`, mark, move and draft; `send`, send. */
  permissions: Permission[];
  /** The email address of the admin who connected it, or null when they are gone. */
  connected_by: string | null;
  created_at: Millis;
  last_used_at: Millis | null;
}

export interface CreateApiKeyResponse {
  api_key: ApiKey;
  /** Shown once. Send it as `Authorization: Bearer <key>` on the API hostname. */
  key: string;
}

/** `POST /v1/sessions`: the proxy exchanges an app password for a short-lived token. */
export interface SessionRequest {
  /** The full email address the mail app logs in with. */
  address: string;
  password: string;
  /** The mail app's IP address, used for login throttling. */
  client_ip?: string;
  protocol?: "imap" | "pop3" | "smtp";
}

export interface SessionResponse {
  token: string;
  expires_at: Millis;
  mailbox: Mailbox;
  /** The login address, normalized. */
  address: string;
}
