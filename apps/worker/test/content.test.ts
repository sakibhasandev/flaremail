// The addresses parseContent reads for display: Reply-To and Bcc, with groups flattened.

import { describe, expect, it } from "vitest";
import { parseContent } from "@flaremail/core/mail/content";
import { mime } from "./helpers";

const parsed = async (headers: string[]) => {
  const content = await parseContent(mime(["From: a@x.test", ...headers, "Subject: s", "", "body"]));
  return { replyTo: content.replyTo, bcc: content.bcc };
};

describe("displayed addresses", () => {
  it("flatten groups and give a missing name as null", async () => {
    expect(await parsed(['Reply-To: Team: a@x.test, "B" <b@x.test>;', "Bcc: c@x.test, Dee <d@x.test>"])).toEqual({
      replyTo: [
        { name: null, address: "a@x.test" },
        { name: "B", address: "b@x.test" },
      ],
      bcc: [
        { name: null, address: "c@x.test" },
        { name: "Dee", address: "d@x.test" },
      ],
    });
  });

  it("leave out empty groups and entries without an address", async () => {
    expect(await parsed(['Reply-To: <>, G:;, "" <e@x.test>'])).toEqual({ replyTo: [{ name: null, address: "e@x.test" }], bcc: [] });
  });

  it("are empty when the header has none", async () => {
    expect(await parsed([])).toEqual({ replyTo: [], bcc: [] });
  });
});
