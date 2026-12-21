// Edge cases of the category rules: list headers, Auto-Submitted, Precedence,
// campaign headers and odd From addresses.

import { describe, expect, it } from "vitest";
import { categorize } from "@flaremail/core/mail/categories";

const category = (headers: string[], from: string | null, subject = "Hi") =>
  categorize({ header: `${headers.join("\r\n")}\r\n\r\n`, from, subject });

describe("categories", () => {
  it("count a list as a forum only when members may post to it", () => {
    expect(category(["List-Post: NO"], "news@x.test", "Weekly")).toBe("updates");
    expect(category(["List-Post: no (posting not allowed)"], "bob@x.test")).toBeNull();
    expect(category(["List-Post: nothing"], "bob@x.test")).toBe("forums");
    expect(category(["X-Google-Group-Id: 1"], "bob@x.test")).toBe("forums");
    expect(category(["Mailing-List: list x"], "bob@x.test")).toBe("forums");
  });

  it("leave replies from programs in Primary, before anything else marks them automated", () => {
    expect(category(["Auto-Submitted: auto-replied"], "noreply@x.test", "50% off")).toBeNull();
    expect(category(["Precedence: bulk"], "Postmaster@x.test")).toBeNull();
  });

  it("know automated mail by Auto-Submitted, Precedence and List-Unsubscribe", () => {
    expect(category(["Auto-Submitted: Auto-Generated"], "bob@x.test", "Your build")).toBe("updates");
    expect(category(["Precedence: LIST"], "bob@x.test")).toBe("updates");
    expect(category(["Precedence: junk"], "bob@x.test")).toBeNull();
    expect(category(["List-Unsubscribe: <https://x>"], "bob@x.test", "Receipt for your payment")).toBe("purchases");
    expect(category(["Precedence: bulk"], null)).toBe("updates");
  });

  it("count a campaign as a promotion unless it is a purchase", () => {
    expect(category(["X-MC-User: abc"], "bob@x.test", "Hello")).toBe("promotions");
    expect(category(["X-Mailer: Klaviyo"], "bob@x.test", "Your order has shipped")).toBe("purchases");
  });

  it("read the sender's domain only after an @ that is not the first character", () => {
    expect(category([], "noreply")).toBe("updates");
    expect(category([], "@facebook.com")).toBeNull();
    expect(category([], "x@mail.linkedin.com")).toBe("social");
  });
});
