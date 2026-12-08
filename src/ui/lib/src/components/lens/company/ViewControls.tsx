import { Button } from "../../ui/button";

const views = [
  { value: "developer", label: "Dev view" },
  { value: "company", label: "Exec/Admin view" },
] as const;

export type View = (typeof views)[number]["value"];

export function WorkspaceViewSwitch({ current, onChange }: {
  current: View;
  onChange: (view: View) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Lens workspace view"
      className="inline-flex shrink-0 items-center rounded-md bg-muted p-0.5"
    >
      {views.map(({ value, label }) => (
        <Button
          key={value}
          variant="ghost"
          size="sm"
          className="h-7 whitespace-nowrap px-2 text-xs aria-pressed:bg-background aria-pressed:shadow-sm"
          aria-pressed={current === value}
          onClick={() => { if (current !== value) onChange(value); }}
        >
          {label}
        </Button>
      ))}
    </div>
  );
}
