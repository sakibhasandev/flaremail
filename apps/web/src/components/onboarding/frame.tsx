// Setup's pages outside the wizard: centered, under flaremail's name.

import { useEffect, type ReactNode } from "react";
import { Card, cx, IconTile } from "../ui";

export function Brand({ className }: { className?: string }) {
  return (
    <div className={cx("flex items-center gap-1.5 text-base leading-none font-medium tracking-tight", className)}>
      <img src="/flaremail-mark.png" alt="" className="size-6 shrink-0" />
      flaremail
    </div>
  );
}

/** One card in the middle of the page, for the screens before and after the steps. */
export function Centered({
  icon,
  tone = "accent",
  title,
  children,
  footer,
}: {
  icon: ReactNode;
  tone?: "accent" | "ok" | "warn";
  title: string;
  children: ReactNode;
  /** A band under the card's body, for a second part such as a form. */
  footer?: ReactNode;
}) {
  useEffect(() => {
    document.title = `${title} - flaremail`;
  }, [title]);
  return (
    <div className="app-backdrop scroll-pane flex h-full flex-col items-center overflow-auto px-4 py-10 sm:py-14">
      <div className="my-auto flex w-full max-w-lg flex-col items-center">
        <Brand className="app-chrome mb-7" />
        <Card className="w-full animate-rise-in overflow-hidden shadow-lg">
          <div className="p-6 sm:p-8">
            <div className="mb-5 animate-pop-in [animation-delay:120ms]">
              <IconTile tone={tone}>{icon}</IconTile>
            </div>
            <h1 className="mb-2 text-[26px] leading-9 font-normal tracking-tight">{title}</h1>
            <div className="space-y-4 text-sm leading-relaxed text-muted">{children}</div>
          </div>
          {footer && <div className="border-t border-line bg-subtle/50 p-6 sm:px-8">{footer}</div>}
        </Card>
      </div>
    </div>
  );
}
