import { describe, expect, it } from "vitest";
import type { AssistantMessage, AssistantSource } from "@flaremail/api";
import type { UIMessage } from "ai";
import { chatErrorMessage, knownSources, parseAnswer, parseLine, stepLabel, stepsOf, textOf, toUiMessage } from "./assistant";

const source = (id: string, subject = "Estimate for the bathroom"): AssistantSource => ({
  id,
  thread_id: `thr_${id}`,
  folder_id: 1,
  from: "Mike Rossi <mike@rossi.test>",
  subject,
  date: 0,
});

describe("parseLine", () => {
  it("splits out citations and keeps them close to what they cite", () => {
    expect(parseLine("He comes on Thursday [msg_abc123]. It costs $1,240 [ msg_def456 ]")).toEqual([
      { kind: "text", text: "He comes on Thursday" },
      { kind: "cite", id: "msg_abc123" },
      { kind: "text", text: ". It costs $1,240" },
      { kind: "cite", id: "msg_def456" },
    ]);
  });

  it("takes out Markdown's bold and code marks, and leaves links as text", () => {
    expect(parseLine("**Due:** `EUR 38.42` see [here](https://evil.test)")).toEqual([
      { kind: "text", text: "Due: EUR 38.42 see [here](https://evil.test)" },
    ]);
  });

  it("does not treat other bracketed text as a citation", () => {
    expect(parseLine("[thr_abc] [1] [msg_]")).toEqual([{ kind: "text", text: "[thr_abc] [1] [msg_]" }]);
  });
});

describe("parseAnswer", () => {
  it("makes paragraphs and lists, with a lead-in line before a list", () => {
    const blocks = parseAnswer("You have two bills:\n- Power, $132.17 [msg_a]\n- Hosting, EUR 38.42 [msg_b]\n\n## Next\nPay by Friday.");
    expect(blocks.map((b) => b.kind)).toEqual(["paragraph", "list", "paragraph"]);
    expect(blocks[1]).toEqual({
      kind: "list",
      items: [
        [
          { kind: "text", text: "Power, $132.17" },
          { kind: "cite", id: "msg_a" },
        ],
        [
          { kind: "text", text: "Hosting, EUR 38.42" },
          { kind: "cite", id: "msg_b" },
        ],
      ],
    });
    expect(blocks[2]).toEqual({ kind: "paragraph", lines: [[{ kind: "text", text: "Next" }], [{ kind: "text", text: "Pay by Friday." }]] });
  });

  it("treats nested and numbered items as items", () => {
    const blocks = parseAnswer("1. First\n  - Inner\n2) Second");
    expect(blocks).toEqual([
      { kind: "list", items: [[{ kind: "text", text: "First" }], [{ kind: "text", text: "Inner" }], [{ kind: "text", text: "Second" }]] },
    ]);
  });

  it("holds back a citation still being written while the answer streams", () => {
    expect(parseAnswer("He comes on Thursday [msg_ab", true)).toEqual([{ kind: "paragraph", lines: [[{ kind: "text", text: "He comes on Thursday" }]] }]);
    expect(parseAnswer("He comes on Thursday [msg_ab", false)[0]).toEqual({
      kind: "paragraph",
      lines: [[{ kind: "text", text: "He comes on Thursday [msg_ab" }]],
    });
  });
});

describe("messages", () => {
  const kept: AssistantMessage = {
    id: "a1",
    role: "assistant",
    text: "Thursday at 9am [msg_a].",
    steps: [
      { tool: "search_messages", input: { query: "plumb" }, sources: [source("msg_a"), source("msg_b", "Re: Estimate")] },
      { tool: "get_message", input: { message_id: "msg_x" }, sources: [], error: "No message with that ID." },
    ],
    created_at: 0,
  };

  it("shows a kept answer as the chat holds a streamed one", () => {
    const ui = toUiMessage(kept);
    expect(textOf(ui)).toBe("Thursday at 9am [msg_a].");
    expect(stepsOf(ui)).toEqual([
      { key: "a1-0", tool: "search_messages", input: { query: "plumb" }, sources: [source("msg_a"), source("msg_b", "Re: Estimate")], state: "done" },
      { key: "a1-1", tool: "get_message", input: { message_id: "msg_x" }, sources: [], state: "failed", error: "No message with that ID." },
    ]);
  });

  it("knows the messages any answer in the conversation found, for later answers to cite", () => {
    const question: UIMessage = { id: "q2", role: "user", parts: [{ type: "text", text: "And the cost?" }] };
    const later: UIMessage = { id: "a2", role: "assistant", parts: [{ type: "text", text: "$1,240 [msg_a]." }] };
    expect([...knownSources([toUiMessage(kept), question, later]).keys()]).toEqual(["msg_a", "msg_b"]);
  });

  it("counts a tool that is still running", () => {
    const running = {
      id: "a3",
      role: "assistant",
      parts: [{ type: "tool-search_messages", toolCallId: "c1", state: "input-available", input: { query: "rent" } }],
    } as unknown as UIMessage;
    const [step] = stepsOf(running);
    expect(step!.state).toBe("running");
    expect(stepLabel(step!)).toBe("Searching for “rent”");
  });

  it("reads each state of a streamed tool part, and dynamic tools by name", () => {
    const streamed = {
      id: "a4",
      role: "assistant",
      parts: [
        { type: "step-start" },
        { type: "dynamic-tool", toolName: "get_thread", toolCallId: "c1", state: "output-available", input: "not an object", output: { sources: [source("msg_a"), { id: 7 }] } },
        { type: "dynamic-tool", toolCallId: "c2", state: "input-streaming" },
        { type: "tool-get_message", toolCallId: "c3", state: "output-available", input: null, output: { sources: "none", error: "No message with that ID." } },
        { type: "tool-list_messages", toolCallId: "c4", state: "output-denied", input: { folder: "sent" }, errorText: "Denied." },
        { type: "tool-list_folders", toolCallId: "c5", state: "output-available", input: {}, output: null },
        { type: "text", text: "Here it is." },
      ],
    } as unknown as UIMessage;
    expect(stepsOf(streamed)).toEqual([
      { key: "c1", tool: "get_thread", input: {}, sources: [source("msg_a")], state: "done" },
      { key: "c2", tool: "", input: {}, sources: [], state: "running" },
      { key: "c3", tool: "get_message", input: {}, sources: [], state: "failed", error: "No message with that ID." },
      { key: "c4", tool: "list_messages", input: { folder: "sent" }, sources: [], state: "failed", error: "Denied." },
      { key: "c5", tool: "list_folders", input: {}, sources: [], state: "done" },
    ]);
  });
});

describe("stepLabel", () => {
  const step = (tool: string, input: Record<string, unknown>, sources: AssistantSource[] = []) =>
    stepLabel({ key: "k", tool, input, sources, state: "done" });

  it("says what each step did", () => {
    expect(step("search_messages", { query: "plumber quote" })).toBe("Searched for “plumber quote”");
    expect(step("list_messages", { folder: "all" })).toBe("Looked in all mail");
    expect(step("list_messages", {})).toBe("Looked in Inbox");
    expect(step("get_message", { message_id: "msg_a" }, [source("msg_a")])).toBe("Read “Estimate for the bathroom”");
    expect(step("get_thread", { thread_id: "t" })).toBe("Read a conversation");
    expect(step("list_folders", {})).toBe("Looked at your folders");
    expect(step("list_messages", { folder: "sent" })).toBe("Looked in Sent");
    expect(step("get_thread", { thread_id: "t" }, [source("msg_a", "  Re: Estimate ")])).toBe("Read the conversation “Re: Estimate”");
    expect(step("get_message", { message_id: "msg_a" }, [source("msg_a", " ")])).toBe("Read a message");
    expect(step("search_messages", { query: 3 })).toBe("Searched for “”");
  });

  it("says what each step is doing while it runs", () => {
    const running = (tool: string, input: Record<string, unknown> = {}) => stepLabel({ key: "k", tool, input, sources: [], state: "running" });
    expect(running("search_messages", { query: " rent " })).toBe("Searching for “rent”");
    expect(running("list_messages", { folder: "all" })).toBe("Looking in all mail");
    expect(running("get_message")).toBe("Reading a message");
    expect(running("get_thread")).toBe("Reading a conversation");
    expect(running("list_folders")).toBe("Looking at your folders");
    expect(running("summarize")).toBe("Working");
  });

  it("says only that a tool it does not know is done, whatever its name", () => {
    for (const tool of ["summarize", "", "constructor", "toString", "__proto__", "hasOwnProperty"]) expect(step(tool, {})).toBe("Done");
  });
});

describe("chatErrorMessage", () => {
  it("shows the API's own message, or a plain one when the server cannot be reached", () => {
    const api = new Error(JSON.stringify({ error: { code: "conflict", message: "This conversation is full. Start a new one to ask more." } }));
    expect(chatErrorMessage(api)).toBe("This conversation is full. Start a new one to ask more.");
    expect(chatErrorMessage(new TypeError("Failed to fetch"))).toBe("Could not reach the server. Check your connection.");
    expect(chatErrorMessage(new Error("Workers AI did not answer. Try again in a moment."))).toBe("Workers AI did not answer. Try again in a moment.");
  });
});
