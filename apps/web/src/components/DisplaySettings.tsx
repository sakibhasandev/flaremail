// Pickers for how the inbox looks, with small drawings of each choice as in
// Gmail's quick settings. Used in the quick settings panel and in Settings,
// where they change this browser's preferences, and in setup and Admin, where
// they are given a `value` and `onChange` and change the deployment's defaults.

import type { ReactNode } from "react";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Radio } from "@base-ui/react/radio";
import { Check, FileText, Mail, SplitHorizontal, SplitVertical, Star } from "./icons";
import {
  BACKDROPS,
  chooseLook,
  chooseTextBackground,
  density,
  inboxType,
  textBackground,
  useLook,
  type Backdrop,
  type Density,
  type InboxType,
  type Look,
  type ReadingPane,
} from "../lib/display";
import { useTheme, type Theme } from "../lib/theme";
import { cx, Tip } from "./ui";

function RadioDot() {
  return (
    <span className="grid size-5 shrink-0 place-items-center rounded-full border-2 border-muted group-data-checked:border-accent">
      <Radio.Indicator className="size-2.5 rounded-full bg-accent" />
    </span>
  );
}

/** A choice with its name, and a drawing of it at the end. */
function OptionRow({ value, label, children }: { value: string; label: ReactNode; children: ReactNode }) {
  return (
    <Radio.Root
      value={value}
      className="group flex w-full cursor-pointer items-center gap-4 rounded-xl py-2 pr-2 pl-3 text-left hover:bg-hover"
    >
      <RadioDot />
      <span className="flex-1 text-sm">{label}</span>
      <span aria-hidden className="flex h-14 w-32 shrink-0 flex-col overflow-hidden rounded-lg border border-line bg-surface">
        {children}
      </span>
    </Radio.Root>
  );
}

const box = <span className="size-1.5 shrink-0 rounded-[2px] border border-line-strong" />;
const bar = (width: string) => <span className="h-1 rounded-full bg-line-strong/70" style={{ width }} />;

/** One message row in a drawing: a checkbox and a line of text. */
function RowDrawing({ width, className }: { width: string; className?: string }) {
  return (
    <span className={cx("flex flex-1 items-center gap-1.5 border-b border-line px-2 last:border-b-0", className)}>
      {box}
      {bar(width)}
    </span>
  );
}

const DENSITIES: { value: Density; label: string; drawing: ReactNode }[] = [
  {
    value: "default",
    label: "Default",
    drawing: (
      <span className="flex flex-1 flex-col justify-center gap-1.5 px-2">
        <span className="flex items-center gap-1.5">
          {box}
          {bar("75%")}
        </span>
        <span className="ml-3 flex h-4 w-16 items-center gap-1 rounded-full bg-accent-soft px-1.5">
          <FileText className="size-2.5 text-accent" />
          <span className="h-0.5 flex-1 rounded-full bg-accent/50" />
        </span>
      </span>
    ),
  },
  {
    value: "comfortable",
    label: "Comfortable",
    drawing: (
      <>
        <RowDrawing width="75%" />
        <RowDrawing width="60%" />
      </>
    ),
  },
  {
    value: "compact",
    label: "Compact",
    drawing: (
      <>
        <RowDrawing width="75%" />
        <RowDrawing width="60%" />
        <RowDrawing width="70%" />
      </>
    ),
  },
];

/** This browser's density, or with `value` and `onChange`, any. */
export function DensityOptions({ value, onChange }: { value?: Density; onChange?: (d: Density) => void }) {
  const own = density.use();
  const set = onChange ?? density.set;
  return (
    <RadioGroup aria-label="Density" value={value ?? own} onValueChange={(v) => set(v as Density)} className="flex flex-col gap-0.5">
      {DENSITIES.map((d) => (
        <OptionRow key={d.value} value={d.value} label={d.label}>
          {d.drawing}
        </OptionRow>
      ))}
    </RadioGroup>
  );
}

/** A section of a drawing headed by an icon, like an inbox section. */
function SectionDrawing({ icon }: { icon: ReactNode }) {
  return (
    <>
      <span className="flex flex-1 items-center justify-between border-b border-line px-2">
        {bar("30%")}
        {icon}
      </span>
      <span className="flex flex-1 items-center px-2">{bar("30%")}</span>
    </>
  );
}

const INBOX_TYPES: { value: InboxType; label: string; drawing: ReactNode }[] = [
  {
    value: "default",
    label: "Default",
    drawing: (
      <>
        <RowDrawing width="70%" />
        <RowDrawing width="55%" />
        <RowDrawing width="65%" />
      </>
    ),
  },
  { value: "unread", label: "Unread first", drawing: <SectionDrawing icon={<Mail className="size-3.5 text-accent" />} /> },
  {
    value: "starred",
    label: "Starred first",
    drawing: <SectionDrawing icon={<Star filled className="size-3.5 text-amber-400" />} />,
  },
];

export function InboxTypeOptions({ value, onChange }: { value?: InboxType; onChange?: (t: InboxType) => void }) {
  const own = inboxType.use();
  const set = onChange ?? inboxType.set;
  return (
    <RadioGroup aria-label="Inbox type" value={value ?? own} onValueChange={(v) => set(v as InboxType)} className="flex flex-col gap-0.5">
      {INBOX_TYPES.map((t) => (
        <OptionRow key={t.value} value={t.value} label={t.label}>
          {t.drawing}
        </OptionRow>
      ))}
    </RadioGroup>
  );
}

/** A drawing of the list and an open message side by side, one above the other, or the list alone. */
function PaneDrawing({ split }: { split: ReadingPane }) {
  if (split === "none") {
    return (
      <>
        <RowDrawing width="75%" />
        <RowDrawing width="60%" />
        <RowDrawing width="70%" />
      </>
    );
  }
  return (
    <span className={cx("flex flex-1", split === "vertical" ? "flex-row" : "flex-col")}>
      <span className={cx("flex flex-1 flex-col", split === "vertical" ? "border-r border-line" : "border-b border-line")}>
        <RowDrawing width="70%" />
        <RowDrawing width="55%" />
      </span>
      <span className="flex flex-1 flex-col justify-center gap-1 px-2">
        {bar("80%")}
        {bar("60%")}
      </span>
    </span>
  );
}

const PANES: { value: ReadingPane; label: ReactNode }[] = [
  { value: "none", label: "No split" },
  {
    value: "vertical",
    label: (
      <span className="inline-flex items-center gap-1.5">
        <SplitVertical className="size-4 text-muted" aria-hidden /> Right of inbox
      </span>
    ),
  },
  {
    value: "horizontal",
    label: (
      <span className="inline-flex items-center gap-1.5">
        <SplitHorizontal className="size-4 text-muted" aria-hidden /> Below inbox
      </span>
    ),
  },
];

/** Where an open message shows, as Gmail's reading pane. Only for the deployment's defaults. */
export function ReadingPaneOptions({ value, onChange }: { value: ReadingPane; onChange: (p: ReadingPane) => void }) {
  return (
    <RadioGroup aria-label="Reading pane" value={value} onValueChange={(v) => onChange(v as ReadingPane)} className="flex flex-col gap-0.5">
      {PANES.map((p) => (
        <OptionRow key={p.value} value={p.value} label={p.label}>
          <PaneDrawing split={p.value} />
        </OptionRow>
      ))}
    </RadioGroup>
  );
}

interface LookOption {
  id: string;
  name: string;
  kind: "basic" | Backdrop["kind"];
  /** For Light and Dark, the theme. */
  theme?: Theme;
  backdrop?: Backdrop;
}

const LOOKS: LookOption[] = [
  { id: "light", name: "Light", kind: "basic", theme: "light" },
  { id: "dark", name: "Dark", kind: "basic", theme: "dark" },
  ...BACKDROPS.map((b) => ({ id: b.id, name: b.name, kind: b.kind, backdrop: b })),
];

const GROUPS: { kind: LookOption["kind"]; title: string }[] = [
  { kind: "basic", title: "Basics" },
  { kind: "photo", title: "Photos" },
  { kind: "gradient", title: "Gradients" },
  { kind: "color", title: "Solid colors" },
];

export interface LookValue {
  look: Look;
  /** The text background, while `look` is a background. */
  pane: Theme;
}

/**
 * Themes as a grid of pictures: the first `limit`, or all of them under headings
 * with `grouped`. With a background chosen, Gmail's text background follows.
 * Without `value` and `onChange`, it shows and changes this browser's theme.
 */
export function ThemeOptions({
  limit,
  grouped,
  className,
  value,
  onChange,
}: {
  limit?: number;
  grouped?: boolean;
  className?: string;
  value?: LookValue;
  onChange?: (value: LookValue) => void;
}) {
  const ownLook = useLook(useTheme());
  const ownPane = textBackground.use();
  const look = value?.look ?? ownLook;
  const pane = value?.pane ?? ownPane;
  const pick = (v: string) => (onChange ? onChange({ look: v, pane }) : chooseLook(v));
  const pickPane = (t: Theme) => (onChange ? onChange({ look, pane: t }) : chooseTextBackground(t));
  const grid = cx("grid gap-2.5", className);
  return (
    <div className="flex flex-col gap-4">
      <RadioGroup aria-label="Theme" value={look} onValueChange={(v) => pick(v as string)} className={grouped ? "flex flex-col gap-5" : grid}>
        {grouped
          ? GROUPS.map((g) => (
              <div key={g.kind} role="group" aria-labelledby={`theme-group-${g.kind}`}>
                <h3 id={`theme-group-${g.kind}`} className="mb-2 text-[13px] font-medium text-muted">
                  {g.title}
                </h3>
                <div className={grid}>
                  {LOOKS.filter((l) => l.kind === g.kind).map((l) => (
                    <LookTile key={l.id} look={l} pane={pane} />
                  ))}
                </div>
              </div>
            ))
          : LOOKS.slice(0, limit).map((l) => <LookTile key={l.id} look={l} pane={pane} />)}
      </RadioGroup>
      {look !== "light" && look !== "dark" && (
        <TextBackgroundOptions value={pane} onChange={pickPane} className={grouped ? undefined : "px-2"} />
      )}
    </div>
  );
}

/** Gmail's "Text background": a light or a dark panel over the background. */
function TextBackgroundOptions({ value, onChange, className }: { value: Theme; onChange: (t: Theme) => void; className?: string }) {
  return (
    <div className={cx("flex items-center justify-between gap-4", className)}>
      <span id="text-background-label" className="text-sm">
        Text background
      </span>
      <RadioGroup
        aria-labelledby="text-background-label"
        value={value}
        onValueChange={(v) => onChange(v as Theme)}
        className="flex gap-2"
      >
        {(["light", "dark"] as const).map((t) => (
          <Tip key={t} label={t === "light" ? "Light" : "Dark"}>
            <Radio.Root
              value={t}
              aria-label={t === "light" ? "Light" : "Dark"}
              className={cx(
                "grid size-9 cursor-pointer place-items-center rounded-lg border border-line-strong text-base font-medium outline-offset-2",
                "data-checked:ring-2 data-checked:ring-accent data-checked:ring-offset-2 data-checked:ring-offset-surface",
                t === "light" ? "bg-white text-[#202124]" : "bg-[#202124] text-white",
              )}
            >
              A
            </Radio.Root>
          </Tip>
        ))}
      </RadioGroup>
    </div>
  );
}

function LookTile({ look, pane }: { look: LookOption; pane: Theme }) {
  const b = look.backdrop;
  return (
    <Tip label={b?.credit ? `${look.name} · Photo by ${b.credit}` : look.name}>
      <Radio.Root
        value={look.id}
        aria-label={look.name}
        className="relative aspect-[4/3] cursor-pointer overflow-hidden rounded-lg border border-line outline-offset-2 transition-shadow hover:shadow-md data-checked:ring-2 data-checked:ring-accent data-checked:ring-offset-2 data-checked:ring-offset-surface"
      >
        {!b ? (
          <ThemePreview theme={look.theme ?? "light"} />
        ) : b.thumb ? (
          <img src={b.thumb} alt="" loading="lazy" className="absolute inset-0 size-full object-cover" />
        ) : (
          <span className="absolute inset-0" style={{ backgroundColor: b.color, backgroundImage: b.image }}>
            {/* The mail panel over it, in the text background chosen. */}
            <span
              className={cx(
                "absolute top-[22%] right-[8%] bottom-[10%] left-[30%] rounded-sm",
                pane === "dark" ? "bg-[#1e1e1e]/80" : "bg-white/80",
              )}
            />
          </span>
        )}
        <Radio.Indicator className="absolute top-1 right-1 grid size-5 place-items-center rounded-full bg-accent text-accent-fg shadow">
          <Check className="size-3" />
        </Radio.Indicator>
      </Radio.Root>
    </Tip>
  );
}

const PREVIEW_COLORS: Record<Theme, { bg: string; surface: string; bar: string; compose: string; selected: string }> = {
  light: { bg: "#f6f8fc", surface: "#ffffff", bar: "#d5dce6", compose: "#d8eaff", selected: "#c4ddfc" },
  dark: { bg: "#121212", surface: "#2b2b2b", bar: "#4a4a4a", compose: "#f4f4f4", selected: "#515151" },
};

/** A small drawing of the inbox in a theme's colors. */
function ThemePreview({ theme }: { theme: Theme }) {
  const c = PREVIEW_COLORS[theme];
  return (
    <span aria-hidden className="absolute inset-0 flex overflow-hidden" style={{ background: c.bg }}>
      <span className="flex w-[28%] shrink-0 flex-col gap-[8%] p-[6%]">
        <span className="h-[14%] w-[80%] rounded-sm" style={{ background: c.compose }} />
        <span className="-ml-[25%] h-[8%] w-[110%] rounded-r-full" style={{ background: c.selected }} />
        <span className="h-[6%] w-[70%] rounded-full" style={{ background: c.bar }} />
        <span className="h-[6%] w-[60%] rounded-full" style={{ background: c.bar }} />
      </span>
      <span className="my-[8%] mr-[6%] flex flex-1 flex-col justify-around rounded-sm px-[6%]" style={{ background: c.surface }}>
        {[85, 70, 90, 60].map((w, i) => (
          <span key={i} className="h-[6%] rounded-full" style={{ background: c.bar, width: `${w}%` }} />
        ))}
      </span>
    </span>
  );
}
