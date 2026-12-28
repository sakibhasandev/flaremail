// The IMAP client that imports use, against servers scripted line by line:
// how it tokenizes responses, sends literals, reacts to BYE, signs in and
// reads FETCH responses.

import { describe, expect, it } from "vitest";
import { ImapClient, ImapError, parseValues, type Transport } from "@flaremail/core/import/imap";

const enc = new TextEncoder();
const dec = new TextDecoder();

type Reply = string | (string | Uint8Array)[];

/**
 * A server that sends `greeting`, then answers each line the client sends
 * with `answer(line)`. It records the lines, with literals joined to the
 * line they end, as the bytes arrive.
 */
function scripted(greeting: string, answer: (line: string) => Reply = () => []): { transport: Transport; lines: string[] } {
  const pending: Uint8Array[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  let input = "";
  const lines: string[] = [];
  const send = (reply: Reply) => {
    for (const p of typeof reply === "string" ? [reply] : reply) pending.push(typeof p === "string" ? enc.encode(p) : p);
    wake?.();
  };
  send(greeting);
  const transport: Transport = {
    async read() {
      while (pending.length === 0) {
        if (closed) return null;
        await new Promise<void>((resolve) => (wake = resolve));
        wake = null;
      }
      return pending.shift()!;
    },
    async write(bytes) {
      input += dec.decode(bytes);
      let end: number;
      while ((end = input.indexOf("\r\n")) >= 0) {
        const line = input.slice(0, end);
        input = input.slice(end + 2);
        lines.push(line);
        send(answer(line));
      }
    },
    async close() {
      closed = true;
      wake?.();
    },
  };
  return { transport, lines };
}

/** Answers lines found in `replies`, and nothing else. */
const by = (replies: Record<string, Reply>) => (line: string) => replies[line] ?? [];

const open = (transport: Transport) => ImapClient.open({ host: "imap.test", port: 993, security: "tls" }, transport);

describe("IMAP values", () => {
  it("reads nested lists, and closes a list the response leaves open", () => {
    expect(parseValues(["((a b) (c (d))) () (e"])).toEqual([
      [
        ["a", "b"],
        ["c", ["d"]],
      ],
      [],
      ["e"],
    ]);
  });

  it("reads NIL in any case, but not quoted or as part of an atom", () => {
    expect(parseValues(['NIL nil Nil "NIL" NILS (NIL)'])).toEqual([null, null, null, "NIL", "NILS", [null]]);
  });

  it("reads quoted strings with escapes, empty ones and unterminated ones", () => {
    expect(parseValues(['"a \\"b\\" \\\\ c" "" "un\\x" "open'])).toEqual(['a "b" \\ c', "", "unx", "open"]);
    expect(parseValues(['"ends in \\'])).toEqual(["ends in \\"]);
    expect(parseValues(['x"y" "z"'])).toEqual(['x"y"', "z"]);
  });

  it("keeps brackets in an atom whole, with their spaces and parentheses", () => {
    expect(parseValues(["BODY[HEADER.FIELDS (MESSAGE-ID FROM)]<0> BODY[] x]y z [open (a b)"])).toEqual([
      "BODY[HEADER.FIELDS (MESSAGE-ID FROM)]<0>",
      "BODY[]",
      "x]y",
      "z",
      "[open (a b)",
    ]);
    expect(parseValues(["FLAGS(\\Seen)UID"])).toEqual(["FLAGS", ["\\Seen"], "UID"]);
  });

  it("puts each literal where its marker was, with or without LITERAL+", () => {
    const abc = enc.encode("abc");
    const de = enc.encode("de");
    expect(parseValues(["A {3}", abc, " B {2+}", de, " C"])).toEqual(["A", abc, "B", de, "C"]);
    expect(parseValues(["(X {3}", abc, ")"])).toEqual([["X", abc]]);
    expect(parseValues(["X{3}", abc, "Y"])).toEqual(["X", abc, "Y"]);
    // Only a marker at the end of a segment stands for a literal.
    expect(parseValues(["{3} x"])).toEqual(["{3}", "x"]);
  });

  it("always moves forward past stray characters", () => {
    expect(parseValues([") a ) "])).toEqual(["", "a", ""]);
    // A NUL with no literal for it reads as an empty literal.
    expect(parseValues(["a \u0000 b"])).toEqual(["a", new Uint8Array(), "b"]);
    expect(parseValues([""])).toEqual([]);
  });

  it("starts where it is told", () => {
    expect(parseValues(["1 FETCH (UID 2)"], "1 FETCH ".length)).toEqual([["UID", "2"]]);
  });
});

describe("IMAP commands", () => {
  it("waits for the go-ahead before sending a literal, keeping what comes before it", async () => {
    const server = scripted(
      "* OK [CAPABILITY IMAP4rev1] ready\r\n",
      by({
        "A1 APPEND INBOX {5}": "* 3 EXISTS\r\n+ go ahead\r\n",
        "hello {2}": "+ again\r\n",
        "hi (\\Seen)": "* 4 EXISTS\r\nA1 OK [CAPABILITY IMAP4rev1 IDLE] APPEND done\r\n",
      }),
    );
    const client = await open(server.transport);
    const untagged = await client.command("APPEND", "INBOX", { literal: "hello" }, { literal: enc.encode("hi") }, "(\\Seen)");
    expect(untagged.map((r) => r.text)).toEqual(["3 EXISTS", "4 EXISTS"]);
    expect(server.lines).toEqual(["A1 APPEND INBOX {5}", "hello {2}", "hi (\\Seen)"]);
    // The capabilities in the tagged answer replace the old ones.
    expect(client.has("idle")).toBe(true);
  });

  it("sends literals at once when the server has LITERAL+", async () => {
    const server = scripted("* OK [CAPABILITY IMAP4rev1 LITERAL+] ready\r\n", by({ yo: "A1 OK done\r\n" }));
    const client = await open(server.transport);
    expect(await client.command("APPEND", "INBOX", { literal: enc.encode("hi") }, { literal: "yo" })).toEqual([]);
    expect(server.lines).toEqual(["A1 APPEND INBOX {2+}", "hi {2+}", "yo"]);
  });

  it("sends a username that cannot be quoted as a literal, and quotes the password", async () => {
    const server = scripted(
      "* OK [CAPABILITY IMAP4rev1] ready\r\n",
      by({
        "A1 LOGIN {5}": "+ go ahead\r\n",
        'josé "p\\"w\\\\"': "A1 OK LOGIN done\r\n",
        "A2 CAPABILITY": "* CAPABILITY IMAP4rev1 X-GM-EXT-1\r\nA2 OK done\r\n",
      }),
    );
    const client = await open(server.transport);
    await client.login("josé", 'p"w\\');
    expect(server.lines).toEqual(["A1 LOGIN {5}", 'josé "p\\"w\\\\"', "A2 CAPABILITY"]);
    expect(client.isGmail).toBe(true);
  });

  it("fails without sending the literal when the server refuses it", async () => {
    const login = scripted("* OK [CAPABILITY IMAP4rev1] ready\r\n", by({ "A1 LOGIN {5}": "A1 NO [AUTHENTICATIONFAILED] Unknown user\r\n" }));
    const client = await open(login.transport);
    await expect(client.login("josé", "pw")).rejects.toMatchObject({ kind: "auth", message: "[AUTHENTICATIONFAILED] Unknown user" });
    expect(login.lines).toEqual(["A1 LOGIN {5}"]);

    const append = scripted("* OK [CAPABILITY IMAP4rev1] ready\r\n", by({ "A1 APPEND INBOX {1}": "A1 BAD Too big\r\n" }));
    const other = await open(append.transport);
    await expect(other.command("APPEND", "INBOX", { literal: "x" })).rejects.toMatchObject({ kind: "protocol", message: "APPEND failed: Too big" });
  });

  it("tells failures apart: limits, sign-ins and other answers", async () => {
    const server = scripted(
      "* OK [CAPABILITY IMAP4rev1 LITERAL+] ready\r\n",
      by({
        "A1 UID FETCH 1 (BODY.PEEK[])": "A1 NO [OVERQUOTA] Account exceeded command or bandwidth limits.\r\n",
        "A2 SELECT INBOX": "A2 NO [AUTHORIZATIONFAILED] Not allowed\r\n",
        "A3 LOGIN a b": "A3 NO\r\n",
        "A4 NOOP": "A4 BAD Unknown\r\n",
        "A5 {1+}": [],
        x: "A5 BAD what\r\n",
        "A6 LOGIN a b": "A6 NO [AUTHENTICATIONFAILED] Too many failed attempts, try again later\r\n",
        "A7 LOGIN a b": "A7 NO [UNAVAILABLE] Temporary problem, try again later\r\n",
      }),
    );
    const client = await open(server.transport);
    await expect(client.command("UID", "FETCH", "1", "(BODY.PEEK[])")).rejects.toMatchObject({
      kind: "limit",
      message: "[OVERQUOTA] Account exceeded command or bandwidth limits.",
    });
    await expect(client.command("SELECT", "INBOX")).rejects.toMatchObject({ kind: "auth", message: "[AUTHORIZATIONFAILED] Not allowed" });
    await expect(client.command("LOGIN", "a", "b")).rejects.toMatchObject({ kind: "auth", message: "The server refused the username or password." });
    await expect(client.command("NOOP")).rejects.toMatchObject({ kind: "protocol", message: "NOOP failed: Unknown" });
    // A command that starts with a literal is named "command".
    await expect(client.command({ literal: "x" })).rejects.toMatchObject({ kind: "protocol", message: "command failed: what" });
    // The server's own code for a refused sign-in outranks wording that reads like a limit, which
    // would have the import sign in again every hour. Without the code, the wording still decides.
    await expect(client.command("LOGIN", "a", "b")).rejects.toMatchObject({ kind: "auth" });
    await expect(client.command("LOGIN", "a", "b")).rejects.toMatchObject({ kind: "limit" });
  });

  it("reads capabilities from both kinds of answer, and passes over lines for no one", async () => {
    const server = scripted(
      "* OK [CAPABILITY IMAP4rev1] ready\r\n",
      by({
        "A1 NOOP": "+ stray\r\nA7 OK not ours\r\n* CAPABILITY IMAP4rev1 LITERAL+\r\n* 2 RECENT\r\nA1 OK done\r\n",
        "A2 NOOP": "* CAPABILITY IMAP4rev1 LITERAL+\r\nA2 OK [CAPABILITY IMAP4rev1 X-GM-EXT-1] done\r\n",
      }),
    );
    const client = await open(server.transport);
    expect((await client.command("NOOP")).map((r) => [r.tag, r.text])).toEqual([
      ["*", "CAPABILITY IMAP4rev1 LITERAL+"],
      ["*", "2 RECENT"],
    ]);
    expect(client.has("LITERAL+")).toBe(true);
    await client.command("NOOP");
    expect(client.has("LITERAL+")).toBe(false);
    expect(client.isGmail).toBe(true);
  });

  it("ends the session when the server says BYE, except to LOGOUT", async () => {
    const limited = scripted("* OK ready\r\n", by({ "A1 NOOP": "* BYE [UNAVAILABLE] Maintenance\r\n" }));
    const client = await open(limited.transport);
    await expect(client.command("NOOP")).rejects.toMatchObject({ kind: "limit", message: "The server ended the session: [UNAVAILABLE] Maintenance" });
    await expect(client.command("NOOP")).rejects.toMatchObject({ kind: "connection", message: "The connection is closed." });
    expect(limited.lines).toEqual(["A1 NOOP"]);

    const idle = scripted("* OK ready\r\n", by({ "A1 NOOP": "* BYE Idle for too long\r\n" }));
    await expect((await open(idle.transport)).command("NOOP")).rejects.toMatchObject({
      kind: "connection",
      message: "The server ended the session: Idle for too long",
    });

    const bye = scripted("* OK ready\r\n", by({ "A1 LOGOUT": "* BYE Logging out\r\nA1 OK done\r\n" }));
    expect((await (await open(bye.transport)).command("LOGOUT")).map((r) => r.text)).toEqual(["BYE Logging out"]);
  });

  it("fails when the server closes the connection in the middle of an answer", async () => {
    const server = scripted("* OK ready\r\n", by({ "A1 NOOP": "* 1 EXI" }));
    const client = await open(server.transport);
    const failed = expect(client.command("NOOP")).rejects.toMatchObject({ kind: "connection", message: "The server closed the connection." });
    await server.transport.close();
    await failed;
  });
});

describe("signing in", () => {
  // "\0me\0pw" in base64.
  const token = "AG1lAHB3";

  it("sends AUTHENTICATE PLAIN's credentials after the go-ahead when the server lacks SASL-IR", async () => {
    const server = scripted(
      "* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] ready\r\n",
      by({
        "A1 AUTHENTICATE PLAIN": "+ \r\n",
        [token]: "* OK still here\r\nA1 OK [CAPABILITY IMAP4rev1 AUTH=PLAIN X-GM-EXT-1] Signed in\r\n",
        "A2 CAPABILITY": "A2 OK done\r\n",
      }),
    );
    const client = await open(server.transport);
    await client.login("me", "pw");
    expect(server.lines).toEqual(["A1 AUTHENTICATE PLAIN", token, "A2 CAPABILITY"]);
    // Read from the tagged answer, as the CAPABILITY that followed listed none.
    expect(client.isGmail).toBe(true);
  });

  it("answers every go-ahead, and fails when the server refuses the credentials", async () => {
    let asked = 0;
    const server = scripted("* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] ready\r\n", (line) => {
      if (line === "A1 AUTHENTICATE PLAIN") return "+\r\n";
      if (++asked === 1) return "+ once more\r\n";
      return "A1 NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n";
    });
    const client = await open(server.transport);
    // The server asked twice, so the token went twice.
    const login = client.login("me", "pw");
    await expect(login).rejects.toBeInstanceOf(ImapError);
    await expect(login).rejects.toMatchObject({ kind: "auth", message: "[AUTHENTICATIONFAILED] Invalid credentials (Failure)" });
    expect(server.lines).toEqual(["A1 AUTHENTICATE PLAIN", token, token]);
  });

  it("encodes the credentials as UTF-8, and asks for capabilities first when the greeting had none", async () => {
    const utf8 = "AG1lAHDDpHNzd8O2cmQ=";
    const server = scripted(
      "* OK ready\r\n",
      by({
        "A1 CAPABILITY": "* CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR\r\nA1 OK done\r\n",
        [`A2 AUTHENTICATE PLAIN ${utf8}`]: "A2 OK done\r\n",
        "A3 CAPABILITY": "* CAPABILITY IMAP4rev1\r\nA3 OK done\r\n",
      }),
    );
    const client = await open(server.transport);
    await client.login("me", "pässwörd");
    expect(server.lines).toEqual(["A1 CAPABILITY", `A2 AUTHENTICATE PLAIN ${utf8}`, "A3 CAPABILITY"]);
  });

  it("refuses to send a password where the server forbids it", async () => {
    const server = scripted("* OK [CAPABILITY IMAP4rev1 LOGINDISABLED STARTTLS] ready\r\n");
    const client = await open(server.transport);
    await expect(client.login("me", "pw")).rejects.toMatchObject({
      kind: "auth",
      message: "The server does not allow signing in with a password on this connection.",
    });
    expect(server.lines).toEqual([]);
  });
});

describe("reading fetched messages", () => {
  const header = enc.encode("Message-ID: <folded@\r\n example.com>\r\n\r\n");
  const body = enc.encode("Subject: x\r\n\r\ncafé (closing paren) )\r\n* 9 FETCH (UID 99)\r\n");
  const fetchLine = "A1 UID FETCH 1:* (UID FLAGS INTERNALDATE RFC822.SIZE X-GM-MSGID X-GM-LABELS BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)] BODY.PEEK[])";
  const reply = [
    "* 5 EXISTS\r\n",
    // A line may arrive in pieces.
    '* 1 FETCH (UID 10 FLAGS (\\Seen "" \\Flagged) INTERNALDATE "17-Jul-1996 02:44:25 -0700" RFC822.SIZE 42 X-GM-MSGID 1278455344230334865',
    ` X-GM-LABELS (\\Inbox "Work/Big \\"Deal\\"" NIL Caf&AOk-) BODY[HEADER.FIELDS (MESSAGE-ID)] {${header.length}}\r\n`,
    header,
    ` BODY[] {${body.length}}\r\n`,
    body,
    ")\r\n",
    "* 2 FETCH (FLAGS (\\Seen))\r\n",
    '* 3 FETCH (uid 11 flags () internaldate "not a date" rfc822.size 7',
    ' body[header.fields (message-id)] "Message-ID: no-brackets@x" body[] "Subject: hi" ENVELOPE NIL)\r\n',
    "* 4 FETCH (UID 12 BODY[HEADER.FIELDS (MESSAGE-ID)] {2}\r\n",
    "\r\n",
    " BODY[] NIL UID)\r\n",
    '* 5 FETCH (UID 13 BODY[HEADER.FIELDS (MESSAGE-ID)] "Message-ID: (a comment) <a@b> trailing" BODY[] 7)\r\n',
    "* 6 FETCHED (UID 14)\r\n",
    "A1 OK done\r\n",
  ];
  const empty = { flags: [], internal_date: null, size: null, gmail_message_id: null, gmail_labels: null, message_id: null, raw: null };

  it("reads every item an import asks for, and drops answers without a UID", async () => {
    const server = scripted("* OK [CAPABILITY IMAP4rev1 X-GM-EXT-1] ready\r\n", by({ [fetchLine]: reply }));
    const client = await open(server.transport);
    const messages = await client.fetch("1:*", { body: true, messageId: true });
    expect(server.lines).toEqual([fetchLine]);
    expect(messages).toEqual([
      {
        uid: 10,
        flags: ["\\Seen", "\\Flagged"],
        internal_date: Date.UTC(1996, 6, 17, 9, 44, 25),
        size: 42,
        gmail_message_id: "1278455344230334865",
        gmail_labels: ["\\Inbox", 'Work/Big "Deal"', "Caf&AOk-"],
        message_id: "<folded@example.com>",
        raw: body,
      },
      { ...empty, uid: 11, size: 7, message_id: "no-brackets@x", raw: enc.encode("Subject: hi") },
      { ...empty, uid: 12 },
      { ...empty, uid: 13, message_id: "<a@b>", raw: enc.encode("7") },
    ]);
    expect(messages[0]!.raw).toBeInstanceOf(Uint8Array);
  });

  it("asks only for metadata by default, and Gmail's items only from Gmail", async () => {
    const server = scripted(
      "* OK [CAPABILITY IMAP4rev1] ready\r\n",
      by({ "A1 UID FETCH 5:6 (UID FLAGS INTERNALDATE RFC822.SIZE)": "* 1 FETCH (UID 5 RFC822.SIZE 100)\r\nA1 OK done\r\n" }),
    );
    const client = await open(server.transport);
    expect(await client.fetch("5:6")).toEqual([{ ...empty, uid: 5, size: 100 }]);
  });
});
