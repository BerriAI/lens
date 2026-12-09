import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

export function PromptCard({ icon: Icon, title, actions, children, className = "" }: {
  icon: LucideIcon;
  title: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return <section className={`lens-panel grid min-w-0 content-start ${className}`}>
    <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
      <h3 className="flex items-center gap-2 text-sm font-semibold"><Icon aria-hidden className="size-4 text-muted-foreground" />{title}</h3>
      {actions}
    </header>
    {children}
  </section>;
}
