// Toasts: short messages that go away by themselves.

import type { ReactNode } from "react";
import { Toast } from "@base-ui/react/toast";
import { X } from "../icons";
import { errorMessage } from "../../lib/api";
import { cx } from "./classes";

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
  /**
   * A failure the person can do something about, which stays until they do or dismiss it:
   * going away by itself, it would take the way to put it right with it. `dismissed` runs
   * when it was closed without the action.
   */
  problem(text: string, action: { label: string; run: () => void }, dismissed?: () => void) {
    let acted = false;
    const id: string = toastManager.add({
      description: text,
      type: "error",
      priority: "high",
      timeout: 0,
      actionProps: {
        children: action.label,
        onClick: () => {
          acted = true;
          action.run();
          toastManager.close(id);
        },
      },
      onClose: () => {
        if (!acted) dismissed?.();
      },
    });
  },
};

export function useToast() {
  return toast;
}
