// Packs the proxy's source (apps/proxy) into the web build as
// proxy/source.tar.gz. The Worker serves it beside the proxy's install script,
// which builds the proxy's Docker image from it on the owner's server
// (apps/worker/src/proxy/install.ts). So installing the proxy needs neither a
// copy of the repository nor a published image, and the proxy always matches
// the Worker it was deployed with.
//
// It also writes proxy/version.txt: the version of that source, which the
// Worker compares with the version the running proxy reports, to offer an
// update (apps/worker/src/proxy/update.ts).

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { Plugin } from "vite";

const PROXY = fileURLToPath(new URL("../proxy/", import.meta.url));
/** What the Dockerfile copies, and the Dockerfile itself. Tests are left out. */
const INCLUDE = ["Dockerfile", "go.mod", "go.sum", "cmd", "internal", "third_party"];

function walk(rel: string): string[] {
  const path = join(PROXY, rel);
  if (!statSync(path).isDirectory()) return [rel];
  return readdirSync(path)
    .sort()
    .flatMap((name) => walk(`${rel}/${name}`))
    .filter((f) => !f.endsWith("_test.go"));
}

/** One 512-byte ustar header. */
function header(name: string, size: number): Uint8Array {
  if (name.length > 100) throw new Error(`proxy-source: path too long for a tar header: ${name}`);
  const h = new Uint8Array(512);
  const put = (offset: number, text: string) => h.set(new TextEncoder().encode(text), offset);
  const octal = (n: number, width: number) => n.toString(8).padStart(width - 1, "0") + "\0";
  put(0, name);
  put(100, octal(0o644, 8));
  put(108, octal(0, 8));
  put(116, octal(0, 8));
  put(124, octal(size, 12));
  put(136, octal(0, 12)); // A fixed time, so the same source packs the same.
  put(148, "        ");
  put(156, "0");
  put(257, "ustar\0");
  put(263, "00");
  const sum = h.reduce((a, b) => a + b, 0);
  put(148, sum.toString(8).padStart(6, "0") + "\0 ");
  return h;
}

/**
 * The proxy's version: the first 12 hex digits of the SHA-256 of the uncompressed tar. The
 * updater on the owner's server works it out the same way from the file it downloads
 * (`gzip -dc | sha256sum`), so it needs no other file, and it changes only when the source does.
 */
export function proxyVersion(tar: Uint8Array): string {
  return createHash("sha256").update(tar).digest("hex").slice(0, 12);
}

export function packProxySource(): { archive: Uint8Array; version: string } {
  const parts: Uint8Array[] = [];
  for (const name of INCLUDE.flatMap(walk)) {
    const data = readFileSync(join(PROXY, name));
    parts.push(header(name, data.length), data, new Uint8Array((512 - (data.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024));
  const tar = Buffer.concat(parts);
  return { archive: gzipSync(tar, { level: 9 }), version: proxyVersion(tar) };
}

export function proxySource(): Plugin {
  return {
    name: "flaremail-proxy-source",
    apply: "build",
    generateBundle() {
      const { archive, version } = packProxySource();
      this.emitFile({ type: "asset", fileName: "proxy/source.tar.gz", source: archive });
      this.emitFile({ type: "asset", fileName: "proxy/version.txt", source: `${version}\n` });
    },
  };
}
