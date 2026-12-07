// `pnpm dev:setup`: tries setup (onboarding) on your own machine, from the
// start, without a Cloudflare account. It builds the web inbox, starts a fresh
// local Worker on http://localhost:8788 with its own empty database, and points
// it at a stand-in for the Cloudflare API (scripts/dev-cloudflare.mjs), which
// logs what setup would change in a real account. Each run starts over.
//
// It does not touch `pnpm dev` (port 8787) or its data.

import { spawn, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PORT = 8788;
const CF_PORT = 8790;
const STATE = ".wrangler/setup-dev";
const TOKEN = "local-setup-token";
const OWNER = "owner@example.com";

const bold = (s) => (process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s);

function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

/** Starts a long-running process whose output lines get a prefix. */
function start(name, cmd, args, onLine) {
  const child = spawn(cmd, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [child.stdout, child.stderr]) {
    let rest = "";
    stream.on("data", (chunk) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        if (line.trim()) console.log(`${name} ${line}`);
        onLine?.(line);
      }
    });
  }
  child.on("exit", (code) => {
    console.log(`${name} exited (${code}).`);
    stop(code ?? 1);
  });
  return child;
}

const children = [];
function stop(code = 0) {
  for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
  process.exit(code);
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

console.log(bold("Building the web inbox…"));
run("pnpm", ["--filter", "@flaremail/web", "build"]);

console.log(bold("Starting from an empty database…"));
rmSync(`${ROOT}/${STATE}`, { recursive: true, force: true });
run("pnpm", ["exec", "wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", STATE, "-c", "wrangler.jsonc"]);

children.push(start("[cloudflare]", "node", ["scripts/dev-cloudflare.mjs", String(CF_PORT)]));

let announced = false;
children.push(
  start(
    "[worker]",
    "pnpm",
    [
      "exec", "wrangler", "dev", "-c", "wrangler.jsonc",
      "--port", String(PORT),
      "--persist-to", STATE,
      "--var", `FLAREMAIL_CF_API_TOKEN:${TOKEN}`,
      "--var", `FLAREMAIL_CF_API_URL:http://127.0.0.1:${CF_PORT}/client/v4`,
      "--var", `OWNER_EMAIL:${OWNER}`,
      "--var", `DEV_AUTH_EMAIL:${OWNER}`,
    ],
    (line) => {
      if (announced || !/Ready on/.test(line)) return;
      announced = true;
      console.log(`
${bold("Setup is ready to try.")}

  1. Open        http://localhost:${PORT}
  2. Token       ${TOKEN}
  3. Domain      flaremail.localhost (the stand-in account's only zone)
  4. You         keep ${OWNER}: the local inbox signs you in as that address
  5. Afterwards  the inbox opens at http://webmail.flaremail.localhost:${PORT}

Nothing reaches Cloudflare: the [cloudflare] lines show what setup would change.
The Mail apps step can be skipped; its test needs a real server. Ctrl-C stops.
`);
    },
  ),
);
