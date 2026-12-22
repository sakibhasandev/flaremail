// Setup: mailboxes for other people.

import { useState } from "react";
import type { Role } from "@flaremail/api";
import { Plus, Trash2, Users } from "../icons";
import { isEmail, isLocalPart, newPerson, suggestLocal, type Plan } from "../../lib/onboarding";
import { Avatar, Button, Card, Field, IconButton, IconTile, Input, Notice, Select } from "../ui";
import { AddressField } from "./AddressField";
import { StepHeader, type StepProps } from "./step";

const ROLE_ITEMS: { value: Role; label: string }[] = [
  { value: "member", label: "Member" },
  { value: "domain_admin", label: "Admin of this domain" },
  { value: "owner", label: "Owner" },
];

export function PeopleStep({ plan, update }: StepProps) {
  // The person just added, whose name field takes focus.
  const [added, setAdded] = useState<string | null>(null);
  const setPerson = (key: string, patch: Partial<Plan["people"][number]>) =>
    update({ people: plan.people.map((p) => (p.key === key ? { ...p, ...patch } : p)) });
  const addPerson = () => {
    const p = newPerson();
    setAdded(p.key);
    update({ people: [...plan.people, p] });
  };
  return (
    <>
      <StepHeader title="People">
        <p>
          Add the people who will use this flaremail, or skip this and add them later under Admin → People. They sign in with a code that
          Cloudflare emails to their sign-in address, so use an address they read today, outside {plan.domain}.
        </p>
      </StepHeader>
      <div className="flex flex-col gap-4">
        {plan.people.length === 0 && (
          <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-line-strong px-6 py-10 text-center">
            <IconTile tone="neutral">
              <Users />
            </IconTile>
            <div>
              <p className="text-sm font-medium">Just you so far</p>
              <p className="mt-0.5 text-[13px] text-muted">Each person can get an address of their own, or share yours.</p>
            </div>
            <Button onClick={addPerson}>
              <Plus className="size-4" aria-hidden /> Add a person
            </Button>
          </div>
        )}
        {plan.people.map((p, i) => {
          const local = p.local || suggestLocal(p.name, p.email);
          const title = p.name.trim() || `Person ${i + 1}`;
          return (
            <Card key={p.key} className="p-4 sm:p-5">
              <div className="mb-4 flex items-center gap-3">
                <Avatar name={p.name.trim() || p.email || "?"} size="sm" />
                <div className="min-w-0 flex-1">
                  <h2 className="truncate text-sm font-medium">{title}</h2>
                  <p className="truncate text-xs text-muted">
                    {p.mailbox === "own" && isLocalPart(local)
                      ? `${local}@${plan.domain}`
                      : p.mailbox === "shared"
                        ? `Shares ${plan.ownerLocal}@${plan.domain}`
                        : "No mailbox yet"}
                  </p>
                </div>
                <IconButton label={`Remove ${title}`} onClick={() => update({ people: plan.people.filter((x) => x.key !== p.key) })}>
                  <Trash2 className="size-4" />
                </IconButton>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Name">
                  <Input value={p.name} autoFocus={p.key === added} onChange={(e) => setPerson(p.key, { name: e.target.value })} />
                </Field>
                <Field label="Sign-in address" error={p.email && !isEmail(p.email) ? "Enter an email address." : undefined}>
                  <Input type="email" value={p.email} onChange={(e) => setPerson(p.key, { email: e.target.value })} />
                </Field>
                <Select<Role> label="Role" value={p.role} onValueChange={(role) => setPerson(p.key, { role })} items={ROLE_ITEMS} />
                <Select<"own" | "shared" | "none">
                  label="Mailbox"
                  value={p.mailbox}
                  onValueChange={(mailbox) => setPerson(p.key, { mailbox, local })}
                  items={[
                    { value: "own", label: "Their own address" },
                    { value: "shared", label: `Share ${plan.ownerLocal}@${plan.domain}` },
                    { value: "none", label: "None for now" },
                  ]}
                />
                {p.mailbox === "own" && (
                  <div className="sm:col-span-2">
                    <AddressField label="Their address" domain={plan.domain} value={local} onChange={(v) => setPerson(p.key, { local: v })} />
                  </div>
                )}
              </div>
              {p.email.trim().toLowerCase().endsWith(`@${plan.domain}`) && (
                <div className="mt-3">
                  <Notice tone="warn">Use a sign-in address outside {plan.domain}: whoever reads that mailbox could sign in as them.</Notice>
                </div>
              )}
            </Card>
          );
        })}
        {plan.people.length > 0 && (
          <div>
            <Button onClick={addPerson}>
              <Plus className="size-4" aria-hidden /> Add another person
            </Button>
          </div>
        )}
      </div>
    </>
  );
}

export function peopleReady(plan: Plan): boolean {
  const emails = new Set([plan.ownerEmail.trim().toLowerCase()]);
  const locals = new Set([plan.ownerLocal]);
  for (const p of plan.people) {
    const email = p.email.trim().toLowerCase();
    if (!isEmail(email) || emails.has(email)) return false;
    emails.add(email);
    if (p.mailbox === "own") {
      const local = p.local || suggestLocal(p.name, p.email);
      if (!isLocalPart(local) || locals.has(local)) return false;
      locals.add(local);
    }
  }
  return true;
}

/** Fills in each person's address from their name when it was left as suggested. */
export function settlePeople(plan: Plan): Plan["people"] {
  return plan.people.map((p) => ({ ...p, local: p.local || suggestLocal(p.name, p.email) }));
}
