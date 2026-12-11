import { createFileRoute, redirect } from "@tanstack/react-router";

// A mailbox's settings page, asked for by someone with no mailbox.
export const Route = createFileRoute("/settings/$section")({
  beforeLoad: () => {
    throw redirect({ to: "/settings/general" });
  },
});
