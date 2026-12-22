// Setup: how to make the API token.

import type { ReactNode } from "react";
import { TOKEN_URL } from "../../lib/onboarding";
import { ExternalA } from "./step";

/** How to make the API token, for when it is missing or lost, as numbered steps. */
export function TokenHelp() {
  const steps: ReactNode[] = [
    <>
      <ExternalA href={TOKEN_URL}>Create a token with flaremail's permissions</ExternalA>. The page ticks all of them. Leave it on all zones, or
      pick the ones you will use.
    </>,
    <>
      Set it as the <code className="rounded bg-subtle px-1 py-0.5 font-mono text-[12px] text-fg">FLAREMAIL_CF_API_TOKEN</code> secret in the
      Worker's settings, under Settings → Variables and Secrets.
    </>,
    <>Reload this page.</>,
  ];
  return (
    <ol className="flex flex-col gap-3 text-sm text-muted">
      {steps.map((s, i) => (
        <li key={i} className="flex gap-3">
          <span className="grid size-6 shrink-0 place-items-center rounded-full bg-subtle text-xs font-medium text-fg" aria-hidden>
            {i + 1}
          </span>
          <span className="min-w-0 pt-0.5 leading-relaxed">{s}</span>
        </li>
      ))}
    </ol>
  );
}
