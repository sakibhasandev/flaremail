// Drafting and rewriting with the writing model.

import { Sparkles } from "../icons";
import type { AssistAction } from "@flaremail/api";
import { IconButton, Menu, MenuItem, MenuTrigger, Spinner } from "../ui";

/** Help me write's menu, and its spinner while the writing model works. */
export function HelpMeWrite({ assisting, onAssist }: { assisting: AssistAction | null; onAssist: (action: AssistAction) => void }) {
  return (
    <Menu
      side="top"
      trigger={
        <IconButton label={assisting ? "Writing…" : "Help me write"} disabled={assisting !== null} render={<MenuTrigger />}>
          {assisting ? <Spinner className="text-accent" /> : <Sparkles className="size-4" />}
        </IconButton>
      }
    >
      {ASSIST_MENU.map(([action, label]) => (
        <MenuItem key={action} onClick={() => onAssist(action)}>
          {label}
        </MenuItem>
      ))}
    </Menu>
  );
}

/** Help me write's choices: what the writing model does with what is in the editor. */
const ASSIST_MENU: [AssistAction, string][] = [
  ["draft", "Write a draft from my notes"],
  ["shorter", "Make it shorter"],
  ["formal", "Make it more formal"],
  ["friendly", "Make it more friendly"],
  ["proofread", "Fix spelling and grammar"],
];

export const ASSIST_DONE: Record<AssistAction, string> = {
  draft: "Draft written.",
  shorter: "Made shorter.",
  formal: "Made more formal.",
  friendly: "Made more friendly.",
  proofread: "Spelling and grammar fixed.",
};
