import { describe, expect, it } from "vitest";
import { githubRepo } from "./github-copy";

describe("githubRepo", () => {
  it("reads owner/name from the remotes a checkout can have, leaving any credential out", () => {
    expect(githubRepo("https://github.com/you/flaremail.git")).toBe("you/flaremail");
    expect(githubRepo("https://github.com/you/flaremail")).toBe("you/flaremail");
    expect(githubRepo("git@github.com:you/my-mail.git")).toBe("you/my-mail");
    expect(githubRepo("https://x-access-token:ghs_secret@github.com/you/flaremail.git")).toBe("you/flaremail");
  });

  it("gives null for anything that is not a repository on GitHub", () => {
    expect(githubRepo("https://gitlab.com/you/flaremail.git")).toBeNull();
    expect(githubRepo("/home/you/flaremail")).toBeNull();
  });
});
