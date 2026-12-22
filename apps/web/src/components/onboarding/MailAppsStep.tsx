// Setup: the proxy for mail apps.

import { MailServerSetup } from "../MailServerSetup";
import { StepHeader, type StepProps } from "./step";

/** The proxy's name: mail.<zone>, which mail apps guess, unless the web inbox took it. */
export function suggestMailServer(zone: string, webHostname: string): string {
  return `mail.${zone}` === webHostname.trim().toLowerCase() ? `imap.${zone}` : `mail.${zone}`;
}

export function MailAppsStep({ plan, update }: StepProps) {
  return (
    <>
      <StepHeader title="Mail apps">
        <p>
          The web inbox works on its own. To also use Apple Mail, Outlook, Thunderbird or a phone's mail app, run flaremail's proxy on a
          server of yours. You can skip this and do it later under Admin → Mail apps.
        </p>
      </StepHeader>
      <MailServerSetup
        draft={{ hostname: plan.proxyHostname, ipv4: plan.proxyIpv4, ipv6: plan.proxyIpv6 }}
        onChange={(p) =>
          update({
            ...(p.hostname !== undefined && { proxyHostname: p.hostname }),
            ...(p.ipv4 !== undefined && { proxyIpv4: p.ipv4 }),
            ...(p.ipv6 !== undefined && { proxyIpv6: p.ipv6 }),
          })
        }
      />
    </>
  );
}
