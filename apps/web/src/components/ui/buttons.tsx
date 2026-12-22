// Buttons, links that look like them, and tooltips.

import { cloneElement, useContext, type AnchorHTMLAttributes, type ReactElement, type ReactNode } from "react";
import { Button as BaseButton } from "@base-ui/react/button";
import { Tooltip } from "@base-ui/react/tooltip";
import { Loader2 } from "../icons";
import { cx, PopupTheme } from "./classes";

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
