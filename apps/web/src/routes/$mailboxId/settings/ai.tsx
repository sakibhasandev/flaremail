import { useId, type ReactNode } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Bot, Inbox, MessagesSquare, Passcode, PenLine, Search, ShieldAlert, Sparkles } from "../../../components/icons";
import { aiSettingsQuery, connectedAgentsQuery, meQuery, searchIndexQuery } from "../../../lib/queries";
import { Badge, Card, ErrorBox, IconTile, Loading, PageHeader, Switch } from "../../../components/ui";
import { AgentPermissions } from "../../../components/AgentPermissions";
import { suggestedReplies } from "../../../lib/display";
import { relativeTime } from "../../../lib/format";

export const Route = createFileRoute("/$mailboxId/settings/ai")({
  component: AiSettings,
});

/** What AI features are on for a mailbox. Admins turn them on, since the deployment pays for them. */
function AiSettings() {
  const { mailboxId } = Route.useParams();
  return (
    <>
      <PageHeader
        title="AI"
        description="Features that use Workers AI in this deployment's own Cloudflare account. An admin turns each one on for a mailbox, and a mailbox with none on is never sent to a model."
      />
      <Features key={mailboxId} mailboxId={mailboxId} />
    </>
  );
}

function Features({ mailboxId }: { mailboxId: string }) {
  const { data: me } = useSuspenseQuery(meQuery);
  const query = useQuery(aiSettingsQuery(mailboxId));
  if (query.error) return <ErrorBox error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data) return <Loading />;
  return (
    <>
      <Feature icon={<ShieldAlert />} title="Spam and phishing filter" on={query.data.spam_filter}>
        <p>
          Checks new mail from senders you have not written to for spam, phishing and scams. Clear junk goes to Junk; doubtful mail stays in
          your Inbox with a warning. Mail from{" "}
          <Link to="/$mailboxId/settings/filters" params={{ mailboxId }} hash="senders" className="text-accent hover:underline">
            allowed senders
          </Link>
          , from people you have written to, and replies to your own mail are never checked. If it gets one wrong, Not junk moves the message
          back and allows its sender.
        </p>
        <p>
          For each message it checks, it sends Workers AI the sender, subject, the addresses its links go to, attachment names and the first
          3,000 characters of text. Cloudflare says it neither keeps that nor trains models on it. It costs about $0.02 to $0.04 per 1,000
          messages checked, billed to this deployment&rsquo;s Cloudflare account.
        </p>
        <p>
          Mail you move into Junk or out of it, and mail you mark Looks safe, is kept as an example for the filter to learn from. Workers AI
          turns its sender, subject and first 2,000 characters into numbers that stand for what it says, and those are kept: the newest 500
          examples of spam and 500 of good mail, even after the message is deleted, until an admin turns the filter off.
        </p>
      </Feature>
      <Feature icon={<Inbox />} title="Smart inbox tabs" on={query.data.smart_tabs}>
        <p>
          Sorts new mail into Promotions, Social, Updates, Forums or Purchases when its header does not already say which, such as a
          shop&rsquo;s newsletter that reads like a personal note, or an order confirmation without the usual words. It only moves a message
          out of Primary when it is sure. Mail from people you have written to, and replies to your own mail, stay in Primary. You can
          still move a message to another tab yourself.
        </p>
        <p>
          For each message it sorts, it sends Workers AI what the spam filter sends, in the same request when the filter is on too. It costs
          about $0.02 per 1,000 messages sorted, or $0.01 with the spam filter on.
        </p>
      </Feature>
      <Feature icon={<Passcode />} title="Key details" on={query.data.key_details}>
        <p>
          Finds what you would open a message only to look for: a sign-in code, a parcel&rsquo;s tracking number, or the total you paid,
          owe or are being refunded. A new code gets a copy button in the message list for 15 minutes, and a card above the message shows
          what was found, with a link to the carrier&rsquo;s own tracking page for UPS, USPS, FedEx, DHL and Royal Mail. Mail in Junk, and
          mail the spam filter doubts, gets none.
        </p>
        <p>
          Codes and tracking numbers are found by matching the text, without a model. Only when a message from someone you have not
          written to looks like it has one the matching missed, or looks like a receipt, bill or refund, does it send Workers AI the
          sender, subject and up to 6,000 characters of text, without links. Anything the model finds must be written in the message to
          be shown. It costs about $0.0001 for each message it reads.
        </p>
      </Feature>
      <Feature icon={<Sparkles />} title="Conversation summaries" on={query.data.summaries}>
        <p>
          Click Summarize above a long conversation to sum it up in a few bullets: what it is about, what was decided, and what you still
          have to do and by when. It reads the newest messages outside Junk, Trash and Drafts, without the earlier mail each one quotes.
          Nothing is sent to a model until you click.
        </p>
        <p>
          The summary is kept with the mailbox until the conversation changes, so opening it again shows it at once, and it is deleted with
          its messages, after 30 days, or when an admin turns summaries off. Summaries are written by a model and can be wrong: check the
          messages before you act on one. Each costs about $0.0001 to $0.0008, by length.
        </p>
      </Feature>
      <Feature icon={<PenLine />} title="Writing help" on={query.data.writing_help}>
        <p>
          Suggests three short replies under a message you open that calls for one; clicking one starts your reply with it. In the compose
          window, Help me write turns notes into a message, or makes what you wrote shorter, more formal, more friendly, or free of typos.
          Nothing is sent or saved until you do it.
        </p>
        <p>
          Suggestions send Workers AI the message and the two before it in the conversation, and are kept with the message. Rewriting sends
          what you wrote, and the message you are answering. Each costs about $0.0001.
        </p>
        {query.data.writing_help && <SuggestionsSwitch />}
      </Feature>
      <Feature icon={<Search />} title="Search by meaning" on={query.data.semantic_search}>
        <p>
          Finds mail by what it is about, not only by its words: &ldquo;the plumber&rsquo;s quote&rdquo; finds the plumber&rsquo;s estimate
          even if it never says quote. Search results then list the best matches first, as Gmail does; choose Most recent above them for
          every match, newest first. Searches with an exact phrase in quotes, or with from:, to: or subject:, look for exactly those words.
        </p>
        <p>
          Workers AI turns each message&rsquo;s sender, recipients, subject and first 2,000 characters into numbers that stand for what it
          says, kept in a Vectorize index of this mailbox&rsquo;s own in this deployment&rsquo;s Cloudflare account, and deleted with the
          message. Drafts are left out. Each search sends Workers AI its words. New mail can be found by meaning a few minutes after it
          arrives. Turning the feature off deletes the index.
        </p>
        {query.data.semantic_search && <SearchIndexProgress mailboxId={mailboxId} />}
      </Feature>
      <Feature icon={<MessagesSquare />} title="Ask your inbox" on={query.data.assistant}>
        <p>
          Click <Sparkles className="inline size-4 align-[-3px]" aria-label="Ask your inbox" /> at the top of the page to ask about your
          mail in your own words, such as when the plumber is coming or which bills are due. It searches and reads this mailbox as you
          would, answers in a few lines, and links each fact to the message it came from. It can only read mail: it cannot send, move or
          delete anything.
        </p>
        <p>
          Each question sends Workers AI the question, your last few questions and answers in the conversation, and the mail it finds and
          reads, in up to six steps. Mail is written by its senders, who can try to give the model instructions, so it is told to treat
          mail as information, and answers are shown as plain text, with links only to your own messages. Answers are written by a model
          and can be wrong: check the messages they link to. Your conversations are yours alone, are kept with the mailbox for 30 days,
          and are deleted when an admin turns the feature off. Each question costs about $0.0004 to $0.001.
        </p>
      </Feature>
      <Agents mailboxId={mailboxId} />
      <p className="mt-4 text-[13px] text-muted">
        {me.can_admin ? (
          <>
            Admins turn AI features on or off for each mailbox in{" "}
            <Link to="/admin/mailboxes" className="text-accent hover:underline">
              Admin → Mailboxes
            </Link>
            , and connect AI agents in{" "}
            <Link to="/admin/agents" className="text-accent hover:underline">
              Admin → AI agents
            </Link>
            .
          </>
        ) : (
          "To turn a feature on or off for this mailbox, or to connect or disconnect an AI agent, ask an admin."
        )}
      </p>
    </>
  );
}

/** The AI agents an admin connected to the mailbox, which everyone who opens it sees, since its mail goes to them. */
function Agents({ mailboxId }: { mailboxId: string }) {
  const agents = useQuery(connectedAgentsQuery(mailboxId));
  const count = agents.data?.length ?? 0;
  return (
    <Card className="flex items-start gap-4 p-4">
      <IconTile>
        <Bot />
      </IconTile>
      <div className="min-w-0 flex-1">
        <h2 className="flex items-center gap-2 text-sm leading-10 font-medium sm:leading-normal">
          AI agents
          {agents.data && <Badge tone={count ? "warn" : "neutral"}>{count ? `${count} connected` : "None"}</Badge>}
        </h2>
        <div className="mt-1 flex max-w-2xl flex-col gap-2 text-[13px] leading-relaxed text-muted">
          <p>
            An admin can connect Claude or another AI agent to this mailbox through flaremail&rsquo;s MCP server. A connected agent can
            search and read the mailbox&rsquo;s mail, which goes to the agent&rsquo;s own service, outside this deployment&rsquo;s
            Cloudflare account. Some may also mark, move and draft mail, or send it.
          </p>
          {agents.error ? (
            <ErrorBox error={agents.error} onRetry={() => void agents.refetch()} />
          ) : !agents.data ? (
            <Loading />
          ) : count > 0 ? (
            <ul className="flex flex-col divide-y divide-line rounded-md border border-line">
              {agents.data.map((a) => (
                <li key={a.id} className="flex flex-col gap-1 px-3 py-2.5">
                  <span className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-fg">
                    {a.label}
                    <AgentPermissions permissions={a.permissions} />
                  </span>
                  <span className="text-xs">
                    {[
                      a.connected_by && `Connected by ${a.connected_by} ${relativeTime(a.created_at)}`,
                      a.last_used_at ? `last used ${relativeTime(a.last_used_at)}` : "never used",
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
    </Card>
  );
}

/** How far the index has got through the mailbox's mail, while existing mail is being added. */
function SearchIndexProgress({ mailboxId }: { mailboxId: string }) {
  const status = useQuery(searchIndexQuery(mailboxId));
  if (!status.data || status.data.state === "off") return null;
  const { indexed, total, state } = status.data;
  const share = total > 0 ? Math.min(1, indexed / total) : 1;
  return (
    <div className="mt-1 flex flex-col gap-1.5 rounded-md border border-line px-3 py-2.5 text-fg">
      <span className="text-[13px]">
        {state === "ready"
          ? `All ${total.toLocaleString()} messages can be found by meaning.`
          : `Adding existing mail: ${indexed.toLocaleString()} of ${total.toLocaleString()} messages.`}
      </span>
      {state === "indexing" && (
        <div
          role="progressbar"
          aria-label="Messages added to search by meaning"
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={indexed}
          className="h-1 overflow-hidden rounded-full bg-line"
        >
          <div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${share * 100}%` }} />
        </div>
      )}
    </div>
  );
}

/** Each person can hide suggested replies in this browser, since they are made as messages open. */
function SuggestionsSwitch() {
  const on = suggestedReplies.use();
  const id = useId();
  return (
    <div className="mt-1 flex items-center gap-3 rounded-md border border-line px-3 py-2.5 text-fg">
      <span id={id} className="flex-1 text-[13px]">
        Suggest replies under messages I open, in this browser
      </span>
      <Switch aria-labelledby={id} checked={on} onCheckedChange={(v) => suggestedReplies.set(v)} />
    </div>
  );
}

function Feature({ icon, title, on, children }: { icon: ReactNode; title: string; on: boolean; children: ReactNode }) {
  return (
    <Card className="flex items-start gap-4 p-4">
      <IconTile>{icon}</IconTile>
      <div className="min-w-0 flex-1">
        <h2 className="flex items-center gap-2 text-sm leading-10 font-medium sm:leading-normal">
          {title}
          <Badge tone={on ? "ok" : "neutral"}>{on ? "On" : "Off"}</Badge>
        </h2>
        <div className="mt-1 flex max-w-2xl flex-col gap-2 text-[13px] leading-relaxed text-muted">{children}</div>
      </div>
    </Card>
  );
}
