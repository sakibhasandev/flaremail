import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/$mailboxId/settings/")({
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/$mailboxId/settings/general", params });
  },
});
