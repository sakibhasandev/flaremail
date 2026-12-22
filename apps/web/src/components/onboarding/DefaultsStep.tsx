// Setup: what new mailboxes start with. Admin's Defaults page has the same fields.

import { useState } from "react";
import { CATEGORIES, type Category } from "@flaremail/api";
import { TAB_CATEGORIES } from "../../lib/display";
import type { Plan } from "../../lib/onboarding";
import { CATEGORY_META } from "../categories";
import { DensityOptions, InboxTypeOptions, ReadingPaneOptions } from "../DisplaySettings";
import { CheckboxControl, cx, Field, Input, Select } from "../ui";
import { Group, StepHeader, type StepProps } from "./step";

const QUOTAS: { value: string; label: string }[] = [
  { value: "none", label: "No limit" },
  { value: String(1e9), label: "1 GB" },
  { value: String(5e9), label: "5 GB" },
  { value: String(15e9), label: "15 GB" },
  { value: String(50e9), label: "50 GB" },
];

/** The deployment's defaults, without the theme. Also on Admin → Defaults. */
export function DefaultsFields({ value, onChange }: { value: Plan["defaults"]; onChange: (patch: Partial<Plan["defaults"]>) => void }) {
  const [limit, setLimit] = useState(String(value.mailbox_daily_send_limit));
  const tabs = (c: Category, on: boolean) =>
    onChange({ inbox_tabs: CATEGORIES.filter((x) => (x === c ? on : value.inbox_tabs.includes(x))) });
  const quotaValue = value.mailbox_quota_bytes === null ? "none" : String(value.mailbox_quota_bytes);
  return (
    <div className="flex flex-col gap-7">
      <Group title="Density" description="How much room each message gets in the list.">
        <div className="max-w-md">
          <DensityOptions value={value.density} onChange={(density) => onChange({ density })} />
        </div>
      </Group>
      <Group title="Reading pane" description="Open a message beside or below the list, or in its place.">
        <div className="max-w-md">
          <ReadingPaneOptions value={value.reading_pane} onChange={(reading_pane) => onChange({ reading_pane })} />
        </div>
      </Group>
      <Group title="Inbox type">
        <div className="max-w-md">
          <InboxTypeOptions value={value.inbox_type} onChange={(inbox_type) => onChange({ inbox_type })} />
        </div>
      </Group>
      <Group title="Inbox tabs" description="Categories with a tab of their own. Other mail shows in Primary.">
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {TAB_CATEGORIES.map((c) => {
            const meta = CATEGORY_META[c];
            const Icon = meta.icon;
            return (
              <label key={c} className="flex cursor-pointer items-center gap-2 text-sm">
                <CheckboxControl checked={value.inbox_tabs.includes(c)} onCheckedChange={(on) => tabs(c, on)} />
                <Icon className={cx("size-4", meta.color)} aria-hidden />
                {meta.label}
              </label>
            );
          })}
        </div>
      </Group>
      <Group title="Images">
        <label className="flex cursor-pointer items-start gap-3 text-sm">
          <CheckboxControl className="mt-0.5" checked={value.show_images} onCheckedChange={(show_images) => onChange({ show_images })} />
          <span>
            Show images in messages automatically
            <span className="block text-[13px] text-muted">Loading them can tell senders when a message was opened.</span>
          </span>
        </label>
      </Group>
      <Group title="New mailboxes">
        <div className="grid max-w-md gap-4 sm:grid-cols-2">
          <Select
            label="Storage"
            value={QUOTAS.some((q) => q.value === quotaValue) ? quotaValue : null}
            onValueChange={(v) => onChange({ mailbox_quota_bytes: v === "none" ? null : Number(v) })}
            items={QUOTAS}
          />
          <Field label="Messages sent a day" error={/^\d+$/.test(limit) && Number(limit) >= 1 ? undefined : "1 or more."}>
            <Input
              inputMode="numeric"
              value={limit}
              onChange={(e) => {
                setLimit(e.target.value);
                const n = Number(e.target.value);
                if (Number.isSafeInteger(n) && n >= 1 && n <= 100_000) onChange({ mailbox_daily_send_limit: n });
              }}
            />
          </Field>
        </div>
      </Group>
    </div>
  );
}

export function DefaultsStep({ plan, update }: StepProps) {
  return (
    <>
      <StepHeader title="Default settings">
        <p>How the web inbox starts out for everyone. Each person can still change these for themselves in Settings.</p>
      </StepHeader>
      <DefaultsFields value={plan.defaults} onChange={(patch) => update({ defaults: { ...plan.defaults, ...patch } })} />
    </>
  );
}
