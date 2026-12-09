// The flaremail release this deployment runs: "version" in the root
// package.json, which `pnpm release` sets when it tags a release
// (scripts/release.mjs). The bundle takes it in at build time.

import { version } from "../../../package.json";

export const VERSION: string = version;
