import { createFileRoute } from "@tanstack/react-router";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Radio } from "@base-ui/react/radio";
import { CATEGORIES, type Category } from "@flaremail/api";
import { categoryPrefs, inboxType, TAB_CATEGORIES, type CategoryPrefs } from "../../../lib/display";
import { InboxTypeOptions } from "../../../components/DisplaySettings";
import { CATEGORY_META } from "../../../components/categories";
import { Card, CheckboxControl, cx, Notice, PageHeader, Section } from "../../../components/ui";

export const Route = createFileRoute("/$mailboxId/settings/inbox")({
  component: InboxSettings,
});

function InboxSettings() {
  const prefs = categoryPrefs.use();
  const type = inboxType.use();
  const show = (list: keyof CategoryPrefs, category: Category, on: boolean) => {
    const rest = prefs[list].filter((c) => c !== category);
    // Kept in the order the categories are listed, so tabs keep their places.
    const next = on ? [...rest, category] : rest;
    categoryPrefs.set({ ...prefs, [list]: CATEGORIES.filter((c) => next.includes(c)) });
  };
  const tabs = TAB_CATEGORIES.filter((c) => prefs.tabs.includes(c));
  return (
    <>
      <PageHeader title="Inbox" description="How the inbox sorts and splits your mail. These settings are kept in this browser." />
      <Section title="Inbox type" description="Unread first and Starred first put those messages in a section of their own, above everything else.">
        <Card className="max-w-md p-2">
          <InboxTypeOptions />
        </Card>
      </Section>
      <Section
        title="Inbox tabs"
        description="Choose which categories show as tabs at the top of the inbox. Other mail appears in Primary. Clear them all to go back to a single inbox."
      >
        {type !== "default" && tabs.length > 0 && (
          <div className="mb-3 max-w-2xl">
            <Notice>Inbox tabs show only when the inbox type is Default.</Notice>
          </div>
        )}
        <Card className="flex flex-col gap-6 p-5 sm:flex-row sm:items-start">
          <div className="flex flex-col gap-1">
            {(["primary", ...TAB_CATEGORIES] as const).map((c) => {
              const meta = CATEGORY_META[c];
              const Icon = meta.icon;
              return (
                <label
                  key={c}
                  className={cx("flex items-center gap-3 rounded-lg py-1.5 pr-3 pl-1 text-sm", c !== "primary" && "cursor-pointer hover:bg-hover")}
                >
                  <CheckboxControl
                    checked={c === "primary" || prefs.tabs.includes(c)}
                    disabled={c === "primary"}
                    onCheckedChange={(on) => c !== "primary" && show("tabs", c, on)}
                  />
                  <Icon className={cx("size-4 shrink-0", meta.color)} strokeWidth={1.75} aria-hidden />
                  {meta.label}
                  {c === "primary" && <span className="text-xs text-muted">Always shown</span>}
                </label>
              );
            })}
          </div>
          <TabsPreview tabs={tabs} />
        </Card>
        <p className="mt-3 max-w-2xl text-[13px] text-muted">
          flaremail sorts new mail by its sender and headers: social networks, promotions, automated updates, mailing lists and receipts. Mail
          from people stays in Primary.
        </p>
      </Section>
      <Section title="Categories in lists" description="List a category in the sidebar with your labels, or name it on its messages in the message list.">
        <Card className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-[13px] text-muted">
                <th className="px-4 py-3 font-medium">Category</th>
                <th className="px-4 py-3 font-medium">Show in the sidebar</th>
                <th className="px-4 py-3 font-medium">Show in message list</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {CATEGORIES.map((c) => {
                const meta = CATEGORY_META[c];
                const Icon = meta.icon;
                return (
                  <tr key={c}>
                    <td className="px-4 py-3">
                      <span className="flex items-center gap-3 font-medium">
                        <Icon className={cx("size-5 shrink-0", meta.color)} strokeWidth={1.75} aria-hidden />
                        {meta.label}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <ShowHide label={`${meta.label} in the sidebar`} value={prefs.label.includes(c)} onChange={(on) => show("label", c, on)} />
                    </td>
                    <td className="px-4 py-3">
                      {TAB_CATEGORIES.includes(c) && (
                        <ShowHide label={`${meta.label} in the message list`} value={prefs.chips.includes(c)} onChange={(on) => show("chips", c, on)} />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
      </Section>
    </>
  );
}

/** How the top of the inbox will look with the chosen tabs. */
function TabsPreview({ tabs }: { tabs: Category[] }) {
  return (
    <figure className="min-w-0 flex-1 sm:max-w-md" aria-label="Preview">
      <div aria-hidden className="overflow-hidden rounded-lg border border-line bg-surface">
        {tabs.length > 0 ? (
          <div className="flex border-b border-line">
            {(["primary", ...tabs] as const).map((c, i) => {
              const meta = CATEGORY_META[c];
              const Icon = meta.icon;
              return (
                <span
                  key={c}
                  className={cx(
                    "relative flex min-w-0 flex-1 items-center gap-1.5 px-2.5 py-2.5 text-xs",
                    i === 0 ? cx("font-semibold after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-current", meta.color) : "text-muted",
                  )}
                >
                  <Icon className="size-3.5 shrink-0" strokeWidth={1.75} />
                  <span className="truncate">{meta.label}</span>
                </span>
              );
            })}
          </div>
        ) : (
          <div className="border-b border-line px-3 py-2.5 text-xs font-semibold">Inbox</div>
        )}
        {[70, 55, 80].map((w) => (
          <div key={w} className="flex items-center gap-2 border-b border-line px-3 py-2.5 last:border-b-0">
            <span className="size-2 rounded-[2px] border border-line-strong" />
            <span className="h-1.5 rounded-full bg-line-strong/60" style={{ width: `${w}%` }} />
          </div>
        ))}
      </div>
      <figcaption className="mt-2 text-xs text-muted">
        {tabs.length > 0 ? `${tabs.length + 1} tabs` : "A single inbox, without tabs"}
      </figcaption>
    </figure>
  );
}

/** Show or hide, as two joined buttons. */
function ShowHide({ label, value, onChange }: { label: string; value: boolean; onChange: (on: boolean) => void }) {
  return (
    <RadioGroup
      aria-label={label}
      value={value ? "show" : "hide"}
      onValueChange={(v) => onChange(v === "show")}
      className="inline-flex items-center rounded-full border border-line-strong p-0.5"
    >
      {(["show", "hide"] as const).map((v) => (
        <Radio.Root
          key={v}
          value={v}
          className="inline-flex h-7 min-w-14 cursor-pointer items-center justify-center rounded-full px-3 text-[13px] leading-none text-muted hover:text-fg data-checked:bg-accent-soft data-checked:font-medium data-checked:text-accent"
        >
          {v === "show" ? "Show" : "Hide"}
        </Radio.Root>
      ))}
    </RadioGroup>
  );
}
