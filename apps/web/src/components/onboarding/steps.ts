// The steps of setup, in the order the wizard shows them.

export const STEPS = [
  { id: "domain", title: "Domain" },
  { id: "you", title: "You" },
  { id: "people", title: "People" },
  { id: "defaults", title: "Default settings" },
  { id: "theme", title: "Theme" },
  { id: "sign-in", title: "Sign-in" },
  { id: "mail-apps", title: "Mail apps" },
  { id: "setup", title: "Set up" },
] as const;

export type StepId = (typeof STEPS)[number]["id"];

export const stepIndex = (id: StepId) => STEPS.findIndex((s) => s.id === id);
