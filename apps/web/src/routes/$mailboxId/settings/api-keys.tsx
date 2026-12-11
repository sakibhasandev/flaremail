import { createFileRoute } from "@tanstack/react-router";
import { ApiKeys } from "../../../components/ApiKeys";

export const Route = createFileRoute("/$mailboxId/settings/api-keys")({
  component: ApiKeys,
});
