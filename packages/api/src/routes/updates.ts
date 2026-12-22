// Endpoints: updates and the install count.

import type { RouteDoc } from "./types";

export const UPDATE_ROUTES: readonly RouteDoc[] = [
  // ---------------------------------------------------------------- updates
  {
    method: "GET",
    path: "/v1/updates",
    tag: "Updates",
    summary: "Get the version and the latest release",
    description:
      "The release this deployment runs, and the latest flaremail release, from the releases feed of flaremail's GitHub repository. The deployment reads it once a day and sends nothing about itself; when the last check is more than a day old (an hour, after a failed one), this reads it again first, waiting up to 5 seconds.",
    access: "owner",
    response: { type: "UpdateStatus" },
  },
  {
    method: "PUT",
    path: "/v1/updates",
    tag: "Updates",
    summary: "Set the copy on GitHub",
    description:
      "Sets which copy of flaremail on GitHub this deployment is built from, for when the build could not tell, then checks again whether it has the Update flaremail workflow. `400` for an address that is not a GitHub repository.",
    access: "owner",
    body: { type: "UpdateSettings" },
    response: { type: "UpdateStatus" },
  },
  {
    method: "POST",
    path: "/v1/updates/check",
    tag: "Updates",
    summary: "Check again",
    description:
      "Reads the latest release and looks for the Update flaremail workflow in the copy now, rather than waiting for the daily check. For after the owner adds the workflow.",
    access: "owner",
    response: { type: "UpdateStatus" },
  },

  // ---------------------------------------------------------------- install count
  {
    method: "GET",
    path: "/v1/install-count",
    tag: "Updates",
    summary: "Get the install count setting",
    description:
      "Whether this deployment tells flaremail's install counter that it exists, and what it sends. Once a day, after setup, it sends a random ID made for the purpose and the version it runs, nothing else. On unless the owner turned it off.",
    access: "owner",
    response: { type: "InstallCountStatus" },
  },
  {
    method: "PUT",
    path: "/v1/install-count",
    tag: "Updates",
    summary: "Turn the install count on or off",
    description:
      "`false` stops sending and asks the counter to delete this install. `true` sends at once, under a new ID, when setup is finished.",
    access: "owner",
    body: { type: "InstallCountSettings" },
    response: { type: "InstallCountStatus" },
  },

];
