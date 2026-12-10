"use client";

import type { TraceSummary } from "../../types";
import type { TimeWindow } from "../../../../shared/timeRange/timeRange";

import { Switch } from "../../../../ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../../ui/select";
import { useRunFilterRouting } from "../../routing";
import { RunSearch } from "./RunSearch";

interface RunsToolbarProps {
  query: string;
  onQueryChange: (value: string) => void;
  runs: readonly TraceSummary[];
  /** The range the list shows, for the copied query. */
  range?: TimeWindow;
  /** The list is reloading for a new range; the search box shows a spinner. */
  busy?: boolean;
  /** Extra controls (time range, live tail) rendered on the right. */
  children?: React.ReactNode;
}

export function RunsToolbar({ query, onQueryChange, runs, range, busy, children }: RunsToolbarProps) {
  const { status, setStatus, includeInternal, setIncludeInternal, chatsOnly, setChatsOnly } = useRunFilterRouting();
  const statuses = [
    { value: "all", label: "All status" },
    { value: "ok", label: "No errors" },
    { value: "error", label: "With errors" },
  ];
  return (
    <div className="lens-toolbar flex min-w-0 shrink-0 flex-wrap items-stretch border-b border-border bg-card">
      <RunSearch value={query} onChange={onQueryChange} runs={runs} range={range} busy={busy} />
      <div className="flex h-10 shrink-0 items-center border-l border-border px-2">
        <Select
          items={statuses}
          value={status}
          onValueChange={(value: "all" | "ok" | "error" | null) => value !== null && setStatus(value)}
        >
          <SelectTrigger size="sm" className="h-7 min-w-28 bg-background text-xs" aria-label="Filter traces by status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {statuses.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <label
        className="flex h-10 shrink-0 cursor-pointer items-center gap-2 border-l border-border px-3 text-xs text-muted-foreground"
        title="Traces with no model call and no tool call, such as an agent's own startup or database spans"
      >
        <Switch size="sm" checked={includeInternal} onCheckedChange={setIncludeInternal} />
        Internal traces
      </label>
      <label
        className="flex h-10 shrink-0 cursor-pointer items-center gap-2 border-l border-border px-3 text-xs text-muted-foreground"
        title="Show only traces with a recorded session ID"
      >
        <Switch size="sm" checked={chatsOnly} onCheckedChange={setChatsOnly} />
        Chats only
      </label>
      {children && <div className="contents [&>*]:h-10">{children}</div>}
    </div>
  );
}
