"use client";
import { useState, type ReactNode } from "react";
import { parseAsStringLiteral, useQueryState } from "nuqs";
import { ArrowRight, ChevronRight, LockKeyhole } from "lucide-react";
import { Tabs, TabsList, TabsTrigger } from "../../ui/tabs";
import { Button } from "../../ui/button";
import type { Breakdown, Configuration, Dashboard, Dimension, Metrics, TopSession } from "./types";
export const usd = (n: number) =>
  n.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: n < 100 ? 2 : 0,
    minimumFractionDigits: 0,
  });
const compact = (n: number) =>
  Intl.NumberFormat("en", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(n);
type Metric = "spend" | "sessions" | "tokens";
const value = (m: Metrics, k: Metric) => (k === "tokens" ? m.input + m.output : m[k]);
const counted = (n: number, noun: string) => n.toLocaleString() + " " + noun + (n === 1 ? "" : "s");
const fmt = (n: number, k: Metric) => (k === "spend" ? usd(n) : compact(n));
export function Locked({ title, reason, open }: { title: string; reason: string; open: () => void }) {
  return (
    <section className="flex min-h-44 flex-col justify-between rounded-lg border bg-muted/25 p-5 text-muted-foreground">
      <h2 className="font-medium">{title}</h2>
      <div className="space-y-2">
        <LockKeyhole className="size-4" />
        <p className="text-sm">{reason}</p>
        <button className="text-xs underline underline-offset-4" onClick={open}>
          Model setup
        </button>
      </div>
    </section>
  );
}
const palette = [
  "var(--lens-brand)",
  "var(--lens-cyan)",
  "var(--lens-violet)",
  "var(--lens-rose)",
  "var(--lens-amber)",
  "#7389c7",
];
const percent = (n: number, d: number) => (d ? ((100 * n) / d).toFixed(1) + "%" : "—");
const dollars = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const date = (t: number) =>
  new Date(t).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
function Switch<T extends string>({
  label,
  options,
  current,
  change,
}: {
  label: string;
  options: Record<T, string>;
  current: T;
  change: (v: T) => void;
}) {
  return (
    <Tabs className="eff-switch" value={current} onValueChange={(v) => change(v as T)}>
      <TabsList aria-label={label}>
        {Object.entries<string>(options).map(([id, label]) => (
          <TabsTrigger key={id} value={id}>
            {label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}
function Panel({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="lens-panel">
      <div className="eff-panelhead">
        <h3>{title}</h3>
        {action}
      </div>
      <div className="eff-panelbody">{children}</div>
    </section>
  );
}
export function FirstBreakdown({ data, openWork }: { data: Breakdown; openWork: (name: string) => void }) {
  const work = data.rows.filter((row) => row.kind === "work");
  const rows = work.length ? work : data.rows.filter((row) => row.kind === "model");
  if (!rows.length) return null;
  return (
    <Panel title={work.length ? "Work breakdown" : "Usage by model"}>
      <table className="org-table">
        <thead><tr><th>{work.length ? "Work type" : "Model"}</th><th>{work.length ? "Classified traces" : "Gateway responses"}</th>{!work.length && <th>Recorded spend</th>}</tr></thead>
        <tbody>{rows.map((row) => (
          <tr key={row.name}>
            <td>{row.kind === "work" ? <button className="font-medium hover:underline" onClick={() => openWork(row.name)}>{row.name}</button> : row.name}</td>
            <td>{(row.kind === "work" ? row.traces : row.responses).toLocaleString()}</td>
            {row.kind === "model" && <td>{row.priced ? dollars(row.spend) : "—"}</td>}
          </tr>
        ))}</tbody>
      </table>
    </Panel>
  );
}

function LinkAction({ children, go }: { children: ReactNode; go: () => void }) {
  return (
    <Button size="sm" variant="link" onClick={go}>
      {children}
      <ArrowRight />
    </Button>
  );
}
function Trend({
  data,
  metric,
  days,
  startMs,
}: {
  data: Dashboard;
  metric: Metric;
  days: number;
  startMs: number;
}) {
  const width = Math.ceil(days / 60);
  const points: Array<[number, number]> = Array.from({ length: Math.ceil(days / width) }, (_, i) => [
    startMs + i * width * 86400000,
    0,
  ]);
  for (const [day, m] of Object.entries(data.groups.days ?? {})) {
    const point = points[Math.floor((Date.parse(day) - startMs) / (width * 86400000))];
    if (point) point[1] += value(m, metric);
  }
  const max = Math.max(1, ...points.map((p) => p[1])),
    bw = 495 / points.length;
  return (
    <>
      <svg className="eff-daily" viewBox="0 0 550 160" role="img" aria-label={metric + " by day, UTC"}>
        {[0, 0.5, 1].map((p) => (
          <g key={p}>
            <line
              x1="46"
              x2="541"
              y1={137 - p * 119}
              y2={137 - p * 119}
              stroke="var(--lens-border)"
              strokeDasharray="2 3"
            />
            <text x="41" y={140 - p * 119} textAnchor="end">
              {(metric === "spend" ? "$" : "") + compact(max * p)}
            </text>
          </g>
        ))}
        {points.map(([t, n], i) => (
          <rect
            key={t}
            x={46 + i * bw + 1}
            width={Math.max(1, bw - 2)}
            y={137 - (119 * n) / max}
            height={(119 * n) / max}
            rx="1.5"
            fill="var(--lens-brand)"
            opacity=".76"
          >
            <title>
              {date(t)} · {fmt(n, metric)}
            </title>
          </rect>
        ))}
        {[...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])].map((i) => (
          <text
            key={i}
            x={46 + i * bw + (i === points.length - 1 ? bw : 0)}
            y="156"
            textAnchor={i === 0 ? "start" : i === points.length - 1 ? "end" : "middle"}
          >
            {date(points[i][0])}
          </text>
        ))}
      </svg>
      <small className="eff-muted">
        {width === 1 ? "Daily" : width + "-day"} {metric} · UTC
      </small>
    </>
  );
}
const names: Record<string, [string, string]> = {
  batch: [
    "Batch offline requests",
    "Replay eligible offline requests at the provider’s published batch rate. Check that delayed results fit the workflow.",
  ],
  cache: [
    "Cache recurring instructions",
    "Keep identical system instructions at the start of nearby requests. The estimate reprices repeated, uncached prefix text at the published cache-read rate, using four characters per token.",
  ],
  pages: [
    "Fetch large tool results in smaller pages",
    "Try a 4,096-character first page for large tool results. The estimate prices omitted uncached input at four characters per token. Follow-up pages reduce that saving.",
  ],
  failures: [
    "Review billed failures",
    "Inspect paid requests that ended in an error. The estimate is the recorded cost of those requests.",
  ],
};
const opName = (id: string) => names[id]?.[0] ?? "Trial " + id.replace("model:", "") + " for routine work";
export function Opportunities({
  data,
  modeled,
  openSetup,
  openTraces,
  summary = false,
}: {
  data: Dashboard;
  modeled: boolean;
  openSetup: () => void;
  openTraces: (key: string) => void;
  summary?: boolean;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const ops = Object.entries(data.opportunities)
    .filter(([id]) => modeled || ["cache", "pages", "failures"].includes(id))
    .sort((a, b) => b[1].dollars - a[1].dollars);
  if (!modeled && !ops.length)
    return (
      <Locked
        title="Opportunities"
        reason="Model-based opportunities require an analysis model."
        open={openSetup}
      />
    );
  return (
    <section className="lens-panel">
      <div className="flex items-baseline justify-between gap-2 px-4 py-3">
        {!summary && <h2 className="text-sm font-semibold">Opportunities</h2>}
        <span className="text-sm tabular-nums text-muted-foreground">
          Potential savings <b className="text-foreground">{usd(modeled ? data.savings : data.metadata_savings)}</b>
        </span>
      </div>
      {!ops.length && (
        <p className="px-5 pb-5 text-sm text-muted-foreground">No priced opportunities in this period.</p>
      )}
      {(summary ? ops.slice(0, 3) : ops).map(([id, op]) => (
        <div key={id} className="border-t">
          <button
            className="flex w-full items-center gap-3 px-5 py-3 text-left hover:bg-muted/40"
            onClick={() => setExpanded(expanded === id ? null : id)}
          >
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium">{opName(id)}</span>
              <small className="text-muted-foreground">
                {names[id]?.[1]?.split(". ")[0] ?? "Compare recorded usage against a lighter model."}
              </small>
            </span>
            <span className="text-right">
              <strong className="block text-sm tabular-nums">{dollars(op.dollars)}</strong>
              <small className="text-muted-foreground">
                {counted(op.users, "user")} · {counted(op.traces, "session")}
              </small>
            </span>
            <ChevronRight className="size-4 text-muted-foreground" />
          </button>
          {expanded === id && (
            <div className="space-y-3 px-5 pb-4 text-sm">
              <p>
                {names[id]?.[1] ??
                  "Replay a sample on this model and compare quality before changing the route. The estimate reprices the recorded tokens."}
              </p>
              <div className="flex flex-wrap gap-4 text-xs text-muted-foreground">
                {Object.entries(op.teams)
                  .sort((a, b) => b[1] - a[1])
                  .map(([team, n]) => (
                    <span key={team}>
                      {team || "Unattributed"} · {usd(n)}
                    </span>
                  ))}
              </div>
              <Button size="sm" variant="outline" onClick={() => openTraces(id)}>
                View supporting traces
              </Button>
            </div>
          )}
        </div>
      ))}
      {!modeled && (
        <p className="border-t px-5 py-3 text-xs text-muted-foreground">
          Model-based opportunities require an analysis model.
        </p>
      )}
    </section>
  );
}
interface ChartProps {
  data: Dashboard;
  workOnly: boolean;
  recentSample?: Configuration["recent_sample"];
  analysisPause?: Configuration["analysis_pause"];
  workModelsStatus?: "loading" | "failed";
  retryWorkModels: () => void;
  canSample: boolean;
  modeled: boolean;
  days: number;
  startMs: number;
  canScope: boolean;
  scope: string;
  openSetup: () => void;
  onTeam: (s: string) => void;
  onWork: (s: string) => void;
  onModel: (s: string) => void;
  navigate: (s: "work" | "traces" | "opportunities") => void;
  onTrace: (s: TopSession) => void;
  openTraces: (key: string) => void;
  onEdit?: () => void;
}
export function UsageCharts({
  data,
  workOnly,
  recentSample,
  analysisPause,
  workModelsStatus,
  retryWorkModels,
  canSample,
  modeled,
  days,
  startMs,
  canScope,
  scope,
  openSetup,
  onTeam,
  onWork,
  onModel,
  onTrace,
  navigate,
  openTraces,
  onEdit,
}: ChartProps) {
  const [metric, setMetric] = useState<Metric>(data.totals.priced ? "spend" : "sessions"),
    [org, setOrg] = useState<"teams" | "users">(() => Object.keys(data.groups.teams ?? {}).some((t) => t !== "Unattributed") ? "teams" : "users"),
    [workDim, setWorkDim] = useQueryState("group_by", parseAsStringLiteral(["work", "models"] as const).withDefault("work")),
    [expanded, setExpanded] = useState(false);
  const m = data.totals;
  const measure = (
    <Switch
      current={metric}
      change={setMetric}
      label="Chart measure"
      options={{ spend: "Spend", tokens: "Tokens", sessions: "Sessions" }}
    />
  );
  const workRows = Object.entries(data.groups.work ?? {}).sort(
    (a, b) => value(b[1], metric) - value(a[1], metric),
  );
  const work = data.groups.work ?? {};
  const coverageLabels = ["Gateway only", "Awaiting analysis", "Not classified"];
  const categories = workRows.filter(([name]) => !coverageLabels.includes(name));
  const showModels = !categories.length && m.sessions > 0 && Object.keys(data.groups.models ?? {}).length > 0;
  const breakdownRows = showModels
    ? Object.entries(data.groups.models ?? {}).sort((a, b) => value(b[1], metric) - value(a[1], metric))
    : categories;
  const openBreakdown = () => {
    void setWorkDim(showModels ? "models" : "work");
    navigate("work");
  };
  const categorizedSpend = categories.reduce((sum, [, row]) => sum + row.spend, 0);
  const categorizedSessions = categories.reduce((sum, [, row]) => sum + row.sessions, 0);
  const leadingCategory = [...categories].sort((a, b) => categorizedSpend ? b[1].spend - a[1].spend : b[1].sessions - a[1].sessions)[0];
  const pending = work["Awaiting analysis"]?.sessions ?? 0;
  const withoutTrace = work["Gateway only"]?.sessions ?? 0;
  const noContent = work["Not classified"]?.sessions ?? 0;
  const coverage = (
    <div className="space-y-2 text-sm text-muted-foreground">
      {analysisPause && <p role="status">
        {analysisPause.reason === "rate_limited" ? "Decision model rate limit reached." : "Decision model temporarily unavailable."} Lens will retry automatically.
      </p>}
      {recentSample && recentSample.size > recentSample.processed && (
        <p role="status">{recentSample.processed} of {recentSample.size} recent workspace sessions analyzed. Results update here.</p>
      )}
      {recentSample?.size === 0 && <p>No eligible sessions were found in the last 30 days. Sessions become eligible after 30 minutes without activity.</p>}
      {pending > 0 && <p>{counted(pending, "recorded session")} without a work category.</p>}
      {noContent > 0 && <p>{counted(noContent, "session")} had no captured content to classify.</p>}
      {withoutTrace > 0 && <p>Trace not available for {counted(withoutTrace, "session")}. Usage is included in the totals.</p>}
      {!modeled && pending > 0 && <p>A gateway model can identify work from captured session content.</p>}
      {(!modeled || (canSample && !recentSample?.size)) && pending > 0 && (
        <Button size="sm" variant="outline" onClick={openSetup}>{modeled ? "Analyze recent sessions" : "Configure analysis model"}</Button>
      )}
      {!m.sessions && <p>No usage in this date range.</p>}
    </div>
  );
  const breakdown = (
    <Panel title={showModels ? "Usage by model" : "Work breakdown"} action={!workOnly && <LinkAction go={openBreakdown}>View all</LinkAction>}>
      {!!breakdownRows.length && (
        <div className="eff-bars mb-3">
          {breakdownRows.slice(0, 6).map(([name, row], i) => {
            const drill = showModels ? () => onModel(name) : () => onWork(name);
            const Row = showModels && (row.traces === 0 || name === "Unattributed") ? "div" : "button";
            return <Row key={name} className="eff-bar-row" onClick={Row === "button" ? drill : undefined}>
              <span>{name}</span>
              <span className="eff-bar"><i style={{ width: percent(value(row, metric), value(breakdownRows[0][1], metric)), background: palette[i] }} /></span>
              <b>{fmt(value(row, metric), metric)}</b>
            </Row>;
          })}
        </div>
      )}
      {coverage}
    </Panel>
  );
  const table = (dim: Dimension, full: boolean) => {
    const showTopModel = full && dim === "work";
    const rows = Object.entries(data.groups[dim] ?? {}).sort(
      (a, b) => value(b[1], metric) - value(a[1], metric),
    );
    const label = {
      teams: "Team",
      users: "User",
      work: "Work type",
      models: "Model",
      days: "Day",
    }[dim];
    const select = (name: string) =>
      dim === "teams" || dim === "users"
        ? onTeam((dim === "teams" ? "team:" : "user:") + name)
        : dim === "work"
          ? onWork(name)
          : onModel(name);
    return (
      <div className="org-table-scroll">
        <table className="org-table">
          <thead>
            <tr>
              {[
                label,
                ...(showTopModel ? ["Most used model"] : []),
                "Share of " + metric,
                "Sessions",
                "Tokens",
                "Spend",
                ...(full ? ["Cached input"] : []),
              ].map((t) => (
                <th key={t}>{t}{t === "Most used model" && workModelsStatus === "loading" && <small role="status">Loading…</small>}
                  {t === "Most used model" && workModelsStatus === "failed" && <Button size="sm" variant="link" onClick={retryWorkModels}>Retry</Button>}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(full || expanded ? rows : rows.slice(0, 5)).map(([name, r], i) => (
              <tr key={name}>
                <td>
                  {name === "Unattributed" || (dim === "work" && name === "Gateway only") || (dim === "models" && r.traces === 0) ? (
                    dim === "work" && name === "Gateway only" ? "Trace not available" : name
                  ) : (
                    <button className="text-left font-medium hover:underline" onClick={() => select(name)}>
                      {name}
                    </button>
                  )}
                  {dim === "users" && <small>{data.user_teams?.[name]?.join(", ")}</small>}
                  {dim === "teams" && name !== "Unattributed" && (
                    <small>
                      {counted(Object.values(data.user_teams ?? {}).filter((t) => t.includes(name)).length, "user")}
                    </small>
                  )}
                </td>
                {showTopModel && <td>{data.work_top_models?.[name] ?? "—"}</td>}
                <td>
                  <div className="org-share">
                    <span className="eff-bar">
                      <i
                        style={{
                          width: percent(value(r, metric), value(m, metric)),
                          background: full ? palette[i % palette.length] : palette[0],
                        }}
                      />
                    </span>
                    {percent(value(r, metric), value(m, metric))}
                  </div>
                </td>
                <td>{r.sessions.toLocaleString()}</td>
                <td>{compact(r.input + r.output)}</td>
                <td>{r.priced ? dollars(r.spend) : "—"}</td>
                {full && <td>{percent(r.cached, r.input)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <p className="eff-muted p-4">No usage in this period.</p>}
        {!full && rows.length > 5 && (
          <Button size="sm" variant="link" onClick={() => setExpanded(!expanded)}>
            {expanded ? "Show fewer" : "Show all " + rows.length + " " + dim}
          </Button>
        )}
      </div>
    );
  };
  if (workOnly)
    return (
      <>
        <div className="eff-tools">
          <Switch
            current={workDim}
            change={setWorkDim}
            label="Group usage"
            options={{ work: "Work type", models: "Model" }}
          />
          <div className="flex flex-wrap gap-2">
            {measure}
            {onEdit && (
              <Button size="sm" variant="outline" onClick={onEdit}>
                Edit categories
              </Button>
            )}
          </div>
        </div>
        {workDim === "work" && (pending > 0 || withoutTrace > 0 || noContent > 0 || !m.sessions || recentSample || analysisPause) && (
          <section className="lens-panel p-4">{coverage}</section>
        )}
        {(workDim === "models" || m.sessions > 0) && <section className="lens-panel">{table(workDim, true)}</section>}
      </>
    );
  const stats = [
    ["Recorded spend", m.priced ? dollars(m.spend) : "—", m.priced.toLocaleString() + " priced responses"],
    ["Sessions", m.sessions.toLocaleString(), counted(Object.keys(data.groups.users ?? {}).filter((name) => name !== "Unattributed").length, "identified user")],
    ["Total tokens", compact(m.input + m.output), m.calls.toLocaleString() + " model responses"],
    ["Cached input share", percent(m.cached, m.input), "Weighted by input tokens"],
  ];
  const by = scope.startsWith("team:") ? "users" : org;
  const top = data.top_sessions?.[0];
  const model = Object.entries(data.groups.models ?? {}).filter(([name]) => name !== "Unattributed")
    .sort((a, b) => m.spend ? b[1].spend - a[1].spend : b[1].calls - a[1].calls)[0];
  const insight = leadingCategory
    ? {
        title: categorizedSpend
          ? `${leadingCategory[0]} accounts for ${percent(leadingCategory[1].spend, categorizedSpend)} of categorized spend`
          : `${leadingCategory[0]} is the most common work in categorized sessions`,
        detail: `${counted(leadingCategory[1].sessions, "session")} in this category. Lens has categorized ${counted(categorizedSessions, "session")} in this period.`,
        action: "Explore these sessions",
        go: () => onWork(leadingCategory[0]),
      }
    : top && top.metrics.spend > 0
      ? {
          title: `${dollars(top.metrics.spend)} in one session`,
          detail: `${top.title || "Recorded session"} · ${counted(top.metrics.calls, "model response")}. This is the highest-spend session with a recorded trace in this period.`,
          action: "Inspect this session",
          go: () => onTrace(top),
        }
      : model && (m.spend || m.calls)
        ? {
            title: m.spend ? `${model[0]} accounts for ${percent(model[1].spend, m.spend)} of recorded spend` : `${model[0]} handled ${counted(model[1].calls, "model response")}`,
            detail: `${counted(model[1].calls, "model response")} on this model in the selected period.`,
            action: "Compare models",
            go: () => { void setWorkDim("models"); navigate("work"); },
          }
        : null;
  return (
    <>
      {insight && (
        <section className="lens-panel space-y-2 p-5">
          <h2 className="text-xl font-semibold tracking-tight">{insight.title}</h2>
          <p className="text-sm text-muted-foreground">{insight.detail}</p>
          <Button variant="link" size="sm" className="px-0" onClick={insight.go}>{insight.action}<ArrowRight /></Button>
        </section>
      )}
      <div className="eff-grid">
        {breakdown}
        <Panel title="Usage over time" action={measure}>
          <Trend {...{ data, metric, days, startMs }} />
        </Panel>
      </div>
      <div className="lens-panel eff-kpis">
        {stats.map(([label, num, detail]) => (
          <div key={label}>
            <span className="eff-muted">{label}</span>
            <strong>{num}</strong>
            <small>{detail}</small>
          </div>
        ))}
      </div>
      {canScope && (scope === "all" || scope.startsWith("team:")) && (
        <section className="lens-panel">
          <div className="eff-panelhead">
            <h3>Usage by {by === "teams" ? "team" : "user"}</h3>
            {scope === "all" && (
              <Switch
                current={org}
                change={(v) => {
                  setOrg(v);
                  setExpanded(false);
                }}
                label="Compare usage"
                options={{ teams: "Teams", users: "Users" }}
              />
            )}
          </div>
          {table(by, false)}
        </section>
      )}
      <div className="eff-section">
        <h3>Opportunities</h3>
        <LinkAction go={() => navigate("opportunities")}>View all</LinkAction>
      </div>
      <Opportunities {...{ data, modeled, openSetup, openTraces }} summary />
      <div className="eff-section">
        <h3>Highest-spend sessions</h3>
        <LinkAction go={() => navigate("traces")}>Open traces</LinkAction>
      </div>
      <div className="lens-panel org-table-scroll">
        <table className="org-table">
          <thead>
            <tr>
              {["Session", "Work type", "Responses", "Tokens", "Spend"].map((n) => (
                <th key={n}>{n}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.top_sessions?.map((s) => (
              <tr key={s.ref}>
                <td>
                  <button className="text-left font-medium hover:underline" onClick={() => onTrace(s)}>
                    {s.title || "Recorded session"}
                  </button>
                  <small>{s.model}</small>
                </td>
                <td>{s.work || "Awaiting analysis"}</td>
                <td>{s.metrics.calls}</td>
                <td>{compact(s.metrics.input + s.metrics.output)}</td>
                <td>{s.metrics.priced ? dollars(s.metrics.spend) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!data.top_sessions?.length && <p className="eff-muted p-4">No recorded traces in this period.</p>}
      </div>
    </>
  );
}
