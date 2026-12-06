"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../ui/button";
import { fetchClient } from "../../../lib/http/api";
import { ApiError } from "../../../lib/http/client";
import type { Source, UsageRow, UsageSnapshot } from "./types";

const PATH = "/lens/admin/external-usage";
const QUERY_KEY = ["lens", "external-usage"];
const SOURCES = [
  { id: "grok_bot_native", name: "Grok Bot", kind: "Native subscription", provenance: "simulated" },
  { id: "xai_api", name: "xAI / Grok API", kind: "API", provenance: "real" },
  { id: "openai_dots_native", name: "OpenAI Dots", kind: "Native subscription", provenance: "simulated" },
  { id: "openai_api", name: "OpenAI API", kind: "API", provenance: "real" },
] as const;

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });

function total(values: (number | null)[]) {
  return values.reduce<number | null>((sum, value) => value === null ? sum : (sum ?? 0) + value, null);
}

function reason(source: Source, snapshot: UsageSnapshot) {
  switch (source) {
    case "grok_bot_native":
      return snapshot.grok_live
        ? "Enterprise OTLP. No qualifying cost datapoint means spend is unknown."
        : "Simulated Enterprise OTLP export. No qualifying cost datapoint means spend is unknown.";
    case "xai_api":
      return snapshot.xai_status ?? "No Management API key. A model probe cannot measure spend.";
    case "openai_dots_native":
      return "Analytics fixture. Daily active counts are added as user-days, not unique users. No measured spend.";
    case "openai_api":
      return snapshot.openai_status ?? "No organization cost buckets have been synced.";
  }
}

function Heatmap({ rows }: { rows: UsageRow[] }) {
  const activity = rows.filter((row) => row.team && row.task_category);
  const teams = [...new Set(activity.map((row) => row.team))].sort();
  const days = [...new Set(activity.map((row) => row.bucket))].sort();
  return (
    <section className="space-y-2 rounded-lg border p-4">
      <h2 className="font-semibold">Grok Bot activity</h2>
      <p className="text-sm text-muted-foreground">tool activity, not task purpose</p>
      {teams.length === 0 ? <p className="text-sm">No Grok Bot tool activity in this period.</p> : (
        <div className="overflow-x-auto">
          <table className="w-full border-separate border-spacing-1 text-sm">
            <caption className="sr-only">Tool result events by team and UTC day</caption>
            <thead><tr><th scope="col" className="text-left">Team</th>{days.map((day) => <th key={day} scope="col" className="text-left">{day}</th>)}</tr></thead>
            <tbody>{teams.map((team) => (
              <tr key={team}>
                <th scope="row" className="text-left font-medium">{team}</th>
                {days.map((day) => {
                  const tools = activity.filter((row) => row.team === team && row.bucket === day);
                  const counts = tools.reduce((result, row) => {
                    const tool = row.task_category ?? "";
                    result.set(tool, (result.get(tool) ?? 0) + 1);
                    return result;
                  }, new Map<string, number>());
                  return (
                    <td key={day} className={`min-w-32 rounded px-2 py-1 ${tools.length > 1 ? "bg-info/25" : tools.length === 1 ? "bg-info/10" : "bg-muted"}`}>
                      {counts.size ? [...counts].map(([tool, count]) => <div key={tool}>{tool} × {count}</div>) : "—"}
                    </td>
                  );
                })}
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function UsageReport({ snapshot }: { snapshot: UsageSnapshot }) {
  return (
    <>
      <p className="text-sm text-muted-foreground">
        {snapshot.period_start && snapshot.period_end
          ? `UTC period: ${snapshot.period_start} to ${snapshot.period_end} (exclusive)`
          : "No sync yet"}
      </p>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {SOURCES.map(({ id, name, kind, provenance }) => {
          const rows = snapshot.rows.filter((row) => row.source === id);
          const spend = total(rows.map((row) => row.spend_usd));
          const units = total(rows.map((row) => row.subscription_usage_units));
          return (
            <section key={id} aria-label={name} className="space-y-2 rounded-lg border p-4">
              <div className="flex flex-wrap items-baseline justify-between gap-1">
                <h2 className="font-semibold">{name}</h2>
                <span className="rounded bg-muted px-2 py-0.5 text-xs capitalize">{id === "grok_bot_native" && snapshot.grok_live ? "real" : provenance}</span>
              </div>
              <p className="text-xs text-muted-foreground">{kind}</p>
              <p className="text-lg font-semibold">
                {spend !== null ? usd.format(spend) : units !== null ? "Subscription usage" : "Unknown"}
              </p>
              {id === "grok_bot_native" && <p className="text-xs font-medium">Estimated, partial, not invoice</p>}
              {units !== null && <p className="text-sm">{units} active user-days</p>}
              <p className="text-sm text-muted-foreground">{reason(id, snapshot)}</p>
              <p className="text-xs text-muted-foreground">
                {id === "grok_bot_native" ? "Team cost and tool activity, including the current UTC day" : "Task heatmap: Unavailable from vendor"}
              </p>
            </section>
          );
        })}
      </div>
      <Heatmap rows={snapshot.rows.filter((row) => row.source === "grok_bot_native")} />
      <section className="space-y-2 rounded-lg border p-4">
        <h2 className="font-semibold">Grok Bot request log</h2>
        <p className="text-sm text-muted-foreground">Metadata only. Requests removed by a billing correction are excluded. Cost estimates cannot be linked to individual Bots.</p>
        {snapshot.grok_requests.length === 0 ? <p className="text-sm">No uncorrected request records.</p> : (
          <ul className="divide-y text-sm">
            {snapshot.grok_requests.map(({ row, kind, bot_id, turn_id }) => (
              <li key={row.source_row_id} className="flex flex-wrap gap-x-3 gap-y-1 py-2">
                <span>{row.bucket}</span>
                <span>Team {row.team}</span>
                <span>{kind === "request_error" ? "Request error" : "Request"}</span>
                <span>Bot {bot_id ?? "Unknown"}</span>
                <span>Turn {turn_id ?? "Unknown"}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="space-y-2 rounded-lg border p-4">
        <h2 className="font-semibold">Webhook deliveries</h2>
        <p className="text-sm text-muted-foreground">One delivery per Grok Bot routine outcome event and OpenAI budget threshold. xAI has no measured spend. Dots has subscription activity only.</p>
        {snapshot.alerts.length === 0 ? <p className="text-sm">No notifications queued or delivered.</p> : (
          <ul className="divide-y text-sm">
            {snapshot.alerts.map((alert) => (
              <li key={alert.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                <strong>{SOURCES.find((source) => source.id === alert.source)?.name}</strong>
                <span className="rounded bg-muted px-2 py-0.5 text-xs capitalize">{alert.provenance}</span>
                <span className="capitalize">{alert.status}</span>
                {alert.routine_outcome !== null ? <span>Routine finished: {alert.routine_outcome}</span> :
                  alert.spend_usd !== null && alert.threshold_usd !== null &&
                    <span>{usd.format(alert.spend_usd)} against {usd.format(alert.threshold_usd)}</span>}
                <span className="text-muted-foreground">{alert.period_start} to {alert.period_end} (exclusive)</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

export function ExternalUsageView({ canSync }: { canSync: boolean }) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: async () => (await fetchClient.GET(PATH)).data,
    retry: false,
  });
  const sync = useMutation({
    mutationFn: async () => (await fetchClient.POST(PATH)).data,
    onSuccess: (snapshot) => client.setQueryData(QUERY_KEY, snapshot),
  });
  const disabled = query.error instanceof ApiError && query.error.status === 404;
  return (
    <div className="space-y-4 p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">Read-only source data and labeled fixtures. No prompts or responses are stored.</p>
        {canSync && query.data && <Button onClick={() => sync.mutate()} disabled={sync.isPending}>{sync.isPending ? "Syncing…" : "Sync usage"}</Button>}
      </div>
      {query.isPending && <p>Loading external usage…</p>}
      {query.isError && <p role="alert">{disabled ? "External usage prototype is not enabled on this worker." : "Could not load external usage."}</p>}
      {sync.isError && <p role="alert">Sync did not finish. Refresh before retrying.</p>}
      {query.data && <UsageReport snapshot={query.data} />}
    </div>
  );
}
