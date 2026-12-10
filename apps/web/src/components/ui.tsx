// Small building blocks shared by every screen, built on Base UI (https://base-ui.com).
//
// Base UI parts are unstyled; the classes here give them flaremail's look. Popups
// (dialogs, menus, selects, tooltips, toasts) render in portals on <body>, so a
// screen that restyles its own area, such as the compose window, passes its theme
// class to them through PopupTheme.

import {
  cloneElement,
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type AnchorHTMLAttributes,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Button as BaseButton } from "@base-ui/react/button";
import { Checkbox as BaseCheckbox } from "@base-ui/react/checkbox";
import { Collapsible } from "@base-ui/react/collapsible";
import { CheckboxGroup } from "@base-ui/react/checkbox-group";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { Field as BaseField } from "@base-ui/react/field";
import { Fieldset } from "@base-ui/react/fieldset";
import { Form as BaseForm } from "@base-ui/react/form";
import { Input as BaseInput } from "@base-ui/react/input";
import { Menu as BaseMenu } from "@base-ui/react/menu";
import { Select as BaseSelect } from "@base-ui/react/select";
import { Separator as BaseSeparator } from "@base-ui/react/separator";
import { Switch as BaseSwitch } from "@base-ui/react/switch";
import { Toast } from "@base-ui/react/toast";
import { Tooltip } from "@base-ui/react/tooltip";
import { Check, ChevronRight, ChevronsUpDown, Copy, Loader2, Minus, X } from "./icons";
import { errorMessage } from "../lib/api";

export function cx(...classes: (string | false | null | undefined)[]): string {
  return classes.filter(Boolean).join(" ");
}

/** A class for popups opened from an area with its own colours, such as the compose window. */
export const PopupTheme = createContext<string | undefined>(undefined);

/** The panel of a menu, select or popover. */
export const popupClass =
  "rounded-lg border border-line bg-surface py-1 text-fg shadow-lg outline-none transition-[opacity,scale] duration-150 ease-smooth origin-(--transform-origin) data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0 data-ending-style:duration-100";

const itemClass =
  "flex w-full cursor-default items-center gap-2 px-3 py-1.5 text-left text-sm outline-none select-none data-highlighted:bg-hover data-disabled:opacity-40";

// ---------------------------------------------------------------- buttons

type Variant = "primary" | "secondary" | "ghost" | "danger";

const VARIANTS: Record<Variant, string> = {
  primary: "bg-accent text-accent-fg hover:bg-accent-hover border-transparent",
  secondary: "bg-surface text-fg border-line-strong hover:bg-subtle",
  ghost: "bg-transparent text-fg border-transparent hover:bg-hover",
  danger: "bg-surface text-danger border-line-strong hover:bg-danger-soft",
};

type ButtonProps = Omit<BaseButton.Props, "className"> & { className?: string };

function buttonClass(variant: Variant, size: "sm" | "md", className?: string): string {
  return cx(
    "inline-flex items-center justify-center gap-1.5 rounded-md border font-medium whitespace-nowrap transition-[color,background-color,border-color,opacity,scale] duration-150 ease-smooth active:not-data-disabled:scale-[0.97] data-disabled:cursor-not-allowed data-disabled:opacity-50",
    size === "sm" ? "h-7 px-2.5 text-[13px]" : "h-8.5 px-3.5 text-sm",
    VARIANTS[variant],
    className,
  );
}

export function Button({
  variant = "secondary",
  size = "md",
  busy,
  className,
  children,
  disabled,
  ...rest
}: ButtonProps & { variant?: Variant; size?: "sm" | "md"; busy?: boolean }) {
  return (
    <BaseButton
      {...rest}
      disabled={disabled || busy}
      className={buttonClass(variant, size, className)}
    >
      {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
      {children}
    </BaseButton>
  );
}

/** A link that looks like a Button, such as one that opens another page. */
export function LinkButton({
  variant = "secondary",
  size = "md",
  className,
  ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement> & { variant?: Variant; size?: "sm" | "md" }) {
  return <a {...rest} className={buttonClass(variant, size, className)} />;
}

/** A Base UI button with no styling of its own. */
export function PlainButton({ className, ...rest }: ButtonProps) {
  return <BaseButton {...rest} className={className} />;
}

/**
 * A tooltip on its one child, which must take a ref and spread the props it gets,
 * as Base UI parts and the components here do. It only shows on hover and focus,
 * so the child still needs its own accessible name.
 */
export function Tip({
  label,
  children,
  side = "bottom",
  disabled,
}: {
  label: ReactNode;
  children: ReactElement;
  side?: "top" | "bottom" | "left" | "right";
  disabled?: boolean;
}) {
  const theme = useContext(PopupTheme);
  return (
    <Tooltip.Root disabled={disabled}>
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner side={side} sideOffset={6} className="z-60">
          <Tooltip.Popup
            className={cx(
              "max-w-72 origin-(--transform-origin) rounded-md bg-fg px-2 py-1 text-xs font-medium text-surface shadow-md transition-[opacity,scale] duration-150 ease-smooth data-starting-style:scale-90 data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-75 data-instant:duration-0",
              theme,
            )}
          >
            {label}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

/**
 * An icon-only button, named by `label` and showing it as a tooltip. To make it
 * the trigger of a menu, dialog or popover, or a toggle, pass that part as `render`.
 */
export function IconButton({
  label,
  tooltip,
  className,
  active,
  round,
  render,
  disabled,
  focusableWhenDisabled,
  ...rest
}: ButtonProps & {
  label: string;
  tooltip?: ReactNode;
  active?: boolean;
  /** A circle rather than a rounded square, as in toolbars over a list or a search box. */
  round?: boolean;
  render?: ReactElement<Record<string, unknown>>;
}) {
  const props = {
    ...rest,
    "aria-label": label,
    className: cx(
      "inline-flex size-8 shrink-0 items-center justify-center text-muted",
      round ? "rounded-full" : "rounded-md",
      "transition-[color,background-color,scale] duration-150 ease-smooth hover:bg-hover hover:text-fg active:not-data-disabled:scale-90 data-disabled:cursor-not-allowed data-disabled:opacity-40 data-pressed:text-accent",
      active && "text-accent",
      className,
    ),
  };
  const trigger = render ? (
    cloneElement(render, disabled === undefined ? props : { ...props, disabled })
  ) : (
    <BaseButton {...props} disabled={disabled} focusableWhenDisabled={focusableWhenDisabled} />
  );
  return <Tip label={tooltip ?? label}>{trigger}</Tip>;
}

// ---------------------------------------------------------------- form fields

const fieldClass =
  "w-full rounded-md border border-line-strong bg-surface px-2.5 text-sm text-fg transition-[border-color] duration-150 ease-smooth placeholder:text-faint focus:border-accent focus:outline-none data-disabled:opacity-60 data-invalid:border-danger aria-invalid:border-danger";

const labelClass = "text-[13px] font-medium text-fg";
const hintClass = "text-xs text-muted";

type InputProps = Omit<BaseInput.Props, "className"> & { className?: string };

export function Input({ className, ...rest }: InputProps) {
  return <BaseInput {...rest} className={cx(fieldClass, "h-8.5", className)} />;
}

/** A Base UI input with no styling of its own, for fields styled by their surroundings. */
export function PlainInput({ className, ...rest }: InputProps) {
  return <BaseInput {...rest} className={className} />;
}

/** A labelled field. The Base UI control inside it (such as Input) is labelled and described automatically. */
export function Field({
  label,
  hint,
  error,
  invalid,
  children,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  /** Shown under the control, which is marked invalid. */
  error?: ReactNode;
  invalid?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <BaseField.Root invalid={invalid || Boolean(error)} className={cx("flex flex-col gap-1.5", className)}>
      <BaseField.Label className={labelClass}>{label}</BaseField.Label>
      {children}
      {hint && <BaseField.Description className={hintClass}>{hint}</BaseField.Description>}
      {error && (
        <BaseField.Error match className="text-xs text-danger">
          {error}
        </BaseField.Error>
      )}
    </BaseField.Root>
  );
}

export interface SelectItem<T extends string> {
  value: T;
  label: ReactNode;
}

/**
 * A select with a Base UI popup. Give it a visible `label`, or an `aria-label`.
 * It is its own field, so it can sit inside another Field without taking its label.
 */
export function Select<T extends string>({
  value,
  onValueChange,
  items,
  label,
  hint,
  placeholder,
  disabled,
  className,
  bare,
  "aria-label": ariaLabel,
}: {
  value: T | null;
  onValueChange: (value: T) => void;
  items: SelectItem<T>[];
  label?: ReactNode;
  hint?: ReactNode;
  placeholder?: ReactNode;
  disabled?: boolean;
  className?: string;
  /** No border or padding, for a select that sits in a row styled by its surroundings. */
  bare?: boolean;
  "aria-label"?: string;
}) {
  const theme = useContext(PopupTheme);
  return (
    <BaseField.Root disabled={disabled} className={cx("flex min-w-0 flex-col gap-1.5", className)}>
      {label && (
        <BaseField.Label nativeLabel={false} render={<div />} className={labelClass}>
          {label}
        </BaseField.Label>
      )}
      <BaseSelect.Root<T>
        items={items}
        value={value}
        onValueChange={(v) => {
          if (v !== null) onValueChange(v);
        }}
      >
        <BaseSelect.Trigger
          aria-label={ariaLabel}
          className={cx(
            "flex cursor-default items-center justify-between gap-2 text-left",
            bare ? "h-10 w-full bg-transparent text-sm focus:outline-none" : cx(fieldClass, "h-8.5 data-popup-open:border-accent"),
          )}
        >
          <BaseSelect.Value placeholder={placeholder} className="min-w-0 truncate data-placeholder:text-faint" />
          <BaseSelect.Icon className="shrink-0 text-muted">
            <ChevronsUpDown className="size-3.5" />
          </BaseSelect.Icon>
        </BaseSelect.Trigger>
        <BaseSelect.Portal>
          <BaseSelect.Positioner sideOffset={4} className="z-50 outline-none">
            <BaseSelect.Popup
              className={cx(
                popupClass,
                "scroll-pane max-h-(--available-height) min-w-(--anchor-width) data-[side=none]:min-w-[calc(var(--anchor-width)+1.5rem)]",
                theme,
              )}
            >
              <BaseSelect.List>
                {items.map((item) => (
                  <BaseSelect.Item key={item.value} value={item.value} className={cx(itemClass, "pl-2")}>
                    <span className="flex size-4 shrink-0 items-center justify-center">
                      <BaseSelect.ItemIndicator>
                        <Check className="size-3.5 text-accent" />
                      </BaseSelect.ItemIndicator>
                    </span>
                    <BaseSelect.ItemText className="min-w-0">{item.label}</BaseSelect.ItemText>
                  </BaseSelect.Item>
                ))}
              </BaseSelect.List>
            </BaseSelect.Popup>
          </BaseSelect.Positioner>
        </BaseSelect.Portal>
      </BaseSelect.Root>
      {hint && <BaseField.Description className={hintClass}>{hint}</BaseField.Description>}
    </BaseField.Root>
  );
}

/** A bare checkbox. Wrap it in a <label>, or give it an `aria-label`. */
export function CheckboxControl({ className, ...rest }: Omit<BaseCheckbox.Root.Props, "className"> & { className?: string }) {
  return (
    <BaseCheckbox.Root
      {...rest}
      className={cx(
        "flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-line-strong bg-surface text-accent-fg transition-colors duration-150 ease-smooth data-checked:border-accent data-checked:bg-accent data-indeterminate:border-accent data-indeterminate:bg-accent data-disabled:opacity-50",
        className,
      )}
    >
      <BaseCheckbox.Indicator
        // Shown again from display: none, the tick replays its animation each time.
        className="flex animate-pop-in data-unchecked:hidden"
        render={(props, state) => (
          <span {...props}>{state.indeterminate ? <Minus className="size-3" /> : <Check className="size-3" />}</span>
        )}
      />
    </BaseCheckbox.Root>
  );
}

/** An on/off switch, for a setting that takes effect at once. Give it a label with `aria-label` or `aria-labelledby`. */
export function Switch({ className, ...rest }: Omit<BaseSwitch.Root.Props, "className"> & { className?: string }) {
  return (
    <BaseSwitch.Root
      {...rest}
      className={cx(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-line-strong bg-subtle p-0.5 transition-colors duration-150 ease-smooth data-checked:border-accent data-checked:bg-accent data-disabled:opacity-50",
        className,
      )}
    >
      <BaseSwitch.Thumb className="size-3.5 rounded-full bg-muted shadow-sm transition-[translate,background-color] duration-150 ease-smooth data-checked:translate-x-4 data-checked:bg-accent-fg" />
    </BaseSwitch.Root>
  );
}

export interface CheckboxOption<T extends string> {
  value: T;
  label: ReactNode;
  hint?: ReactNode;
}

/** A group of checkboxes under a legend, holding the values that are ticked. */
export function CheckboxList<T extends string>({
  legend,
  value,
  onValueChange,
  options,
  children,
}: {
  legend: ReactNode;
  value: T[];
  onValueChange: (value: T[]) => void;
  options: CheckboxOption<T>[];
  /** Shown under the checkboxes, such as a note when there are none. */
  children?: ReactNode;
}) {
  return (
    <Fieldset.Root
      render={<CheckboxGroup value={value} onValueChange={(v) => onValueChange(v as T[])} />}
      className="flex flex-col gap-2"
    >
      <Fieldset.Legend className={cx(labelClass, "mb-1.5")}>{legend}</Fieldset.Legend>
      {options.map((o) => (
        <label key={o.value} className="flex cursor-pointer items-start gap-2 text-sm">
          <CheckboxControl value={o.value} className="mt-0.5" />
          <span>
            {o.label}
            {o.hint && <span className="block text-xs text-muted">{o.hint}</span>}
          </span>
        </label>
      ))}
      {children}
    </Fieldset.Root>
  );
}

/**
 * A form. `onSubmit` runs after the browser's submit is cancelled, and only once
 * every field inside is valid.
 */
/** A form whose submit is handled in JavaScript; the browser never posts it. */
export function Form({
  onSubmit,
  ...props
}: Omit<BaseForm.Props, "onSubmit" | "onFormSubmit" | "className"> & { onSubmit: () => void; className?: string }) {
  return <BaseForm {...props} onFormSubmit={() => onSubmit()} />;
}

// ---------------------------------------------------------------- feedback

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cx("size-4 animate-spin text-muted", className)} aria-label="Loading" />;
}

export function Loading({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="flex animate-fade-in-late items-center justify-center gap-2 p-8 text-sm text-muted">
      <Spinner /> {label}
    </div>
  );
}

export function ErrorBox({ error, title, onRetry }: { error: unknown; title?: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="animate-drop-in rounded-md border border-danger/30 bg-danger-soft px-3 py-2.5 text-sm text-danger">
      {title && <p className="font-medium">{title}</p>}
      <p>{errorMessage(error)}</p>
      {onRetry && (
        <PlainButton className="mt-1 font-medium underline" onClick={onRetry}>
          Try again
        </PlainButton>
      )}
    </div>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn" | "ok"; children: ReactNode }) {
  const tones = {
    info: "border-line bg-subtle text-fg",
    warn: "border-warn/30 bg-warn-soft text-warn",
    ok: "border-ok/30 bg-ok-soft text-ok",
  };
  return <div className={cx("rounded-md border px-3 py-2.5 text-sm", tones[tone])}>{children}</div>;
}

export function EmptyState({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex h-full animate-rise-in flex-col items-center justify-center gap-2 p-8 text-center">
      {icon && <div className="text-faint">{icon}</div>}
      <p className="font-medium">{title}</p>
      {children && <div className="max-w-sm text-sm text-muted">{children}</div>}
    </div>
  );
}

/**
 * A list that a query loads: a spinner, then its error, or `empty` in a card when there is
 * nothing, or else `children` given the items. With `retry`, the error offers to try again.
 */
export function QueryList<T>({
  query,
  empty,
  retry,
  children,
}: {
  query: UseQueryResult<T[]>;
  empty: ReactNode;
  retry?: boolean;
  children: (items: T[]) => ReactNode;
}) {
  if (query.isPending) return <Loading />;
  if (query.isError) return <ErrorBox error={query.error} onRetry={retry ? () => void query.refetch() : undefined} />;
  if (query.data.length === 0) return <Card>{empty}</Card>;
  return children(query.data);
}

export function Badge({ tone = "neutral", children }: { tone?: "neutral" | "ok" | "warn" | "danger" | "accent"; children: ReactNode }) {
  const tones = {
    neutral: "bg-subtle text-muted",
    ok: "bg-ok-soft text-ok",
    warn: "bg-warn-soft text-warn",
    danger: "bg-danger-soft text-danger",
    accent: "bg-accent-soft text-accent",
  };
  return (
    <span className={cx("inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium whitespace-nowrap", tones[tone])}>
      {children}
    </span>
  );
}

export function Separator({ className }: { className?: string }) {
  return <BaseSeparator orientation="vertical" className={cx("mx-1 h-5 w-px shrink-0 bg-line", className)} />;
}

const AVATAR_COLORS = ["#d9480f", "#2b8a3e", "#1971c2", "#9c36b5", "#e67700", "#0c8599", "#c2255c", "#5f3dc4"];

const AVATAR_SIZES = { sm: "size-8 text-sm", md: "size-9 text-sm", lg: "size-14 text-2xl" };

/** A round badge with a name's first letter, in a color picked from the name. Decorative. */
export function Avatar({ name, size = "md" }: { name: string; size?: keyof typeof AVATAR_SIZES }) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const letter = (name.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase();
  return (
    <span
      aria-hidden
      className={cx("flex shrink-0 items-center justify-center rounded-full font-semibold text-white select-none", AVATAR_SIZES[size])}
      style={{ background: AVATAR_COLORS[h % AVATAR_COLORS.length] }}
    >
      {letter}
    </span>
  );
}

// ---------------------------------------------------------------- dialogs

const backdropClass =
  "fixed inset-0 z-50 bg-black/35 transition-opacity duration-200 ease-smooth data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-150 supports-[-webkit-touch-callout:none]:absolute";

const dialogClass =
  "fixed top-1/2 left-1/2 z-50 flex max-h-[85dvh] w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg border border-line bg-surface text-fg shadow-xl outline-none transition-[opacity,scale] duration-200 ease-smooth data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-[0.97] data-ending-style:opacity-0 data-ending-style:duration-150";

/** Text fields a dialog can start on: not hidden form inputs, checkboxes' inputs or disabled ones. */
const FIRST_FIELD = 'input:not([type=hidden]):not([aria-hidden="true"]):not(:disabled), textarea:not(:disabled)';

export function Dialog({
  open,
  onClose,
  onClosed,
  title,
  children,
  footer,
  wide,
  initialFocus,
  finalFocus,
}: {
  open: boolean;
  onClose: () => void;
  /** Runs once the dialog has finished closing, after its animation. */
  onClosed?: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  /** Where focus starts. By default, the first text field, or else the dialog's first control. */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Pass false to leave focus alone on closing, when `onClosed` moves it itself. */
  finalFocus?: false;
}) {
  const body = useRef<HTMLDivElement>(null);
  const theme = useContext(PopupTheme);
  return (
    <BaseDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed?.();
      }}
    >
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className={backdropClass} />
        <BaseDialog.Popup
          // Base UI leaves modal dialogs unmarked; shortcuts (lib/hotkeys.ts) look for this.
          aria-modal
          // On touch, focusing a field would open the keyboard over the dialog.
          initialFocus={initialFocus ?? ((type) => (type === "touch" ? true : (body.current?.querySelector<HTMLElement>(FIRST_FIELD) ?? true)))}
          finalFocus={finalFocus}
          className={cx(dialogClass, wide ? "max-w-2xl" : "max-w-md", theme)}
        >
          <div className="flex items-center justify-between border-b border-line px-5 py-3">
            <BaseDialog.Title className="text-base font-semibold">{title}</BaseDialog.Title>
            <IconButton label="Close" render={<BaseDialog.Close />}>
              <X className="size-4" />
            </IconButton>
          </div>
          <div ref={body} className="scroll-pane flex min-h-0 flex-col gap-4 px-5 py-4">
            {children}
          </div>
          {footer && <div className="flex justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}

export interface ConfirmOptions {
  title: string;
  description?: ReactNode;
  /** The confirming button's text. */
  confirmLabel: string;
  danger?: boolean;
  /** Text the person must type before they can confirm. */
  typeToConfirm?: string;
}

const ConfirmContext = createContext<(options: ConfirmOptions) => Promise<boolean>>(async () => false);

/** Asks before an action, in an alert dialog. Resolves true when the person confirms. */
export function useConfirm() {
  return useContext(ConfirmContext);
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<ConfirmOptions | null>(null);
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const resolver = useRef<((ok: boolean) => void) | null>(null);
  const settle = (ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    setOpen(false);
  };
  const confirm = useCallback(
    (options: ConfirmOptions) =>
      new Promise<boolean>((resolve) => {
        resolver.current?.(false);
        resolver.current = resolve;
        setTyped("");
        setRequest(options);
        setOpen(true);
      }),
    [],
  );
  const blocked = request?.typeToConfirm !== undefined && typed.trim() !== request.typeToConfirm;
  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <AlertDialog.Root
        open={open}
        onOpenChange={(next) => {
          if (!next) settle(false);
        }}
        onOpenChangeComplete={(next) => {
          if (!next) setRequest(null);
        }}
      >
        <AlertDialog.Portal>
          <AlertDialog.Backdrop className={backdropClass} />
          <AlertDialog.Popup aria-modal className={cx(dialogClass, "max-w-md gap-3 p-5")}>
            {request && (
              <Form
                className="flex flex-col gap-3"
                onSubmit={() => {
                  if (!blocked) settle(true);
                }}
              >
                <AlertDialog.Title className="text-base font-semibold">{request.title}</AlertDialog.Title>
                {request.description && <AlertDialog.Description className="text-sm text-muted">{request.description}</AlertDialog.Description>}
                {request.typeToConfirm !== undefined && (
                  <Field label={<>Type <span className="font-mono">{request.typeToConfirm}</span> to confirm</>}>
                    <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
                  </Field>
                )}
                <div className="mt-2 flex justify-end gap-2">
                  <AlertDialog.Close render={<Button />}>Cancel</AlertDialog.Close>
                  <Button type="submit" variant={request.danger ? "danger" : "primary"} disabled={blocked}>
                    {request.confirmLabel}
                  </Button>
                </div>
              </Form>
            )}
          </AlertDialog.Popup>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </ConfirmContext.Provider>
  );
}

/** A secret shown once, with a copy button. */
export function SecretField({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[13px] font-medium">{label}</span>
      <div className="flex items-center gap-2">
        <code className="flex-1 overflow-x-auto rounded-md border border-line-strong bg-subtle px-2.5 py-2 font-mono text-sm whitespace-nowrap select-all">
          {value}
        </code>
        <Button
          size="md"
          onClick={() => {
            void navigator.clipboard.writeText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? <Check className="size-4 animate-pop-in" /> : <Copy className="size-4" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- toasts

/** One manager for the whole app, so showing a toast does not re-render every screen that can show one. */
const toastManager = Toast.createToastManager();

export function ToastProvider({ children }: { children: ReactNode }) {
  return (
    <Toast.Provider toastManager={toastManager} limit={3}>
      {children}
      <Toast.Portal>
        <Toast.Viewport className="fixed bottom-4 left-1/2 z-70 flex w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-col items-center gap-2 outline-none md:bottom-6 md:left-6 md:translate-x-0 md:items-start">
          <ToastList />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}

function ToastList() {
  const { toasts } = Toast.useToastManager();
  return toasts.map((t) => (
    <Toast.Root
      key={t.id}
      toast={t}
      swipeDirection="down"
      className={cx(
        "flex min-h-12 items-center gap-3 rounded-lg py-2 pr-2 pl-4 text-sm shadow-lg transition-[opacity,translate,scale] duration-300 ease-drawer [translate:0_var(--toast-swipe-movement-y)] select-none data-limited:hidden data-starting-style:translate-y-4 data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0 data-ending-style:duration-200 data-swiping:duration-0",
        t.type === "error" ? "bg-danger text-white" : "bg-fg text-surface",
      )}
    >
      <Toast.Content className="flex items-center gap-3">
        <Toast.Description />
        <Toast.Action className="rounded px-2 py-1 font-semibold hover:bg-current/10" />
        <Toast.Close aria-label="Dismiss" className="grid size-8 place-items-center rounded-full opacity-70 hover:bg-current/10 hover:opacity-100">
          <X className="size-4" />
        </Toast.Close>
      </Toast.Content>
    </Toast.Root>
  ));
}

const toast = {
  info(text: string, action?: { label: string; run: () => void }) {
    const id: string = toastManager.add({
      description: text,
      actionProps: action && {
        children: action.label,
        onClick: () => {
          action.run();
          toastManager.close(id);
        },
      },
    });
  },
  error(err: unknown) {
    toastManager.add({ description: errorMessage(err), type: "error", priority: "high", timeout: 8000 });
  },
};

export function useToast() {
  return toast;
}

// ---------------------------------------------------------------- menus

/**
 * A dropdown menu. `trigger` must contain a MenuTrigger, such as
 * `<IconButton label="More" render={<MenuTrigger />} />`.
 */
export function Menu({
  trigger,
  children,
  align = "start",
  side = "bottom",
  onOpenChange,
  finalFocus,
  className,
}: {
  trigger: ReactNode;
  children: ReactNode;
  align?: "start" | "end";
  side?: "top" | "bottom";
  onOpenChange?: (open: boolean) => void;
  /** Where focus goes on closing; by default back to the trigger. */
  finalFocus?: BaseMenu.Popup.Props["finalFocus"];
  className?: string;
}) {
  const theme = useContext(PopupTheme);
  return (
    <BaseMenu.Root onOpenChange={onOpenChange}>
      {trigger}
      <BaseMenu.Portal>
        <BaseMenu.Positioner side={side} align={align} sideOffset={4} className="z-50 outline-none">
          <BaseMenu.Popup finalFocus={finalFocus} className={cx(popupClass, "scroll-pane max-h-[min(20rem,var(--available-height))] min-w-48", theme, className)}>
            {children}
          </BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  );
}

export const MenuTrigger = BaseMenu.Trigger;

export function MenuItem({
  onClick,
  children,
  danger,
  disabled,
}: {
  onClick: () => void;
  children: ReactNode;
  danger?: boolean;
  disabled?: boolean;
}) {
  return (
    <BaseMenu.Item onClick={onClick} disabled={disabled} className={cx(itemClass, danger && "text-danger")}>
      {children}
    </BaseMenu.Item>
  );
}

/** Choices in a menu, one of which is current, marked with a check. */
export function MenuRadioGroup({ value, onValueChange, children }: { value: string; onValueChange: (value: string) => void; children: ReactNode }) {
  return (
    <BaseMenu.RadioGroup value={value} onValueChange={(v) => onValueChange(v as string)}>
      {children}
    </BaseMenu.RadioGroup>
  );
}

export function MenuRadioItem({ value, children }: { value: string; children: ReactNode }) {
  return (
    <BaseMenu.RadioItem value={value} closeOnClick className={cx(itemClass, "relative pl-9")}>
      <BaseMenu.RadioItemIndicator className="absolute left-3 flex">
        <Check className="size-4" />
      </BaseMenu.RadioItemIndicator>
      {children}
    </BaseMenu.RadioItem>
  );
}

/** A menu item that is a link: an `href`, or a router link passed as `render`. */
export function MenuLinkItem({ href, render, children, className }: { href?: string; render?: ReactElement; children: ReactNode; className?: string }) {
  return (
    <BaseMenu.LinkItem href={href} render={render} closeOnClick className={cx(itemClass, className)}>
      {children}
    </BaseMenu.LinkItem>
  );
}

// ---------------------------------------------------------------- layout helpers

export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  useEffect(() => {
    document.title = `${title} - flaremail`;
  }, [title]);
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div className="min-w-0 flex-1 basis-72">
        <h1 className="text-[22px] leading-8 font-normal">{title}</h1>
        {description && <p className="mt-1 max-w-2xl text-sm leading-relaxed text-muted">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 gap-2">{actions}</div>}
    </div>
  );
}

const TILE_TONES = {
  accent: "bg-accent-soft text-accent",
  ok: "bg-ok-soft text-ok",
  warn: "bg-warn-soft text-warn",
  danger: "bg-danger-soft text-danger",
  neutral: "bg-subtle text-muted",
};

/** An icon in a tinted circle, at the start of a row or card. Decorative. */
export function IconTile({ tone = "accent", children }: { tone?: keyof typeof TILE_TONES; children: ReactNode }) {
  return (
    <span aria-hidden className={cx("grid size-10 shrink-0 place-items-center rounded-full [&_svg]:size-5", TILE_TONES[tone])}>
      {children}
    </span>
  );
}

/** A titled group of settings or rows on a page. */
export function Section({
  title,
  description,
  actions,
  children,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="mb-8">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 className="text-base font-medium">{title}</h2>
          {description && <p className="mt-0.5 max-w-2xl text-sm text-muted">{description}</p>}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** Rows of things, such as app passwords or people, in a card. Holds `Item`s. */
export function ItemList({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Card className="overflow-hidden">
      <ul aria-label={label} className="divide-y divide-line">
        {children}
      </ul>
    </Card>
  );
}

/**
 * One row of an `ItemList`: an icon or avatar, a title, a line of details, and
 * controls at the end. With `onOpen`, the row is a button that opens the thing,
 * and `trailing` must hold nothing interactive.
 */
export function Item({
  leading,
  title,
  details,
  trailing,
  onOpen,
  openLabel,
}: {
  leading?: ReactNode;
  title: ReactNode;
  /** Shown under the title, separated by dots. Empty entries are skipped. */
  details?: ReactNode[];
  trailing?: ReactNode;
  onOpen?: () => void;
  /** The open button's accessible name, when the title alone does not say what opening does. */
  openLabel?: string;
}) {
  const parts = (details ?? []).filter((d) => d !== null && d !== undefined && d !== false && d !== "");
  const body = (
    <>
      {leading}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">{title}</span>
        {parts.length > 0 && (
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[13px] text-muted">
            {parts.map((d, i) => (
              <Fragment key={i}>
                {i > 0 && <span aria-hidden>·</span>}
                <span className="min-w-0 break-words">{d}</span>
              </Fragment>
            ))}
          </span>
        )}
      </span>
    </>
  );
  if (onOpen) {
    return (
      <li>
        <BaseButton
          onClick={onOpen}
          aria-label={openLabel}
          className="group flex w-full items-center gap-4 px-4 py-3 text-left outline-offset-[-2px] transition-colors duration-150 ease-smooth hover:bg-row-hover"
        >
          {body}
          {trailing && <span className="hidden shrink-0 items-center gap-2 sm:flex">{trailing}</span>}
          <ChevronRight className="size-4 shrink-0 text-faint transition-transform duration-150 ease-smooth group-hover:translate-x-0.5" aria-hidden />
        </BaseButton>
      </li>
    );
  }
  return (
    <li className="flex items-center gap-4 px-4 py-3">
      {body}
      {trailing && <span className="flex shrink-0 items-center gap-2">{trailing}</span>}
    </li>
  );
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("rounded-lg border border-line bg-surface", className)}>{children}</div>;
}

/**
 * Content that slides open and shut under a button elsewhere, which keeps its own
 * aria-expanded and points at `id` with aria-controls. Closed, the content is not
 * rendered at all.
 */
export function Collapse({ open, id, className, children }: { open: boolean; id?: string; className?: string; children: ReactNode }) {
  return (
    <Collapsible.Root open={open}>
      <Collapsible.Panel
        id={id}
        className="h-(--collapsible-panel-height) overflow-hidden transition-[height,opacity] duration-250 ease-smooth data-ending-style:h-0 data-ending-style:opacity-0 data-ending-style:duration-200 data-starting-style:h-0 data-starting-style:opacity-0"
      >
        <div className={className}>{children}</div>
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}

export function Table({ head, children }: { head: ReactNode[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-line text-left text-xs font-medium tracking-wide text-muted uppercase">
            {head.map((h, i) => (
              <th key={i} className="px-4 py-2.5 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">{children}</tbody>
      </table>
    </div>
  );
}

export function Td({ children, className }: { children?: ReactNode; className?: string }) {
  return <td className={cx("px-4 py-3 align-top", className)}>{children}</td>;
}
