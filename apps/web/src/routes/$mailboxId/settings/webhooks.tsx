import { createFileRoute } from "@tanstack/react-router";
import { Webhooks } from "../../../components/Webhooks";

export const Route = createFileRoute("/$mailboxId/settings/webhooks")({
  component: Webhooks,
});
