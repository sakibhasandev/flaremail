// The name the web inbox knows the signed-in person by.

/**
 * Names the person Access signed in without saying who they are: a fingerprint of their address.
 * The inbox keeps the mail it saves in the browser under it (apps/web/src/lib/persist.ts), so a
 * second person who signs in on the same browser never sees the first one's. The page the Worker
 * serves carries it (http/app.ts), and so does `GET /v1/me`, so the inbox can tell when the
 * person signed in is no longer the one its page was served to.
 */
export async function personTag(email: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`flaremail-person:${email.trim().toLowerCase()}`));
  return [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
