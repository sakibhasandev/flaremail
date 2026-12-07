import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/mail/$mailboxId/")({
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/mail/$mailboxId/$folder", params: { mailboxId: params.mailboxId, folder: "inbox" } });
  },
});
