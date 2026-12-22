// Forms and what goes in them.

import { useContext, type ReactNode } from "react";
import { Checkbox as BaseCheckbox } from "@base-ui/react/checkbox";
import { CheckboxGroup } from "@base-ui/react/checkbox-group";
import { Field as BaseField } from "@base-ui/react/field";
import { Fieldset } from "@base-ui/react/fieldset";
import { Form as BaseForm } from "@base-ui/react/form";
import { Input as BaseInput } from "@base-ui/react/input";
import { Select as BaseSelect } from "@base-ui/react/select";
import { Switch as BaseSwitch } from "@base-ui/react/switch";
import { Check, ChevronsUpDown, Minus } from "../icons";
import { cx, popupClass, PopupTheme } from "./classes";
import { itemClass } from "./menus";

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

interface SelectItem<T extends string> {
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
        // The tick pops in as the box is ticked. A box shown already ticked just has it, and so
        // does one shown again from display: none, where an animation would play again.
        className="flex transition-[scale,opacity] duration-280 ease-pop data-starting-style:scale-40 data-starting-style:opacity-0 data-unchecked:hidden"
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

interface CheckboxOption<T extends string> {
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
