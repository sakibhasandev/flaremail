import { createFileRoute } from "@tanstack/react-router";
import { GeneralSettings } from "../../../components/GeneralSettings";

export const Route = createFileRoute("/$mailboxId/settings/general")({
  component: GeneralSettings,
});
