// flaremail's own updates, and the install count.

import type { Millis } from "./common";

/** A flaremail release, as GitHub's releases feed lists it. */
export interface Release {
  /** Such as `1.2.0`, without the tag's `v`. */
  version: string;
  /** The release's page on GitHub, with its notes. */
  url: string;
  /** When the release was published, or its notes last changed. */
  published_at: Millis;
}

/** `GET /v1/updates`: which release this deployment runs, and the latest one. */
export interface UpdateStatus {
  /** The release this deployment runs, such as `1.2.0`. */
  version: string;
  /** The latest release, from the last check that reached GitHub. Null until one has. */
  latest: Release | null;
  /** Whether `latest` is newer than `version`. */
  update_available: boolean;
  /** When this deployment last read GitHub's releases feed, which it does once a day. */
  checked_at: Millis | null;
  /** Why the last check failed, or null when it worked. */
  check_error: string | null;
  /**
   * The owner's copy of flaremail on GitHub, which Workers Builds deploys: as the owner entered it, or as
   * the build found it. Null when neither says, as for a deployment made from a clone of flaremail itself.
   */
  copy: GitHubCopy | null;
  /**
   * Whether the copy has the Update flaremail workflow, `.github/workflows/update.yml`, which keeps it up
   * to date. `unknown` without a copy, or when GitHub does not show it, as for a private repository.
   */
  workflow: "found" | "missing" | "unknown";
  /** GitHub's page that adds the workflow to the copy, with the file's name and contents filled in. Null without a copy. */
  add_workflow_url: string | null;
}

/** A copy of flaremail on GitHub. */
export interface GitHubCopy {
  /** Such as `you/flaremail`. */
  repo: string;
  /** The branch Workers Builds deploys. */
  branch: string;
  url: string;
}

/** `PUT /v1/updates`. */
export interface UpdateSettings {
  /**
   * The copy's address, such as `https://github.com/you/flaremail`, `you/flaremail`, or with the branch,
   * `https://github.com/you/flaremail/tree/production`. Null forgets the one entered.
   */
  copy: string | null;
}

/**
 * `GET /v1/install-count`: whether this deployment tells flaremail's install counter that it exists. Once a
 * day, after setup, it sends `PUT <counter_url>/v1/installs/<install_id>` with `{"version": "<version>"}`, and
 * nothing else. On unless the owner turned it off.
 */
export interface InstallCountStatus {
  enabled: boolean;
  /** The counter, run by flaremail's maintainer. Its public count is at `<counter_url>/v1/count`. */
  counter_url: string;
  /** This deployment's random ID, made at the first send. Null before it, and after counting is turned off. */
  install_id: string | null;
  /** The release sent with it: the one this deployment runs. */
  version: string;
  /** When it was last sent. */
  sent_at: Millis | null;
  /** Why the last send failed, or null when it worked. */
  send_error: string | null;
}

/** `PUT /v1/install-count`. */
export interface InstallCountSettings {
  /** False stops sending and asks the counter to delete this install; true sends again, under a new ID. */
  enabled: boolean;
}
