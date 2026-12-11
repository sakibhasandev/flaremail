import { useContext, useEffect } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { ComposeLauncher, type ComposeSearch } from "../../../lib/composeWindow";

const messageId = (v: unknown) => (typeof v === "string" && /^msg_[0-9a-z]+$/.test(v) ? v : undefined);

export const Route = createFileRoute("/$mailboxId/_mail/compose")({
  validateSearch: (s: Record<string, unknown>): ComposeSearch => ({
    reply: messageId(s.reply),
    all: s.all === true || s.all === "true" ? true : undefined,
    forward: messageId(s.forward),
    draft: messageId(s.draft),
    to: typeof s.to === "string" ? s.to : undefined,
    text: typeof s.text === "string" && s.text.trim() ? s.text.slice(0, 1000) : undefined,
  }),
  component: LaunchCompose,
});

function LaunchCompose() {
  const launch = useContext(ComposeLauncher);
  const search = Route.useSearch();
  useEffect(() => launch(search), [launch, search]);
  return null;
}
