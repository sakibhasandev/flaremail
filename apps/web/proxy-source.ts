// Packs the proxy's source (apps/proxy) into the web build as
// proxy/source.tar.gz. The Worker serves it beside the proxy's install script,
// which builds the proxy's Docker image from it on the owner's server
// (apps/worker/src/proxy/install.ts). So installing the proxy needs neither a
// copy of the repository nor a published image, and the proxy always matches
// the Worker it was deployed with.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { Plugin } from "vite";

const PROXY = fileURLToPath(new URL("../proxy/", import.meta.url));
/** What the Dockerfile copies, and the Dockerfile itself. Tests are left out. */
const INCLUDE = ["Dockerfile", "go.mod", "go.sum", "cmd", "internal"];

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

export function packProxySource(): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const name of INCLUDE.flatMap(walk)) {
    const data = readFileSync(join(PROXY, name));
    parts.push(header(name, data.length), data, new Uint8Array((512 - (data.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024));
  return gzipSync(Buffer.concat(parts), { level: 9 });
}

export function proxySource(): Plugin {
  return {
    name: "flaremail-proxy-source",
    apply: "build",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "proxy/source.tar.gz", source: packProxySource() });
    },
  };
}
