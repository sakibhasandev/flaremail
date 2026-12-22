// Who a message is from and to, and the checks it passed.

import { Fragment, type ReactNode } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { ChevronDown, CircleCheck, CircleMinus, CircleX } from "../icons";
import { UNSUBSCRIBED_KEYWORD, unsubscribeOption, type EmailAddress, type MessageDetail } from "@flaremail/api";
import { meQuery } from "../../lib/queries";
import { displayName, fullDate } from "../../lib/format";
import { useUnsubscribe } from "../Unsubscribe";
import { Popover } from "@base-ui/react/popover";
import { PlainButton, Tip } from "../ui";

/** Recipients by name, with the mailbox's own addresses as "me", as Gmail shows them. */
export function useRecipients(mailboxId: string, list: EmailAddress[]): string {
  const { data: me } = useSuspenseQuery(meQuery);
  const own = new Set(me.mailboxes.find((x) => x.id === mailboxId)?.addresses.map((a) => a.toLowerCase()));
  const names = list.map((a) => (own.has(a.address.toLowerCase()) ? "me" : displayName(a)));
  // "me" first, and once.
  const sorted = [...new Set([...names.filter((n) => n === "me"), ...names.filter((n) => n !== "me")])];
  return sorted.join(", ") || "undisclosed recipients";
}

const CHECK_ICONS = {
  pass: <CircleCheck className="size-3.5 text-ok" aria-hidden />,
  fail: <CircleX className="size-3.5 text-danger" aria-hidden />,
  none: <CircleMinus className="size-3.5 text-faint" aria-hidden />,
};

/** The full sender, recipients, date and sender checks, in a popup under the recipients line. */
export function MessageDetails({ message: m }: { mailboxId: string; message: MessageDetail }) {
  const auth = m.authentication;
  const rows: [string, ReactNode][] = [
    ["from", m.from ? <Person key="from" address={m.from} /> : "unknown"],
    ...(m.reply_to.length ? [["reply-to", <People key="reply-to" list={m.reply_to} />] as [string, ReactNode]] : []),
    ["to", m.to.length ? <People key="to" list={m.to} /> : "undisclosed recipients"],
    ...(m.cc.length ? [["cc", <People key="cc" list={m.cc} />] as [string, ReactNode]] : []),
    ...(m.bcc.length ? [["bcc", <People key="bcc" list={m.bcc} />] as [string, ReactNode]] : []),
    ["date", fullDate(m.date ?? m.received_at)],
    ["subject", m.subject || "(no subject)"],
    ...(auth?.mailed_by ? [["mailed-by", auth.mailed_by] as [string, ReactNode]] : []),
    ...(auth?.signed_by ? [["signed-by", auth.signed_by] as [string, ReactNode]] : []),
  ];
  if (auth) {
    const check = (name: string, result: string | null) => {
      const kind = result === "pass" ? "pass" : result === "fail" || result === "softfail" ? "fail" : "none";
      return (
        <Tip label={`${name} ${result ?? "none"}`}>
          <span tabIndex={0} className="inline-flex items-center gap-1 rounded outline-offset-2">
            {CHECK_ICONS[kind]}
            {name}
          </span>
        </Tip>
      );
    };
    rows.push([
      "security",
      <span key="security" className="flex flex-wrap gap-x-3 gap-y-1">
        {check("SPF", auth.spf)}
        {check("DKIM", auth.dkim)}
        {check("DMARC", auth.dmarc)}
      </span>,
    ]);
  }
  return (
    <Popover.Root>
      <Tip label="Show details">
        <Popover.Trigger
          aria-label="Show details"
          className="grid size-5 shrink-0 place-items-center rounded text-muted hover:bg-hover hover:text-fg data-popup-open:bg-hover data-popup-open:text-fg"
        >
          <ChevronDown className="size-3.5" />
        </Popover.Trigger>
      </Tip>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={6} collisionPadding={12} className="z-50">
          <Popover.Popup
            aria-label="Message details"
            className="theme-light max-h-(--available-height) max-w-[min(40rem,calc(100vw-1.5rem))] origin-(--transform-origin) overflow-y-auto rounded-lg border border-line bg-surface py-4 pr-6 pl-4 text-fg shadow-[0_2px_6px_rgb(0_0_0/0.15),0_8px_24px_rgb(0_0_0/0.15)] outline-none transition-[opacity,scale] duration-100 data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0"
          >
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13px] leading-5">
              {rows.map(([label, value]) => (
                <Fragment key={label}>
                  <dt className="text-right whitespace-nowrap text-muted">{label}:</dt>
                  <dd className="min-w-0 break-words">{value}</dd>
                </Fragment>
              ))}
            </dl>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function Person({ address: a }: { address: EmailAddress }) {
  return a.name ? (
    <>
      <span className="font-semibold">{a.name}</span> <span className="text-muted">&lt;{a.address}&gt;</span>
    </>
  ) : (
    <span>{a.address}</span>
  );
}

function People({ list }: { list: EmailAddress[] }) {
  return (
    <span className="flex flex-col gap-0.5">
      {list.map((a, i) => (
        <span key={i}>
          <Person address={a} />
        </span>
      ))}
    </span>
  );
}

/** Gmail's Unsubscribe beside the sender, for mail from a list. */
export function UnsubscribeLink({ mailboxId, message: m }: { mailboxId: string; message: MessageDetail }) {
  const unsubscribe = useUnsubscribe(mailboxId);
  const option = unsubscribeOption(m.unsubscribe);
  if (!option) return null;
  if (m.flags.includes(UNSUBSCRIBED_KEYWORD)) return <span className="ml-2 text-[13px] text-muted">Unsubscribed</span>;
  const pending = unsubscribe.pendingId === m.id;
  return (
    <PlainButton
      onClick={() => void unsubscribe.run(m.id, displayName(m.from), option)}
      disabled={pending}
      className="ml-2 rounded px-0.5 text-[13px] font-medium text-accent hover:underline disabled:opacity-60"
    >
      {pending ? "Unsubscribing…" : "Unsubscribe"}
    </PlainButton>
  );
}
