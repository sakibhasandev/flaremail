// Dialogs, and asking someone to confirm.

import { createContext, useCallback, useContext, useRef, useState, type ReactNode, type RefObject } from "react";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { X } from "../icons";
import { Button, IconButton } from "./buttons";
import { cx, PopupTheme } from "./classes";
import { Field, Form, Input } from "./fields";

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

interface ConfirmOptions {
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
