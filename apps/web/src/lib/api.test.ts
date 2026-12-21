import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, outcomeUnknown, request, withQuery } from "./api";

describe("withQuery", () => {
  it("leaves the path alone without a query, or with only empty values", () => {
    expect(withQuery("/v1/me")).toBe("/v1/me");
    expect(withQuery("/v1/me", {})).toBe("/v1/me");
    expect(withQuery("/v1/me", { a: undefined, b: null, c: "" })).toBe("/v1/me");
  });

  it("adds each value, and repeats a key for each item of a list", () => {
    expect(withQuery("/v1/messages", { folder: 1, unread: true, q: "a b", skip: "", ids: ["m1", 2] })).toBe(
      "/v1/messages?folder=1&unread=true&q=a+b&ids=m1&ids=2",
    );
  });

  it("keeps a zero and a false, which are values", () => {
    expect(withQuery("/v1/x", { limit: 0, all: false })).toBe("/v1/x?limit=0&all=false");
  });
});

describe("request", () => {
  const fetchMock = vi.fn<typeof fetch>();
  const reload = vi.fn();
  const sent = () => {
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    return { url, init: init!, headers: init!.headers as Record<string, string> };
  };

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", { location: { reload } });
    fetchMock.mockResolvedValue(new Response("{}"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it("makes a same-origin GET that asks for JSON and does not follow redirects", async () => {
    await request("/v1/me", { query: { scope: "admin" }, headers: { "X-Test": "1" } });
    const { url, init, headers } = sent();
    expect(url).toBe("/v1/me?scope=admin");
    expect(init).toMatchObject({ method: "GET", body: undefined, credentials: "same-origin", redirect: "manual" });
    expect(headers).toEqual({ Accept: "application/json", "X-Test": "1" });
  });

  it("sends an object as JSON", async () => {
    await request("/v1/users", { method: "POST", body: { email: "ann@example.com" } });
    const { init, headers } = sent();
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"email":"ann@example.com"}');
    expect(headers["Content-Type"]).toBe("application/json");
  });

  it("sends text, a file or bytes as they are", async () => {
    const blob = new Blob(["raw"]);
    const bytes = new ArrayBuffer(3);
    for (const body of ["From: a@example.com", blob, bytes]) {
      await request("/v1/import", { method: "PUT", body });
      expect(sent().init.body).toBe(body);
      expect(sent().headers["Content-Type"]).toBeUndefined();
    }
  });

  it("passes the abort signal on, and lets an abort through as it is", async () => {
    const controller = new AbortController();
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    fetchMock.mockRejectedValueOnce(abort);
    await expect(request("/v1/me", { signal: controller.signal })).rejects.toBe(abort);
    expect(sent().init.signal).toBe(controller.signal);
  });

  it("says the server could not be reached when the request fails", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(request("/v1/me")).rejects.toEqual(new ApiError(0, "internal", "Could not reach the server. Check your connection."));
  });

  it("reloads once to sign in again when Access redirects or the API answers 401", async () => {
    const ended = new ApiError(401, "unauthorized", "Your session has ended. Signing in again…");
    fetchMock.mockResolvedValueOnce({ type: "opaqueredirect", status: 0, ok: false } as Response);
    await expect(request("/v1/me")).rejects.toEqual(ended);
    expect(reload).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(request("/v1/me")).rejects.toEqual(ended);
    // Already reloading.
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("throws the API's error, with its status, code and message", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: { code: "not_found", message: "No such message." } }, { status: 404 }));
    const err = await request("/v1/x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 404, code: "not_found", message: "No such message." });
  });

  it("throws a general error when an error's body is not the API's", async () => {
    fetchMock.mockResolvedValueOnce(new Response("<html>Bad gateway</html>", { status: 502 }));
    await expect(request("/v1/x")).rejects.toMatchObject({ status: 502, code: "internal", message: "Request failed (502)." });
  });

  it("returns a successful response, and api reads its JSON, or nothing for 204", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ id: "u1" }));
    expect(await api("/v1/me")).toEqual({ id: "u1" });
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await api("/v1/me")).toBeUndefined();
  });
});

describe("outcomeUnknown", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is so when the connection failed or dropped, which can happen after the server took the request", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockRejectedValue(new TypeError("Failed to fetch")));
    const err = await request("/v1/send", { method: "POST" }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 0 });
    expect(outcomeUnknown(err)).toBe(true);
  });

  it("is so when the server failed, is still at work on the same key, or its answer could not be read", () => {
    expect(outcomeUnknown(new ApiError(500, "internal", "x"))).toBe(true);
    expect(outcomeUnknown(new ApiError(502, "internal", "x"))).toBe(true);
    expect(outcomeUnknown(new ApiError(409, "conflict", "x"))).toBe(true);
    expect(outcomeUnknown(new SyntaxError("Unexpected end of JSON input"))).toBe(true);
  });

  it("is not so for a sure refusal", () => {
    expect(outcomeUnknown(new ApiError(400, "bad_request", "x"))).toBe(false);
    expect(outcomeUnknown(new ApiError(403, "sender_not_allowed", "x"))).toBe(false);
    expect(outcomeUnknown(new ApiError(413, "payload_too_large", "x"))).toBe(false);
    expect(outcomeUnknown(new ApiError(429, "send_limit_reached", "x"))).toBe(false);
  });
});
