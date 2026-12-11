import { createFileRoute } from "@tanstack/react-router";
import { Mail } from "../../../../components/icons";
import { EmptyState } from "../../../../components/ui";

export const Route = createFileRoute("/$mailboxId/_mail/$folder/")({
  component: () => (
    <EmptyState icon={<Mail className="size-10" />} title="No message selected">
      <p>Choose a message to read it.</p>
      <p className="mt-3 text-xs text-faint">
        Shortcuts: <kbd>j</kbd>/<kbd>k</kbd> next and previous, <kbd>c</kbd> compose, <kbd>/</kbd> search, <kbd>r</kbd> reply,{" "}
        <kbd>e</kbd> archive, <kbd>#</kbd> delete
      </p>
    </EmptyState>
  ),
});
