// First-run setup, and the defaults it sets for the deployment.

import type { MailboxAiSettings } from "./ai";
import type { Category } from "./folders";
import type { User } from "./people";

/** `GET /v1/setup`: configuration checks for the admin screen. Owner only. */
export interface SetupStatus {
  web_hostname: string | null;
  access: {
    team_domain: string | null;
    audience_set: boolean;
    /** flaremail keeps the Access policy's list of people in step with its own. */
    managed_policy: boolean;
  };
  owner_email: string | null;
  cloudflare_api: {
    token_set: boolean;
    account_id: string | null;
  };
  /** How raw MIME is sent: one REST call for all recipients, or one binding call per recipient. */
  raw_send_mode: "rest" | "binding";
  /** The proxy's hostname, once set up. */
  mail_server: string | null;
  domain_count: number;
  mailbox_count: number;
  user_count: number;
}

/**
 * `GET`, `PUT /v1/defaults`: how the web inbox looks and behaves for everyone who has not chosen
 * for themselves in their browser, and what new mailboxes get. Only the owner can change them.
 */
export interface DeploymentDefaults {
  theme: "light" | "dark";
  /** A background from the web inbox's list, by ID, or null for none. With one, `theme` is its text background. */
  background: string | null;
  density: "default" | "comfortable" | "compact";
  reading_pane: "none" | "vertical" | "horizontal";
  inbox_type: "default" | "unread" | "starred";
  /** Categories with their own inbox tab. */
  inbox_tabs: Category[];
  /** Whether opening a message loads its remote images, or waits to be asked. */
  show_images: boolean;
  /** For new mailboxes. Null means no quota. */
  mailbox_quota_bytes: number | null;
  mailbox_daily_send_limit: number;
  /** The AI features new mailboxes start with. Changing it leaves existing mailboxes as they are. */
  mailbox_ai: MailboxAiSettings;
}

export const DEFAULT_DEPLOYMENT_DEFAULTS: DeploymentDefaults = {
  theme: "dark",
  background: null,
  density: "default",
  reading_pane: "none",
  inbox_type: "default",
  inbox_tabs: ["promotions", "social", "updates"],
  show_images: true,
  mailbox_quota_bytes: null,
  mailbox_daily_send_limit: 500,
  mailbox_ai: {
    spam_filter: false,
    smart_tabs: false,
    key_details: false,
    summaries: false,
    writing_help: false,
    semantic_search: false,
    assistant: false,
  },
};

/**
 * `GET /v1/onboarding`: where setting up a new deployment stands. Open to anyone on any
 * hostname but the web inbox's; `setup` is filled in only for the browser that connected.
 */
export interface OnboardingStatus {
  complete: boolean;
  /** The FLAREMAIL_CF_API_TOKEN secret is set. Onboarding needs it. */
  token_set: boolean;
  /** This browser has a setup session. */
  connected: boolean;
  setup: OnboardingSetup | null;
  /** After setup, the web inbox's address. */
  web_url: string | null;
}

export interface OnboardingSetup {
  account: { id: string; name: string };
  worker_name: string;
  /** The hostname this page was opened on. It keeps serving the API after setup, for mail apps and other applications. */
  api_hostname: string;
  /** OWNER_EMAIL, when it is set on the Worker. */
  owner_email_hint: string | null;
  owner: User | null;
  /** The account's Zero Trust organization, which signs people in to the web inbox. Null until it has one. */
  zero_trust: { team_domain: string; name: string } | null;
  /** What the token was able to reach. A failed check names the permission to add. */
  token_checks: TokenCheck[];
  sign_in: {
    web_hostname: string | null;
    team_domain: string | null;
    audience_set: boolean;
    /** Set by Worker variables, which onboarding cannot change. */
    from_vars: boolean;
  };
}

export interface TokenCheck {
  area: "zones" | "workers" | "access" | "queues";
  ok: boolean;
  /** What failed, and the permission that fixes it. */
  detail: string | null;
}

/**
 * `POST /v1/onboarding/session`: prove that this browser belongs to the person who deployed, by
 * giving the API token they set as the FLAREMAIL_CF_API_TOKEN secret. It is compared, not stored.
 */
export interface OnboardingSessionRequest {
  token: string;
}

/** `GET /v1/onboarding/domain-check?name=`: whether a domain can be set up, before anything changes. */
export interface DomainCheck {
  name: string;
  zone_name: string | null;
  /** Problems that stop setup until they are fixed. */
  problems: string[];
  /** Things setup will change that the owner should know about. */
  warnings: string[];
  /** Already a flaremail domain. */
  added: boolean;
}

/** `GET /v1/onboarding/hostname-check?hostname=`: whether the web inbox can be served at a hostname, before anything changes. */
export interface HostnameCheck {
  hostname: string;
  /** The zone in this account that the hostname is in, once found. */
  zone_name: string | null;
  zone_id: string | null;
  /** Problems that stop the change until they are fixed. */
  problems: string[];
  /** Already a Custom Domain of this Worker. */
  attached: boolean;
}

/** `POST /v1/onboarding/team`: create the account's Zero Trust organization. */
export interface CreateTeamRequest {
  /** Becomes `<name>.cloudflareaccess.com`. */
  name: string;
}

/** `POST /v1/onboarding/web-address`: serve the web inbox on a hostname in one of the account's zones. */
export interface WebAddressRequest {
  hostname: string;
}

/**
 * `POST /v1/onboarding/access`: protect the web inbox with Cloudflare Access. With no body
 * fields, flaremail creates the Access application and its policy; or give the values of an
 * application you made yourself.
 */
export interface AccessSetupRequest {
  team_domain?: string;
  aud?: string;
}

export interface OnboardingStepResult {
  done: boolean;
  detail: string | null;
}

/** `POST /v1/onboarding/finish` */
export interface OnboardingFinishResponse {
  web_url: string;
}
