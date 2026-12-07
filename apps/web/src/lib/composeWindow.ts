import { createContext } from "react";

export interface ComposeSearch {
  reply?: string;
  all?: boolean;
  forward?: string;
  draft?: string;
  to?: string;
}

export const ComposeLauncher = createContext<(search: ComposeSearch) => void>(() => {});
