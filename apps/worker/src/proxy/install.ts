// The script that installs the proxy for mail apps on the owner's server:
//
//   curl -fsSL https://<api hostname>/proxy/install.sh | sudo sh
//
// The Worker serves it with this deployment's values filled in. It installs
// Docker when the server has none, builds the proxy's image from the source
// that this deployment's build packed (/proxy/source.tar.gz, served beside it),
// and starts the container. Running it again rebuilds and restarts the proxy;
// its certificate is kept in a Docker volume.

/** The command the setup pages show. */
export function installCommand(apiUrl: string): string {
  return `curl -fsSL ${apiUrl}/proxy/install.sh | sudo sh`;
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function installScript(opts: { hostname: string | null; apiUrl: string }): string {
  if (!opts.hostname) {
    return `#!/bin/sh
echo "flaremail does not know the mail server's name yet. Set it up first under Admin, Mail apps, then run this again." >&2
exit 1
`;
  }
  return `#!/bin/sh
# Installs flaremail's proxy for mail apps on this server, as a Docker container.
# Served by your flaremail at ${opts.apiUrl}/proxy/install.sh.
# Run it again at any time to update the proxy; its certificate is kept.
set -eu

PROXY_HOSTNAME=${quote(opts.hostname)}
FLAREMAIL_API_URL=${quote(opts.apiUrl)}
SOURCE_URL="$FLAREMAIL_API_URL/proxy/source.tar.gz"
IMAGE=flaremail/proxy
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

# An earlier proxy holds the ports; anything else there would keep this one from starting.
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
if command -v ss >/dev/null 2>&1; then
  for port in $PORTS; do
    if ss -ltn "sport = :$port" 2>/dev/null | tail -n +2 | grep -q .; then
      fail "Port $port is in use by another program. The proxy needs ports $PORTS; stop that program (ss -ltnp shows it) and run this again."
    fi
  done
fi

say "Building the proxy (a minute or two)"
curl -fsSL "$SOURCE_URL" | docker build -t "$IMAGE" -

say "Starting it as $PROXY_HOSTNAME"
docker run -d --name "$CONTAINER" --restart unless-stopped \\
  -p 80:80 -p 993:993 -p 995:995 -p 465:465 -p 587:587 \\
  -e PROXY_HOSTNAME="$PROXY_HOSTNAME" \\
  -e FLAREMAIL_API_URL="$FLAREMAIL_API_URL" \\
  -v flaremail-proxy:/data \\
  "$IMAGE" >/dev/null

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  for port in $PORTS; do ufw allow "$port/tcp" >/dev/null; done
  say "Opened ports $PORTS in ufw"
elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
  for port in $PORTS; do firewall-cmd --quiet --permanent --add-port="$port/tcp"; done
  firewall-cmd --quiet --reload
  say "Opened ports $PORTS in firewalld"
fi

say "The proxy is running"
echo "If your provider has its own firewall, allow TCP ports $PORTS there too."
echo "Then go back to flaremail and test it. Logs: docker logs $CONTAINER"
`;
}
