// Domains, mailboxes and addresses.

import type { MailboxAiSettings, UpdateMailboxAiRequest } from "./ai";
import type { Id, Millis } from "./common";

export type DomainStatus = "pending" | "active" | "error";

export interface DomainSetupStep {
  step:
    | "check_zone"
    | "enable_routing"
    | "routing_rule"
    | "remove_old_rules"
    | "enable_sending"
    | "sending_settings"
    | "event_subscription";
  status: "done" | "failed" | "skipped" | "manual";
  detail?: string;
}

export interface Domain {
  id: Id;
  name: string;
  zone_id: string | null;
  /** The zone's apex name. Equals `name` unless this is a subdomain. */
  zone_name: string | null;
  is_subdomain: boolean;
  status: DomainStatus;
  catch_all_mailbox_id: Id | null;
  setup: DomainSetupStep[];
  /** Things the owner must do by hand, such as merging an SPF record. */
  warnings: string[];
  address_count: number;
  created_at: Millis;
}

export interface CreateDomainRequest {
  name: string;
  /** `api` runs setup with the Worker's Cloudflare API token. `manual` only records the domain. */
  mode?: "api" | "manual";
  catch_all_mailbox_id?: Id | null;
}

export interface UpdateDomainRequest {
  catch_all_mailbox_id?: Id | null;
}

/** A zone that the Worker's Cloudflare API token can see, for the add-domain picker. */
export interface CloudflareZone {
  id: string;
  name: string;
  status: string;
  /** Already a flaremail domain. */
  added: boolean;
}

export type MailboxStatus = "active" | "disabled";

export interface Mailbox {
  id: Id;
  display_name: string;
  status: MailboxStatus;
  /** Null means no quota. */
  quota_bytes: number | null;
  daily_send_limit: number;
  /** Every address that points at this mailbox, as `name@domain`. */
  addresses: string[];
  /** Which AI features are on. Admins turn them on, with `PATCH /v1/mailboxes/{mailbox}`. */
  ai: MailboxAiSettings;
  /** Its picture's ID, for `GET /v1/pictures/{picture}`, or null when it has none. A new picture gets a new ID. */
  picture: Id | null;
  created_at: Millis;
}

/** The kinds of image a mailbox's picture can be. */
export const PICTURE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type PictureType = (typeof PICTURE_TYPES)[number];

/** The largest picture a mailbox can have. The web inbox makes pictures far smaller before it uploads them. */
export const MAX_PICTURE_BYTES = 1024 * 1024;

export interface MailboxUsage {
  storage_bytes: number;
  message_count: number;
  sends_today: number;
  modseq: number;
}

export interface MailboxDetail extends Mailbox {
  usage: MailboxUsage;
  user_ids: Id[];
}

export interface CreateMailboxRequest {
  display_name: string;
  /** The mailbox's first address. Its domain must already be added. */
  address: string;
  quota_bytes?: number | null;
  daily_send_limit?: number;
  /** Users who may open the mailbox. */
  user_ids?: Id[];
  /** AI features to turn on or off. Those left out come from the deployment's defaults (`mailbox_ai`). */
  ai?: UpdateMailboxAiRequest;
}

export interface UpdateMailboxRequest {
  display_name?: string;
  status?: MailboxStatus;
  quota_bytes?: number | null;
  daily_send_limit?: number;
  user_ids?: Id[];
  /** AI features to turn on or off. Those left out keep their setting. */
  ai?: UpdateMailboxAiRequest;
}

export interface Address {
  id: Id;
  /** `name@domain` */
  address: string;
  local_part: string;
  domain_id: Id;
  domain: string;
  mailbox_ids: Id[];
  /** Set for addresses on a subdomain, which need their own routing rule. */
  routing_rule_id: string | null;
  created_at: Millis;
}

export interface CreateAddressRequest {
  address: string;
  mailbox_ids: Id[];
}

export interface UpdateAddressRequest {
  mailbox_ids: Id[];
}
