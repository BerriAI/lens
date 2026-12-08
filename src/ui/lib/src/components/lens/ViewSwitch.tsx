"use client";

import { cn } from "../../lib/cva.config";

export type View = "company" | "developer";
export interface ViewSwitchProps {
  readonly current: View;
  readonly choose: (next: View) => void;
}

const VIEWS = [
  { value: "developer", label: "Developer" },
  { value: "company", label: "Company" },
] as const;

export function ViewSwitch({ current, choose }: ViewSwitchProps) {
  return (
    <div role="group" aria-label="View" className="mb-3 grid grid-cols-2 gap-1 rounded-md bg-muted/50 p-1">
      {VIEWS.map(({ value, label }) => (
        <button
          key={value}
          type="button"
          aria-pressed={current === value}
          onClick={() => current !== value && choose(value)}
          className={cn(
            "h-7 rounded-sm text-[13px] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
            current === value && "bg-background text-foreground shadow-sm",
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
