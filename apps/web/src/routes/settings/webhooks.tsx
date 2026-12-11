import { createFileRoute } from "@tanstack/react-router";
import { Webhooks } from "../../components/Webhooks";

export const Route = createFileRoute("/settings/webhooks")({
  component: Webhooks,
});
