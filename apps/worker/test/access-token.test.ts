// Cloudflare Access tokens, the only credential the web hostname takes: each check that
// refuses one, and in which order; fetching the team's signing keys, keeping them, and
// fetching them again for a key that is new; and how the web hostname reads the token.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { accessIdentity, verifyAccessToken } from "../src/cloudflare/access";

const TEAM = "team.cloudflareaccess.com";
const AUD = "aud-1";

const encoder = new TextEncoder();
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const part = (value: unknown) => b64url(encoder.encode(JSON.stringify(value)));

const rsa = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
let signer: CryptoKeyPair;
let stranger: CryptoKeyPair;
let newcomer: CryptoKeyPair;

/** The public half of a key pair, as the team's certs endpoint lists it. */
async function jwk(pair: CryptoKeyPair, kid: string) {
  const { kty, n, e } = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { kid, kty, n, e, alg: "RS256" };
}

/** A token with this payload and header, signed with `key`. */
async function token(payload: unknown, header: unknown = { alg: "RS256", kid: "k1" }, key = signer.privateKey): Promise<string> {
  const signed = `${part(header)}.${part(payload)}`;
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(signed)));
  return `${signed}.${b64url(signature)}`;
}

const now = () => Math.floor(Date.now() / 1000);
const claims = (team = TEAM) => ({ iss: `https://${team}`, aud: [AUD], exp: now() + 600, nbf: now() - 10, email: "Owner@Example.com" });

/** What each team's certs endpoint answers, and the teams whose keys were fetched, in order. */
const certs = new Map<string, () => Promise<Response>>();
const fetched: string[] = [];

beforeAll(async () => {
  signer = (await crypto.subtle.generateKey(rsa, true, ["sign", "verify"])) as CryptoKeyPair;
  stranger = (await crypto.subtle.generateKey(rsa, true, ["sign", "verify"])) as CryptoKeyPair;
  newcomer = (await crypto.subtle.generateKey(rsa, true, ["sign", "verify"])) as CryptoKeyPair;
  // An EC key under k0 is skipped: only RSA keys sign Access tokens.
  const keys = [{ kid: "k0", kty: "EC", crv: "P-256", x: "x", y: "y" }, await jwk(signer, "k1")];
  certs.set(TEAM, async () => Response.json({ keys }));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    expect(url.pathname).toBe("/cdn-cgi/access/certs");
    fetched.push(url.hostname);
    return (await certs.get(url.hostname)?.()) ?? new Response("no such team", { status: 404 });
  });
});

afterEach(() => {
  fetched.length = 0;
});

afterAll(() => {
  vi.restoreAllMocks();
});

const refused = async (jwt: string, message: string, team = TEAM, audience = AUD) =>
  expect(verifyAccessToken(jwt, team, audience)).rejects.toMatchObject({ status: 401, text: message });

describe("verifyAccessToken", () => {
  it("accepts a token signed with the team's key, and gives its email in lower case", async () => {
    expect(await verifyAccessToken(await token(claims()), TEAM, AUD)).toEqual({ email: "owner@example.com" });
    // The team domain may be written as a URL, in any case.
    expect(await verifyAccessToken(await token(claims()), "https://Team.CloudflareAccess.com/", AUD)).toEqual({ email: "owner@example.com" });
    // An audience may be one string rather than a list.
    expect(await verifyAccessToken(await token({ ...claims(), aud: AUD }), TEAM, AUD)).toEqual({ email: "owner@example.com" });
    // Without nbf, a token is valid from the start.
    const { nbf: _nbf, ...noNbf } = claims();
    expect(await verifyAccessToken(await token(noNbf), TEAM, AUD)).toEqual({ email: "owner@example.com" });
  });

  it("allows a minute of clock skew either way", async () => {
    expect(await verifyAccessToken(await token({ ...claims(), exp: now() - 30, nbf: now() + 30 }), TEAM, AUD)).toEqual({
      email: "owner@example.com",
    });
    await refused(await token({ ...claims(), exp: now() - 120 }), "Access token expired.");
    await refused(await token({ ...claims(), nbf: now() + 120 }), "Access token not yet valid.");
  });

  it("refuses tokens that are not three base64url JSON objects", async () => {
    const good = await token(claims());
    const [h, p, s] = good.split(".") as [string, string, string];
    await refused(`${h}.${p}`, "Malformed Access token.");
    await refused(`${good}.${s}`, "Malformed Access token.");
    await refused("", "Malformed Access token.");
    await refused(`${b64url(encoder.encode("{not json"))}.${p}.${s}`, "Malformed Access token.");
    await refused(`${h}.${b64url(encoder.encode("[1"))}.${s}`, "Malformed Access token.");
    await refused(`${h}.${p}.%%%`, "Malformed Access token.");
    // Valid JSON that is not an object.
    await refused(`${part(null)}.${p}.${s}`, "Malformed Access token.");
    await refused(`${part([1])}.${p}.${s}`, "Malformed Access token.");
    await refused(`${h}.${part("text")}.${s}`, "Malformed Access token.");
    await refused(`${h}.${part([claims()])}.${s}`, "Malformed Access token.");
    // None of these needed the signing keys.
    expect(fetched).toEqual([]);
  });

  it("refuses any algorithm but RS256, and a header without a key ID, before fetching keys", async () => {
    await refused(await token(claims(), { alg: "HS256", kid: "k1" }), "Unexpected Access token algorithm.");
    await refused(await token(claims(), { alg: "none", kid: "k1" }), "Unexpected Access token algorithm.");
    await refused(await token(claims(), { kid: "k1" }), "Unexpected Access token algorithm.");
    await refused(await token(claims(), { alg: "RS256" }), "Unexpected Access token algorithm.");
    await refused(await token(claims(), { alg: "RS256", kid: "" }), "Unexpected Access token algorithm.");
    await refused(await token(claims(), { alg: "RS256", kid: 1 }), "Unexpected Access token algorithm.");
    expect(fetched).toEqual([]);
  });

  it("refuses a key the team does not list, and one that is not RSA", async () => {
    await refused(await token(claims(), { alg: "RS256", kid: "k9" }), "Unknown Access signing key.");
    await refused(await token(claims(), { alg: "RS256", kid: "k0" }), "Unknown Access signing key.");
  });

  it("refuses a bad signature before it looks at the claims", async () => {
    // Signed by another key under the team's key ID, and expired too: the signature is what is reported.
    await refused(await token({ ...claims(), exp: now() - 3600 }, undefined, stranger.privateKey), "Invalid Access token signature.");
    // A payload changed after signing.
    const [h, , s] = (await token(claims())).split(".") as [string, string, string];
    await refused(`${h}.${part({ ...claims(), email: "mallory@example.com" })}.${s}`, "Invalid Access token signature.");
    await refused(`${h}.${part(claims())}.`, "Invalid Access token signature.");
  });

  it("refuses another team's issuer and another application's audience", async () => {
    await refused(await token({ ...claims(), iss: "https://other.cloudflareaccess.com" }), "Access token issuer does not match.");
    await refused(await token({ ...claims(), iss: TEAM }), "Access token issuer does not match.");
    await refused(await token({ ...claims(), iss: undefined }), "Access token issuer does not match.");
    await refused(await token({ ...claims(), aud: ["aud-2"] }), "Access token audience does not match.");
    await refused(await token({ ...claims(), aud: "aud-2" }), "Access token audience does not match.");
    await refused(await token({ ...claims(), aud: undefined }), "Access token audience does not match.");
    await refused(await token({ ...claims(), aud: [] }), "Access token audience does not match.");
    // The issuer is checked before the audience, and both before expiry.
    await refused(await token({ ...claims(), iss: "https://x.test", aud: "aud-2", exp: 1 }), "Access token issuer does not match.");
    await refused(await token({ ...claims(), aud: "aud-2", exp: 1 }), "Access token audience does not match.");
  });

  it("refuses a token without a numeric expiry, or without an email address", async () => {
    await refused(await token({ ...claims(), exp: undefined }), "Access token expired.");
    await refused(await token({ ...claims(), exp: String(now() + 600) }), "Access token expired.");
    await refused(await token({ ...claims(), email: undefined }), "The Access identity has no email address.");
    await refused(await token({ ...claims(), email: "" }), "The Access identity has no email address.");
    await refused(await token({ ...claims(), email: ["owner@example.com"] }), "The Access identity has no email address.");
    // A string nbf is not a time, so it does not hold a token back.
    expect(await verifyAccessToken(await token({ ...claims(), nbf: String(now() + 3600) }), TEAM, AUD)).toEqual({
      email: "owner@example.com",
    });
  });

  it("refuses every token when the team's keys cannot be fetched", async () => {
    const team = "down.cloudflareaccess.com";
    certs.set(team, async () => new Response("unavailable", { status: 503 }));
    await refused(await token(claims(team)), "Could not fetch the Access signing keys.", team);
    // Nothing was kept: the next token asks again.
    await refused(await token(claims(team)), "Could not fetch the Access signing keys.", team);
    expect(fetched).toEqual([team, team]);
    // A list without keys is a team with none.
    const empty = "empty.cloudflareaccess.com";
    certs.set(empty, async () => Response.json({}));
    await refused(await token(claims(empty)), "Unknown Access signing key.", empty);
  });

  it("keeps a team's keys, and fetches them again for a new key at most every 30 seconds", async () => {
    const team = "rotating.cloudflareaccess.com";
    let keys = [await jwk(signer, "k1")];
    certs.set(team, async () => Response.json({ keys }));
    expect(await verifyAccessToken(await token(claims(team)), team, AUD)).toEqual({ email: "owner@example.com" });
    expect(await verifyAccessToken(await token(claims(team)), team, AUD)).toEqual({ email: "owner@example.com" });
    expect(fetched).toEqual([team]);

    // Access rotates its key: the new one is listed, but the keys were fetched moments ago.
    keys = [await jwk(signer, "k1"), await jwk(newcomer, "k2")];
    const rotated = async () => token(claims(team), { alg: "RS256", kid: "k2" }, newcomer.privateKey);
    await refused(await rotated(), "Unknown Access signing key.", team);
    expect(fetched).toEqual([team]);

    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start + 31_000);
    try {
      expect(await verifyAccessToken(await rotated(), team, AUD)).toEqual({ email: "owner@example.com" });
      expect(fetched).toEqual([team, team]);
      // A key that is still unknown after fetching again is refused, without fetching once more.
      await refused(await token(claims(team), { alg: "RS256", kid: "k3" }), "Unknown Access signing key.", team);
      expect(fetched).toEqual([team, team]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("accessIdentity", () => {
  const config = { webHostname: "mail.example.com", accessTeamDomain: TEAM, accessAud: AUD };
  const request = (url: string, jwt?: string) => new Request(url, jwt ? { headers: { "Cf-Access-Jwt-Assertion": jwt } } : {});

  it("reads the token from Cf-Access-Jwt-Assertion", async () => {
    expect(await accessIdentity(config, undefined, request("https://mail.example.com/", await token(claims())))).toEqual({
      email: "owner@example.com",
    });
    await expect(accessIdentity(config, undefined, request("https://mail.example.com/"))).rejects.toMatchObject({
      status: 401,
      text: "Sign in through Cloudflare Access.",
    });
    await expect(accessIdentity(config, undefined, request("https://mail.example.com/", "x.y"))).rejects.toMatchObject({
      status: 401,
      text: "Malformed Access token.",
    });
  });

  it("refuses every request while Access is not configured", async () => {
    for (const missing of [{ accessTeamDomain: null }, { accessAud: null }]) {
      await expect(accessIdentity({ ...config, ...missing }, undefined, request("https://mail.example.com/", await token(claims())))).rejects.toMatchObject({
        status: 503,
        code: "not_configured",
      });
    }
  });

  it("signs in as DEV_AUTH_EMAIL only on a localhost web hostname", async () => {
    const local = { ...config, webHostname: "localhost" };
    expect(await accessIdentity(local, "Dev@Example.com", request("http://localhost/"))).toEqual({ email: "dev@example.com" });
    const named = { ...config, webHostname: "webmail.flaremail.localhost" };
    expect(await accessIdentity(named, "dev@example.com", request("http://webmail.flaremail.localhost:8788/"))).toEqual({
      email: "dev@example.com",
    });
    // Not on a real hostname, not on a localhost name that is not the web hostname, and not without the setting.
    await expect(accessIdentity(config, "dev@example.com", request("https://mail.example.com/"))).rejects.toMatchObject({ status: 401 });
    await expect(accessIdentity(local, "dev@example.com", request("http://other.localhost/"))).rejects.toMatchObject({ status: 401 });
    await expect(accessIdentity({ ...config, webHostname: "mail.localhost.test" }, "dev@example.com", request("https://mail.localhost.test/"))).rejects.toMatchObject({
      status: 401,
    });
    await expect(accessIdentity(local, undefined, request("http://localhost/"))).rejects.toMatchObject({ status: 401 });
    await expect(accessIdentity(local, "", request("http://localhost/"))).rejects.toMatchObject({ status: 401 });
  });
});
