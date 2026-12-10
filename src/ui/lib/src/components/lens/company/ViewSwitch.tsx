"use client";
import { createContext, useContext } from "react";
import { cn } from "../../../lib/cva.config";

export type LensView = "developer" | "company";
export const LENS_VIEWS: readonly { value: LensView; label: string; docs: string }[] = [
  { value: "developer", label: "Developer", docs: "https://docs.litellm.ai/docs/proxy/lens/agent-development" },
  { value: "company", label: "Internal", docs: "https://docs.litellm.ai/docs/proxy/lens/company-usage" },
];
export const viewDocs = (view: LensView) => LENS_VIEWS.find((item) => item.value === view)!.docs;

export const LensViewContext = createContext<{
  readonly current: LensView;
  readonly choose: (view: LensView) => void;
  readonly openTraces: (view: LensView) => void;
} | null>(null);

export const useLensView = () => useContext(LensViewContext);

export function ViewSwitch() {
  const view = useLensView();
  if (!view) return null;
  return (
    <div role="radiogroup" aria-label="Lens view" className="inline-flex h-8 shrink-0 items-center rounded-md bg-muted p-0.5">
      {LENS_VIEWS.map(({ value, label }) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={view.current === value}
          onClick={() => view.current !== value && view.choose(value)}
          className={cn(
            "h-7 rounded-[5px] px-3 text-[13px] font-medium text-muted-foreground transition-colors hover:text-foreground",
            view.current === value && "bg-background text-foreground shadow-sm",
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
