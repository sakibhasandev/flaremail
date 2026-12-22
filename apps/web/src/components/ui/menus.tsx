// Menus that open from a button.

import { useContext, type ReactElement, type ReactNode } from "react";
import { Menu as BaseMenu } from "@base-ui/react/menu";
import { Check } from "../icons";
import { cx, popupClass, PopupTheme } from "./classes";

export const itemClass =
  "flex w-full cursor-default items-center gap-2 px-3 py-1.5 text-left text-sm outline-none select-none data-highlighted:bg-hover data-disabled:opacity-40";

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
