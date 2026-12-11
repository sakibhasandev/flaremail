import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/$mailboxId/")({
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/$mailboxId/$folder", params: { mailboxId: params.mailboxId, folder: "inbox" } });
  },
});
