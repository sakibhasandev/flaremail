// Setup: the owner's own mailbox.

import { isEmail, isLocalPart, suggestLocal, type Plan } from "../../lib/onboarding";
import { Avatar, Field, Input, Notice } from "../ui";
import { AddressField } from "./AddressField";
import { StepHeader, type StepProps } from "./step";

export function YouStep({ plan, update }: StepProps) {
  const onDomain = plan.ownerEmail.trim().toLowerCase().endsWith(`@${plan.domain}`);
  return (
    <>
      <StepHeader title="You">
        <p>You are the owner: you manage the domain, its mailboxes and its people.</p>
      </StepHeader>
      <div className="flex flex-col gap-5">
        <Field
          label="Your sign-in address"
          hint="You sign in to the web inbox with this address. Use one outside flaremail, such as the address of your Cloudflare account."
          error={plan.ownerEmail && !isEmail(plan.ownerEmail) ? "Enter an email address." : undefined}
        >
          <Input type="email" autoComplete="email" value={plan.ownerEmail} onChange={(e) => update({ ownerEmail: e.target.value })} />
        </Field>
        {onDomain && (
          <Notice tone="warn">
            Sign in with an address outside {plan.domain}. Sign-in codes are sent by email, and until flaremail is set up, mail to{" "}
            {plan.domain} goes nowhere.
          </Notice>
        )}
        <Field label="Your name" hint="Shown on the mail you send.">
          <Input autoComplete="name" value={plan.ownerName} onChange={(e) => {
            const ownerName = e.target.value;
            update({ ownerName, ...(plan.ownerLocal && plan.ownerLocal !== suggestLocal(plan.ownerName, plan.ownerEmail) ? {} : { ownerLocal: suggestLocal(ownerName, plan.ownerEmail) }) });
          }} />
        </Field>
        <AddressField label="Your new address" domain={plan.domain} value={plan.ownerLocal} onChange={(ownerLocal) => update({ ownerLocal })} />
        {isLocalPart(plan.ownerLocal) && <SenderPreview name={plan.ownerName.trim()} address={`${plan.ownerLocal}@${plan.domain}`} />}
      </div>
    </>
  );
}

/** How the owner's mail will look to the people who get it. */
function SenderPreview({ name, address }: { name: string; address: string }) {
  return (
    <div className="rounded-lg border border-line bg-subtle/60 px-4 py-3">
      <p className="mb-2 text-xs text-muted">People see your mail as from</p>
      <div className="flex min-w-0 items-center gap-3">
        <Avatar name={name || address} size="sm" />
        <p className="min-w-0 text-sm break-words">
          {name && <span className="font-medium">{name} </span>}
          <span className={name ? "text-muted" : "font-medium"}>{name ? `<${address}>` : address}</span>
        </p>
      </div>
    </div>
  );
}

export function youReady(plan: Plan): boolean {
  return isEmail(plan.ownerEmail) && isLocalPart(plan.ownerLocal);
}
