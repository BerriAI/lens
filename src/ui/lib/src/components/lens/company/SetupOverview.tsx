"use client";

import { useQuery } from "@tanstack/react-query";
import { LockKeyhole } from "lucide-react";
import { Button } from "../../ui/button";
import type { TracesApi } from "../traces/api";
import { formatRunTimestamp } from "../../../utils/activityTimestamp";
import type { ModelRole } from "./modelSetup";

export function SetupOverview({
  missing,
  canManage,
  openSetup,
  openTraces,
  openTrace,
  api,
  scopeKey,
  startMs,
  endMs,
}: {
  missing: readonly { key: ModelRole; label: string }[];
  canManage: boolean;
  openSetup: () => void;
  openTraces: () => void;
  openTrace: (id: string, ref: string) => void;
  api: TracesApi;
  scopeKey: readonly unknown[];
  startMs: number;
  endMs: number;
}) {
  const recent = useQuery({
    queryKey: ["company-setup-traces", ...scopeKey, startMs, endMs],
    queryFn: ({ signal }) =>
      api.list(
        { startMs, endMs },
        { sort: "start", agent: "", includeInternal: false },
        signal,
      ),
    retry: false,
    staleTime: 30_000,
  });
  return (
    <>
      <section className="lens-panel flex flex-wrap items-center justify-between gap-4 p-5">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold tracking-tight">
            Set up your models
          </h2>
          <p className="text-sm text-muted-foreground">
            {canManage
              ? "Unlock work breakdowns, potential skills, and signals."
              : "Your workspace administrator can unlock analysis. You can browse traces now."}
          </p>
          <p className="text-xs text-muted-foreground">
            {missing.map(({ label }) => label).join(", ")} required
          </p>
        </div>
        {canManage && <Button onClick={openSetup}>Set up models</Button>}
      </section>
      <section className="lens-panel">
        <div className="eff-panelhead">
          <h2 className="text-sm font-semibold">Recent traces</h2>
          <Button variant="link" size="sm" onClick={openTraces}>
            View traces
          </Button>
        </div>
        {recent.isPending ? (
          <p className="px-5 pb-4 text-sm text-muted-foreground" role="status">
            Loading traces…
          </p>
        ) : recent.isError ? (
          <p className="px-5 pb-4 text-sm" role="alert">
            Could not load recent traces.{" "}
            <Button
              variant="link"
              size="sm"
              onClick={() => void recent.refetch()}
            >
              Retry
            </Button>
          </p>
        ) : recent.data.data.length ? (
          recent.data.data.slice(0, 3).map((trace) => (
            <button
              key={trace.trace_ref || trace.trace_id}
              onClick={() => openTrace(trace.trace_id, trace.trace_ref ?? "")}
              className="flex w-full items-center justify-between gap-4 border-t px-5 py-3 text-left text-sm hover:bg-muted/50"
            >
              <span className="truncate">{trace.name || trace.trace_id}</span>
              <time
                className="shrink-0 text-xs text-muted-foreground"
                dateTime={trace.start_time}
              >
                {formatRunTimestamp(trace.start_time)}
              </time>
            </button>
          ))
        ) : (
          <p className="px-5 pb-4 text-sm text-muted-foreground">
            No traces in this date range.
          </p>
        )}
      </section>
      <div className="grid gap-3 sm:grid-cols-3">
        {["Work breakdown", "Potential Skills", "Signals"].map((label) => (
          <section
            key={label}
            aria-disabled="true"
            className="flex items-center justify-between rounded-lg border bg-muted/30 p-4 text-sm text-muted-foreground"
          >
            <h2>{label}</h2>
            <LockKeyhole aria-label="Requires model setup" className="size-4" />
          </section>
        ))}
      </div>
    </>
  );
}
