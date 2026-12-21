import { describe, expect, it, vi } from "vitest";
import { fromLineDate, looksLikeMbox, readMbox, type MboxItem } from "./mbox";

const FROM_1 = "From 1781@xxx Wed Mar 01 12:00:00 +0000 2023";
const FROM_2 = "From - Thu Mar  2 08:30:00 2023";
const MARCH_1 = Date.UTC(2023, 2, 1, 12);
const MARCH_2 = Date.UTC(2023, 2, 2, 8, 30);

/** A file read in these chunks, and a spy on the stream's cancel. */
function chunked(chunks: string[]): { file: Blob; cancel: ReturnType<typeof vi.fn> } {
  const cancel = vi.fn();
  const bytes = chunks.map((c) => new TextEncoder().encode(c));
  const file = {
    stream: () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = bytes.shift();
          if (next) controller.enqueue(next);
          else controller.close();
        },
        cancel,
      }),
  } as unknown as Blob;
  return { file, cancel };
}

/** The messages as text, with their times, and "too large" for those over `maxBytes`. */
async function read(file: Blob, maxBytes = 1000, onProgress?: (n: number) => void): Promise<(string | [string, number | null])[]> {
  const out: (string | [string, number | null])[] = [];
  for await (const item of readMbox(file, maxBytes, onProgress)) out.push(describeItem(item));
  return out;
}

function describeItem(item: MboxItem): string | [string, number | null] {
  return item.kind === "too_large" ? "too large" : [new TextDecoder().decode(item.raw), item.receivedAt];
}

describe("fromLineDate", () => {
  it("reads Takeout's From_ lines, with their offset", () => {
    expect(fromLineDate(FROM_1)).toBe(MARCH_1);
    expect(fromLineDate("From 1781@xxx Wed Mar 01 12:00:00 +0230 2023")).toBe(MARCH_1 - 150 * 60_000);
    expect(fromLineDate("From 1781@xxx Wed Mar 01 12:00:00 -0500 2023  ")).toBe(MARCH_1 + 5 * 3_600_000);
  });

  it("reads Thunderbird's, which are in UTC", () => {
    expect(fromLineDate(FROM_2)).toBe(MARCH_2);
    expect(fromLineDate("From - mon JAN 1 00:00:00 2018")).toBe(Date.UTC(2018, 0, 1));
  });

  it("gives null for a line without a time it can read", () => {
    expect(fromLineDate("From someone@example.com")).toBeNull();
    expect(fromLineDate("From - Mon Foo  1 00:00:00 2018")).toBeNull();
    expect(fromLineDate("From - Mon Jan  1 00:00 2018")).toBeNull();
  });
});

describe("readMbox", () => {
  it("splits messages at From_ lines, with their times", async () => {
    const mbox = `${FROM_1}\nSubject: one\n\nBody\n\n${FROM_2}\nSubject: two\n\nHi\n\n`;
    expect(await read(new Blob([mbox]))).toEqual([
      ["Subject: one\n\nBody\n", MARCH_1],
      ["Subject: two\n\nHi\n", MARCH_2],
    ]);
  });

  it("keeps CRLF line ends, and the blank lines inside a message", async () => {
    const mbox = `${FROM_1}\r\nSubject: one\r\n\r\n\r\nBody\r\n\r\n${FROM_2}\r\nSubject: two\r\n`;
    expect(await read(new Blob([mbox]))).toEqual([
      ["Subject: one\r\n\r\n\r\nBody\r\n", MARCH_1],
      ["Subject: two\r\n", MARCH_2],
    ]);
  });

  it("takes one > off the From lines of a body, as mboxrd writes them", async () => {
    const mbox = `${FROM_1}\nSubject: one\n\n>From the top\n>>From deeper\n> From a quote\n>Fromage\n`;
    expect(await read(new Blob([mbox]))).toEqual([["Subject: one\n\nFrom the top\n>From deeper\n> From a quote\n>Fromage\n", MARCH_1]]);
  });

  it("does not split at a From line inside a message", async () => {
    // Not after a blank line, or without a time on it.
    const mbox = `${FROM_1}\nSubject: one\n${FROM_2}\n\nFrom me to you\n`;
    expect(await read(new Blob([mbox]))).toEqual([[`Subject: one\n${FROM_2}\n\nFrom me to you\n`, MARCH_1]]);
  });

  it("reads text before the first From_ line as a message, and a file without one as one message", async () => {
    expect(await read(new Blob([`Subject: first\n\n${FROM_1}\nSubject: two\n`]))).toEqual([
      ["Subject: first\n", null],
      ["Subject: two\n", MARCH_1],
    ]);
    expect(await read(new Blob(["Subject: only\n\nBody"]))).toEqual([["Subject: only\n\nBody", null]]);
  });

  it("passes over nothing between two From_ lines, and an empty file", async () => {
    expect(await read(new Blob([`${FROM_1}\n\n${FROM_2}\nSubject: two\n`]))).toEqual([["Subject: two\n", MARCH_2]]);
    expect(await read(new Blob([`${FROM_1}\n`]))).toEqual([]);
    expect(await read(new Blob([""]))).toEqual([]);
  });

  it("reports a message over the limit without keeping it, and goes on", async () => {
    const big = "x".repeat(40);
    const mbox = `${FROM_1}\n${big}\n${big}\n${big}\n\n${FROM_2}\nSmall\n\n${FROM_1}\n${big}${big}\n`;
    expect(await read(new Blob([mbox]), 60)).toEqual(["too large", ["Small\n", MARCH_2], "too large"]);
  });

  it("reads the same wherever the chunks end", async () => {
    const mbox = `${FROM_1}\r\nSubject: one\r\n\r\n>From here\r\n\r\n${FROM_2}\nSubject: two\n\nlast`;
    const whole = await read(new Blob([mbox]));
    expect(whole).toHaveLength(2);
    for (let at = 1; at < mbox.length; at++) {
      expect(await read(chunked([mbox.slice(0, at), mbox.slice(at)]).file)).toEqual(whole);
    }
    expect(await read(chunked([...mbox]).file)).toEqual(whole);
  });

  it("says how many bytes it has read after each chunk", async () => {
    const onProgress = vi.fn();
    await read(chunked([`${FROM_1}\nSub`, "ject: one\n", "\nBody"]).file, 1000, onProgress);
    expect(onProgress.mock.calls).toEqual([[FROM_1.length + 4], [FROM_1.length + 14], [FROM_1.length + 19]]);
  });

  it("stops reading the file when its reader stops early", async () => {
    const { file, cancel } = chunked([`${FROM_1}\nSubject: one\n\n`, `${FROM_2}\nSubject: two\n\n`, `${FROM_1}\nSubject: three\n`]);
    const seen: MboxItem[] = [];
    for await (const item of readMbox(file, 1000)) {
      seen.push(item);
      break;
    }
    expect(seen).toHaveLength(1);
    expect(cancel).toHaveBeenCalled();
  });
});

describe("looksLikeMbox", () => {
  it("is true for a file that starts with a From_ line", async () => {
    expect(await looksLikeMbox(new Blob([`${FROM_1}\n`]))).toBe(true);
    expect(await looksLikeMbox(new Blob(["Subject: x\n"]))).toBe(false);
    expect(await looksLikeMbox(new Blob(["From"]))).toBe(false);
  });
});
