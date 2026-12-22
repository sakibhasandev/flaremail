// Setup: how the inbox looks.

import { defaultsOfLook, lookOfDefaults, previewLook } from "../../lib/display";
import { ThemeOptions } from "../DisplaySettings";
import { StepHeader, type StepProps } from "./step";

export function ThemeStep({ plan, update }: StepProps) {
  const value = lookOfDefaults(plan.defaults);
  return (
    <>
      <StepHeader title="Theme">
        <p>The look everyone starts with. This page shows it as you choose.</p>
      </StepHeader>
      <ThemeOptions
        grouped
        className="grid-cols-3 sm:grid-cols-4"
        value={value}
        onChange={(v) => {
          const next = { ...plan.defaults, ...defaultsOfLook(v.look, v.pane) };
          update({ defaults: next });
          previewLook(next.background, next.theme);
        }}
      />
    </>
  );
}
