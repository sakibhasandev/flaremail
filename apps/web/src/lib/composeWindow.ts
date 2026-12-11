import { createContext } from "react";

export interface ComposeSearch {
  reply?: string;
  all?: boolean;
  forward?: string;
  draft?: string;
  to?: string;
  /** With `reply`: text to start the reply with, such as a suggested reply. */
  text?: string;
}

export const ComposeLauncher = createContext<(search: ComposeSearch) => void>(() => {});
