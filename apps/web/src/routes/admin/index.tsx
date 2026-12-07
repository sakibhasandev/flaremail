import { createFileRoute, redirect } from "@tanstack/react-router";
import { meQuery } from "../../lib/queries";

export const Route = createFileRoute("/admin/")({
  beforeLoad: async ({ context }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    throw redirect({ to: me.is_owner ? "/admin/overview" : "/admin/domains" });
  },
});
