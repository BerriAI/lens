"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../ui/button";
import type { TimeWindow } from "../../shared/timeRange/timeRange";
import { apiClient } from "../../../lib/http/requests";
import type { components, paths } from "../../../lib/http/schema";
import { useLensAccessToken } from "../data/LensServices";
import { useLensRoute } from "../route";
import { SPEND_GROUPS, type SpendTraceFilter } from "../traces/routing";
import { formatCount, formatShare, formatUsd } from "./profilesData";

const GROUP_LABELS = { work: "Work type", tool: "Tool", model: "Model", team: "Team" };
type Figures = components["schemas"]["ProfileSpendFigures"];
type Spend = components["schemas"]["ProfileSpend"];

function counted(count: number, noun: string) {
  return `${formatCount(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function Coverage({ figures }: { figures: Figures }) {
  return (
    <span className="text-xs text-muted-foreground">
      {figures.requests
        ? `${formatShare(figures.priced / figures.requests)} priced · ${formatShare(figures.classified / figures.requests)} classified · ${counted(figures.requests, "request")}`
        : "No observed requests"}
    </span>
  );
}

export function ProfileSpend({ window }: { window: TimeWindow }) {
  const accessToken = useLensAccessToken();
  const { openSpendTraces } = useLensRoute();
  const [group, setGroup] = useState<SpendTraceFilter["group"]>("work");
  const [expanded, setExpanded] = useState(false);
  const query = {
    group,
    start_ms: Math.trunc(window.startMs / 60_000) * 60_000,
    end_ms: Math.trunc(window.endMs / 60_000) * 60_000,
  } satisfies paths["/lens/profiles/spend"]["get"]["parameters"]["query"];
  const spend = useQuery({
    queryKey: ["lens", "profiles-spend", accessToken, query],
    queryFn: ({ signal }) => apiClient.get<Spend>("/lens/profiles/spend", { accessToken, query, signal, timeoutMs: 30_000 }),
    enabled: expanded,
    staleTime: 60_000,
  });
  const rows = Object.entries(spend.data?.rows ?? {}).sort(
    ([a, left], [b, right]) => (right.current.spend ?? -1) - (left.current.spend ?? -1) || a.localeCompare(b),
  );
  return (
    <section aria-label="Cross-agent spend" className="lens-panel flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="lens-section-label">Cross-agent spend</h3>
          <p className="text-xs text-muted-foreground">Compare known spend with the preceding period of equal length.</p>
        </div>
        <Button size="sm" variant="outline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Hide spend" : "Compare spend"}
        </Button>
      </div>
      {expanded && (
        <>
          <div className="flex flex-wrap gap-1" role="group" aria-label="Group spend by">
            {SPEND_GROUPS.map((key) => (
              <Button size="sm" key={key} variant={key === group ? "secondary" : "ghost"} aria-pressed={key === group} onClick={() => setGroup(key)}>
                {GROUP_LABELS[key]}
              </Button>
            ))}
          </div>
          {spend.isPending && <p role="status" className="text-sm text-muted-foreground">Loading spend…</p>}
          {spend.isError && <p role="alert" className="text-sm text-destructive">Could not load spend: {spend.error.message}</p>}
          {spend.data?.partial && <p role="status" className="text-xs text-muted-foreground">Some requests are not included. Narrow the time range for a more complete comparison.</p>}
          {spend.data && (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[32rem] text-sm">
                <thead className="text-left text-xs text-muted-foreground">
                  <tr><th scope="col">{GROUP_LABELS[group]}</th><th scope="col">Current period</th><th scope="col">Previous period</th><th scope="col">Change</th></tr>
                </thead>
                <tbody>
                  <tr className="border-y align-top">
                    <th scope="row" className="py-2 text-left font-medium">All observed</th>
                    {[spend.data.current, spend.data.previous].map((figures, i) => (
                      <td key={i} className="py-2"><div className="tabular-nums">{formatUsd(figures.spend) ?? "No price data"}</div><Coverage figures={figures} /></td>
                    ))}
                    <td className="py-2 tabular-nums">{delta(spend.data.current, spend.data.previous)}</td>
                  </tr>
                  {rows.map(([label, row]) => (
                    <tr key={label} className="border-b align-top">
                      <th scope="row" className="py-2 text-left font-medium">{label}</th>
                      {(["current", "previous"] as const).map((period) => (
                        <td key={period} className="py-2">
                          <div className="tabular-nums">{formatUsd(row[period].spend) ?? "No price data"}</div>
                          <Coverage figures={row[period]} />
                          {row[period].trace_count > 0 && (
                            <Button variant="link" size="sm" className="block h-auto px-0" aria-label={`${counted(row[period].trace_count, "trace")} for ${label}, ${period} period`} onClick={() => openSpendTraces({ ...query, label, previous: period === "previous" })}>
                              {counted(row[period].trace_count, "trace")}
                            </Button>
                          )}
                        </td>
                      ))}
                      <td className="py-2 tabular-nums">{delta(row.current, row.previous)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function delta(current: Figures, previous: Figures) {
  if (current.spend === null || previous.spend === null) return "Not comparable";
  const change = current.spend - previous.spend;
  return (change > 0 ? "+" : change < 0 ? "−" : "") + formatUsd(Math.abs(change));
}
