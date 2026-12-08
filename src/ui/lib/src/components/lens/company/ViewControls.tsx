import { ChartNoAxesColumn, CodeXml, Settings2 } from "lucide-react";
import { Button } from "../../ui/button";
import { cn } from "../../../lib/cva.config";

const views = [
  { value: "developer", label: "Dev view" },
  { value: "company", label: "Exec/Admin view" },
] as const;

export type View = (typeof views)[number]["value"];
export type ViewAction = View | "settings";
export type WorkspaceViewControl =
  | { current: View; onChange: (view: View) => void }
  | { current: null; onSetup: () => void };

const icons = { developer: CodeXml, company: ChartNoAxesColumn, settings: Settings2 };
const setup = [{ value: "settings", label: "Set up both views" }] as const;

export function workspaceViewNavigation(control: WorkspaceViewControl) {
  return { current: control.current, options: control.current === null ? setup : views };
}

export function selectWorkspaceView(control: WorkspaceViewControl, value: ViewAction) {
  if (control.current === null) {
    if (value !== "settings") return false;
    control.onSetup();
  } else if (value !== "settings" && value !== control.current) {
    control.onChange(value);
  } else {
    return false;
  }
  return true;
}

export function WorkspaceViewSwitch({ control, compact = false, afterChange }: {
  control: WorkspaceViewControl;
  compact?: boolean;
  afterChange?: () => void;
}) {
  const { current, options } = workspaceViewNavigation(control);
  return (
    <div
      role="group"
      aria-label="Lens workspace view"
      className={cn(
        "grid w-full shrink-0 rounded-lg border border-sidebar-border bg-muted/70 p-0.5",
        !compact && current !== null && "grid-cols-[2fr_3fr]",
      )}
    >
      {options.map(({ value, label }) => {
        const Icon = icons[value];
        return (
          <Button
            key={value}
            variant="ghost"
            size="sm"
            className="h-8 min-w-0 whitespace-nowrap px-1 text-xs text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm dark:aria-pressed:bg-background"
            aria-pressed={current === null ? undefined : current === value}
            title={compact ? label : undefined}
            onClick={() => { if (selectWorkspaceView(control, value)) afterChange?.(); }}
          >
            {compact && <Icon aria-hidden />}
            <span className={compact ? "sr-only" : undefined}>{label}</span>
          </Button>
        );
      })}
    </div>
  );
}
