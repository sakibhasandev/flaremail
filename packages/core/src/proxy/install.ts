// The script that installs the proxy for mail apps on the owner's server:
//
//   curl -fsSL https://<api hostname>/proxy/install.sh | sudo sh
//
// The Worker serves it with this deployment's values filled in. It installs
// Docker when the server has none, and installs the updater: a script, and a
// systemd service that runs it, which asks this Worker once a minute whether
// the owner pressed Update under Admin, Mail apps (proxy/update.ts). The
// updater builds the proxy's image from the source that this deployment's
// build packed (/proxy/source.tar.gz, served beside it) and starts the
// container; the install script has it do that once straight away.
//
// The updater runs nothing it downloads outside Docker: an update changes the
// proxy's image, not the server. Running the install script again is what
// changes the updater itself. The proxy's certificate is kept in a Docker
// volume throughout.

/**
 * The API's address as the server is to use it: over HTTPS, whatever the request that asked
 * came over. The script is served to anyone who asks, so one fetched with \`http://\`, as curl
 * does for an address typed without a scheme, would otherwise write that into the updater and
 * the container, and app passwords, mail and the source that root builds would cross the
 * internet in the clear. Only this machine's own address keeps plain HTTP, for development.
 */
function secureApiUrl(apiUrl: string): string {
  const url = new URL(apiUrl);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol === "http:" && !local) url.protocol = "https:";
  return url.origin;
}

/** The command the setup pages show. */
export function installCommand(apiUrl: string): string {
  return `curl -fsSL ${secureApiUrl(apiUrl)}/proxy/install.sh | sudo sh`;
}

/** Where the install script puts the updater, and the systemd service that runs it. */
const UPDATER_PATH = "/usr/local/sbin/flaremail-proxy-update";
const UPDATER_SERVICE = "flaremail-proxy-update";

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The updater. It reports to GET /proxy/update which update it last handled and how that went,
 * and is told the proxy's name and the latest update the owner asked for.
 */
export function updaterScript(givenApiUrl: string): string {
  const apiUrl = secureApiUrl(givenApiUrl);
  return `#!/bin/sh
# Updates flaremail's proxy for mail apps on this server when you press Update
# in flaremail, under Admin, Mail apps. Installed by ${apiUrl}/proxy/install.sh;
# running that again replaces this file.
#
# The ${UPDATER_SERVICE} service runs "${UPDATER_PATH} watch", which
# asks flaremail once a minute whether to update. An update downloads the
# proxy's source from flaremail, builds its Docker image here and restarts the
# container with it, keeping its certificate. Nothing outside Docker changes.
#
#   ${UPDATER_PATH} now     build and start the proxy now
#   ${UPDATER_PATH} check   update if flaremail asks to
#   ${UPDATER_PATH} watch   check once a minute
set -eu

FLAREMAIL_API_URL=${quote(apiUrl)}
IMAGE=flaremail/proxy
CONTAINER=flaremail-proxy
STATE=/var/lib/flaremail-proxy

say() { printf '==> %s\\n' "$*"; }
fail() { printf 'flaremail: %s\\n' "$*" >&2; exit 1; }

# One run at a time.
lock() {
  mkdir -p "$STATE"
  command -v flock >/dev/null 2>&1 || return 0
  exec 9>"$STATE/lock"
  flock -n 9
}

# Tells flaremail which update was last handled here and how it went, and gets
# back the proxy's name and the last update the owner asked for.
ask() {
  curl -fsS --max-time 30 -G "$FLAREMAIL_API_URL/proxy/update" \\
    --data-urlencode "request=$(cat "$STATE/request" 2>/dev/null || true)" \\
    --data-urlencode "result=$(cat "$STATE/result" 2>/dev/null || true)"
}
field() { printf '%s\\n' "$answer" | sed -n "s/^$1=//p" | head -n 1; }

update() {
  hostname=$(field hostname)
  case "$hostname" in
    "" | *[!a-z0-9.-]*) fail "flaremail has no name for the mail server. Set it up under Admin, Mail apps." ;;
  esac
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  say "Downloading the proxy's source"
  curl -fsSL --max-time 300 -o "$tmp/source.tar.gz" "$FLAREMAIL_API_URL/proxy/source.tar.gz"
  # The version flaremail shows: the start of the SHA-256 of the source.
  version=$(gzip -dc "$tmp/source.tar.gz" | sha256sum | cut -c1-12)
  say "Building version $version (a minute or two)"
  # --pull: the base images again, so that every build has their security fixes, the Go toolchain's among them.
  docker build --pull --build-arg VERSION="$version" --label flaremail-proxy=1 -t "$IMAGE" - < "$tmp/source.tar.gz"
  say "Starting it as $hostname"
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker run -d --name "$CONTAINER" --restart unless-stopped \\
    -p 80:80 -p 993:993 -p 995:995 -p 465:465 -p 587:587 \\
    -e PROXY_HOSTNAME="$hostname" \\
    -e FLAREMAIL_API_URL="$FLAREMAIL_API_URL" \\
    -v flaremail-proxy:/data \\
    "$IMAGE" >/dev/null
  sleep 5
  [ "$(docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$CONTAINER")" = "running 0" ] ||
    fail "The proxy stopped right after starting. docker logs $CONTAINER shows why."
  # Earlier versions' images.
  docker image prune -f --filter label=flaremail-proxy=1 >/dev/null 2>&1 || true
  say "Version $version is running"
}

# The request is marked handled before building, and failed until it works, so
# that a failed build is not retried every minute and one cut short shows.
start() {
  printf '%s\\n' "$1" > "$STATE/request"
  echo failed > "$STATE/result"
}
finish() {
  echo ok > "$STATE/result"
  ask >/dev/null 2>&1 || true
}

case "\${1:-check}" in
  now)
    lock || fail "An update is already running."
    answer=$(ask) || fail "Could not reach flaremail at $FLAREMAIL_API_URL."
    start "$(field request)"
    update
    finish
    ;;
  check)
    lock || exit 0
    answer=$(ask) || exit 0
    request=$(field request)
    [ -n "$request" ] && [ "$request" != "$(cat "$STATE/request" 2>/dev/null || true)" ] || exit 0
    say "flaremail asked for an update"
    start "$request"
    update
    finish
    ;;
  watch)
    while :; do
      "$0" check || true
      sleep 60
    done
    ;;
  *) fail "Use: $0 now | check | watch" ;;
esac
`;
}

function updaterService(): string {
  return `[Unit]
Description=Updates flaremail's proxy for mail apps when asked to in flaremail
Wants=network-online.target
After=network-online.target docker.service

[Service]
ExecStart=${UPDATER_PATH} watch
Restart=always
RestartSec=60

[Install]
WantedBy=multi-user.target
`;
}

export function installScript(given: { hostname: string | null; apiUrl: string }): string {
  const opts = { hostname: given.hostname, apiUrl: secureApiUrl(given.apiUrl) };
  if (!opts.hostname) {
    return `#!/bin/sh
echo "flaremail does not know the mail server's name yet. Set it up first under Admin, Mail apps, then run this again." >&2
exit 1
`;
  }
  return `#!/bin/sh
# Installs flaremail's proxy for mail apps on this server, as a Docker container,
# with a service that updates it when you press Update in flaremail.
# Served by your flaremail at ${opts.apiUrl}/proxy/install.sh.
# Running it again reinstalls both; the proxy's certificate is kept.
set -eu

PROXY_HOSTNAME=${quote(opts.hostname)}
FLAREMAIL_API_URL=${quote(opts.apiUrl)}
UPDATER=${UPDATER_PATH}
SERVICE=${UPDATER_SERVICE}
CONTAINER=flaremail-proxy
PORTS="80 993 995 465 587"

say() { printf '\\n==> %s\\n' "$*"; }
fail() { printf '\\nflaremail: %s\\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "Run this as root: curl -fsSL $FLAREMAIL_API_URL/proxy/install.sh | sudo sh"
command -v curl >/dev/null 2>&1 || fail "curl is needed."

if ! command -v docker >/dev/null 2>&1; then
  say "Installing Docker"
  curl -fsSL https://get.docker.com | sh
fi
if ! docker info >/dev/null 2>&1; then
  systemctl enable --now docker >/dev/null 2>&1 || service docker start >/dev/null 2>&1 || true
  docker info >/dev/null 2>&1 || fail "Docker is installed but not running."
fi

# An update the updater started would race this one.
SYSTEMD=
if [ -d /run/systemd/system ]; then
  SYSTEMD=1
  systemctl stop "$SERVICE" >/dev/null 2>&1 || true
fi

# An earlier proxy holds the ports; anything else there would keep this one from starting.
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
if command -v ss >/dev/null 2>&1; then
  for port in $PORTS; do
    if ss -ltn "sport = :$port" 2>/dev/null | tail -n +2 | grep -q .; then
      fail "Port $port is in use by another program. The proxy needs ports $PORTS; stop that program (ss -ltnp shows it) and run this again."
    fi
  done
fi

mkdir -p "$(dirname "$UPDATER")"
cat > "$UPDATER" <<'FLAREMAIL_UPDATER'
${updaterScript(opts.apiUrl)}FLAREMAIL_UPDATER
chmod 755 "$UPDATER"

say "Building the proxy"
"$UPDATER" now </dev/null

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  for port in $PORTS; do ufw allow "$port/tcp" >/dev/null; done
  say "Opened ports $PORTS in ufw"
elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
  for port in $PORTS; do firewall-cmd --quiet --permanent --add-port="$port/tcp"; done
  firewall-cmd --quiet --reload
  say "Opened ports $PORTS in firewalld"
fi

if [ -n "$SYSTEMD" ]; then
  cat > "/etc/systemd/system/$SERVICE.service" <<'FLAREMAIL_SERVICE'
${updaterService()}FLAREMAIL_SERVICE
  systemctl daemon-reload
  systemctl enable "$SERVICE" >/dev/null 2>&1
  systemctl restart "$SERVICE"
  say "From now on, update the proxy from flaremail, under Admin, Mail apps"
else
  say "This server has no systemd, so flaremail cannot update the proxy for you"
  echo "To update it, run this command again."
fi

say "The proxy is running as $PROXY_HOSTNAME"
echo "If your provider has its own firewall, allow TCP ports $PORTS there too."
echo "Then go back to flaremail and test it. Logs: docker logs $CONTAINER"
`;
}
