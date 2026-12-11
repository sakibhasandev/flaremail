import { createFileRoute } from "@tanstack/react-router";
import { ApiKeys } from "../../components/ApiKeys";

export const Route = createFileRoute("/settings/api-keys")({
  component: ApiKeys,
});
