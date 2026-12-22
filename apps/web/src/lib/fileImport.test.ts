import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_MESSAGE_BYTES } from "@flaremail/api";
import { ApiError, api, type RequestOptions } from "./api";
import { importFiles, type FileImportTarget } from "./fileImport";

vi.mock("./api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api")>()), api: vi.fn() }));
const upload = vi.mocked(api);

const FROM = "From 1781@xxx Wed Mar 01 12:00:00 +0000 2023";
const MARCH_1 = Date.UTC(2023, 2, 1, 12);

/** An mbox file of messages with these subjects. */
const mbox = (name: string, ...subjects: string[]) =>
  new File([subjects.map((s) => `${FROM}\nSubject: ${s}\n\nBody\n`).join("\n")], name, { lastModified: 1 });
const eml = (name: string, subject: string) => new File([`Subject: ${subject}\n\nHi\n`], name, { lastModified: 1 });
const resumeKey = (file: File) => `flaremail.import.mb1.${file.name}.${file.size}.1`;

/** The subject of the message an upload carries. */
async function subjectOf(opts: RequestOptions | undefined): Promise<string> {
  const text = await (opts!.body as Blob).text();
  return /^Subject: (.*)$/m.exec(text)![1]!;
}

/** Answers each upload by its message's subject, after `delay` milliseconds. */
function server(answers: Record<string, () => unknown>, delay: (subject: string) => number = () => 0) {
  upload.mockImplementation(async (_path, opts) => {
    const subject = await subjectOf(opts);
    if (delay(subject)) await new Promise((r) => setTimeout(r, delay(subject)));
    return (answers[subject] ?? (() => ({ status: "stored" })))();
  });
}
const refuse = (status: number, code: ConstructorParameters<typeof ApiError>[1] = "bad_request") => () => {
  throw new ApiError(status, code, `Refused (${status}).`);
};

function start(files: File[], { signal = new AbortController().signal, target = { folder: "inbox" } as FileImportTarget } = {}) {
  const onProgress = vi.fn();
  return { done: importFiles({ mailboxId: "mb1", files, target, signal, onProgress }), onProgress };
}

const storage = new Map<string, string>();

beforeEach(() => {
  storage.clear();
  upload.mockReset();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("importFiles", () => {
  it("uploads each file's messages, and counts what the server did with them", async () => {
    server({ dup: () => ({ status: "duplicate" }), bad: refuse(400), huge: refuse(413, "payload_too_large") });
    const files = [mbox("a.mbox", "one", "dup", "bad", "huge"), eml("b.eml", "single")];
    const { done, onProgress } = start(files);
    const result = await done;
    expect(result).toEqual({
      file: "b.eml",
      fileIndex: 1,
      fileCount: 2,
      bytesRead: files[0]!.size + files[1]!.size,
      bytesTotal: files[0]!.size + files[1]!.size,
      imported: 2,
      duplicates: 1,
      skipped: 2,
      resumed: 0,
    });
    expect(onProgress).toHaveBeenLastCalledWith(result);
    expect(upload).toHaveBeenCalledTimes(5);
    expect(upload.mock.calls[0]![0]).toBe("/v1/mailboxes/mb1/imports/messages");
    expect(upload.mock.calls[0]![1]).toMatchObject({
      method: "POST",
      query: { folder: "inbox", received_at: MARCH_1 },
      headers: { "Content-Type": "message/rfc822" },
    });
    // A single message has no From_ line to give its time.
    expect(upload.mock.calls[4]![1]!.query).toEqual({ folder: "inbox", received_at: undefined });
    expect(storage.size).toBe(0);
  });

  it("puts the messages in the folder asked for", async () => {
    server({});
    await start([eml("a.eml", "one")], { target: { folder_name: "Old mail" } }).done;
    expect(upload.mock.calls[0]![1]!.query).toEqual({ folder_name: "Old mail", received_at: undefined });
  });

  it("skips a message over the size limit without uploading it", async () => {
    const big = new File([new Uint8Array(MAX_MESSAGE_BYTES + 1)], "big.eml");
    const result = await start([big]).done;
    expect(result).toMatchObject({ skipped: 1, imported: 0, bytesRead: big.size });
    expect(upload).not.toHaveBeenCalled();
  });

  it("starts a file again after the messages an earlier import got through", async () => {
    server({});
    const file = mbox("a.mbox", "one", "two", "three", "four");
    storage.set(resumeKey(file), "2");
    const result = await start([file]).done;
    expect(result).toMatchObject({ resumed: 2, imported: 2 });
    expect(await Promise.all(upload.mock.calls.map(([, opts]) => subjectOf(opts)))).toEqual(["three", "four"]);
    expect(storage.has(resumeKey(file))).toBe(false);
  });

  it("uploads four messages at a time", async () => {
    let running = 0;
    let most = 0;
    upload.mockImplementation(async () => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return { status: "stored" };
    });
    const result = await start([mbox("a.mbox", "1", "2", "3", "4", "5", "6", "7")]).done;
    expect(result.imported).toBe(7);
    expect(most).toBe(4);
  });

  it("stops when the server refuses to go on, and remembers how far it got", async () => {
    // The refusal comes while the next message waits for an upload to finish.
    server({ three: refuse(403, "forbidden") }, (subject) => (subject === "three" ? 1 : 20));
    const files = [mbox("a.mbox", "one", "two", "three", "four", "five", "six"), eml("b.eml", "next")];
    const { done, onProgress } = start(files);
    await expect(done).rejects.toMatchObject({ status: 403 });
    expect(storage.get(resumeKey(files[0]!))).toBe("2");
    const subjects = await Promise.all(upload.mock.calls.map(([, opts]) => subjectOf(opts)));
    expect(subjects).toEqual(["one", "two", "three", "four"]);
    expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ file: "a.mbox", imported: 3 }));
  });

  it("stops at the next message once an upload has failed", async () => {
    server({ one: refuse(409, "conflict") });
    await expect(start([mbox("a.mbox", "one", "two", "three")]).done).rejects.toMatchObject({ status: 409 });
    expect(upload.mock.calls.length).toBeLessThan(3);
  });

  it("tries again after a server error, too many requests or no answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    // The first message gets through on its third try, the second on its second.
    const answers = [new ApiError(503, "internal", "Down."), new ApiError(429, "rate_limited", "Slow down."), null, new ApiError(0, "internal", "Offline.")];
    upload.mockImplementation(async () => {
      const failure = answers.shift();
      if (failure) throw failure;
      return { status: "stored" };
    });
    const { done } = start([eml("a.eml", "one"), eml("b.eml", "two")]);
    await vi.advanceTimersByTimeAsync(2000 + 4000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await done).toMatchObject({ imported: 2 });
    expect(upload).toHaveBeenCalledTimes(5);
  });

  it("gives up after three tries", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    upload.mockRejectedValue(new TypeError("Something broke"));
    const { done } = start([eml("a.eml", "one")]);
    const failed = expect(done).rejects.toThrow("Something broke");
    await vi.advanceTimersByTimeAsync(2000 + 4000);
    await failed;
    expect(upload).toHaveBeenCalledTimes(3);
  });

  it("does nothing when stopped before it starts", async () => {
    const controller = new AbortController();
    controller.abort();
    const { done, onProgress } = start([mbox("a.mbox", "one")], { signal: controller.signal });
    expect(await done).toMatchObject({ file: "a.mbox", fileIndex: 0, imported: 0, bytesRead: 0 });
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(upload).not.toHaveBeenCalled();
  });

  it("stops without an error when stopped during an upload", async () => {
    const controller = new AbortController();
    upload.mockImplementation(async () => {
      controller.abort();
      throw new DOMException("The operation was aborted.", "AbortError");
    });
    const files = [mbox("a.mbox", "one", "two"), eml("b.eml", "next")];
    const result = await start(files, { signal: controller.signal }).done;
    expect(result).toMatchObject({ file: "a.mbox", imported: 0 });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("imports without a place to come back to when the browser refuses storage", async () => {
    server({});
    const refused = () => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    };
    vi.stubGlobal("localStorage", { getItem: refused, setItem: refused, removeItem: refused });
    expect(await start([mbox("a.mbox", "one", "two"), eml("b.eml", "three")]).done).toMatchObject({ imported: 3, resumed: 0 });
  });

  it("stops between messages, and keeps the place it got to", async () => {
    const controller = new AbortController();
    upload.mockImplementation(async () => {
      controller.abort();
      return { status: "stored" };
    });
    const file = mbox("a.mbox", "one", "two", "three");
    const result = await start([file], { signal: controller.signal }).done;
    expect(result).toMatchObject({ imported: 1 });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(storage.get(resumeKey(file))).toBe("1");
  });
});
