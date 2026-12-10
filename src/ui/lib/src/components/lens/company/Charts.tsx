"use client";
import { useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useResizeObserver } from "usehooks-ts";
import { parseAsStringLiteral, useQueryState } from "nuqs";
import { ArrowRight } from "lucide-react";
import { Tabs, TabsList, TabsTrigger } from "../../ui/tabs";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Skeleton } from "../../ui/skeleton";
import { averageDifficulty, difficultyText } from "./autorouter";
import { hasModelBreakdown, isWorkCategory, teamDisplayName, userContext, userDisplayName } from "./types";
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
const palette = [
  "var(--lens-brand)",
  "var(--lens-cyan)",
  "var(--lens-violet)",
  "var(--lens-rose)",
  "var(--lens-amber)",
  "#7389c7",
];
const percent = (n: number, d: number) => (d ? ((100 * n) / d).toFixed(1) + "%" : "—");
const barWidth = (n: number, d: number) => d > 0 ? percent(n, d) : "0%";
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

function OverviewCharts({ breakdown, measure, children }: { breakdown: ReactNode; measure: ReactNode; children: ReactNode }) {
  return (
    <div className="eff-grid">
      {breakdown}
      <Panel title="Usage over time" action={measure}>{children}</Panel>
    </div>
  );
}

function OverviewLoading({ breakdown, headline, detail, action, progress, pause }: {
  breakdown: ReactNode;
  headline?: string;
  detail: ReactNode;
  action: ReactNode;
  progress?: string;
  pause?: Configuration["analysis_pause"];
}) {
  return (
    <>
      <section className="lens-panel space-y-2 p-5 max-sm:min-h-44">
        {headline ? <h2 className="text-xl font-semibold tracking-tight">{headline}</h2> : <Skeleton className="h-7 w-2/3 max-w-lg" />}
        {detail ?? <Skeleton className="h-5 w-1/2 max-w-sm" />}
        {action ?? <div className="flex h-8 items-center"><Skeleton className="h-3 w-28" /></div>}
      </section>
      <OverviewCharts
        breakdown={breakdown ?? (
          <section aria-hidden="true" className="lens-panel space-y-4 p-4 max-sm:min-h-64">
            <Skeleton className="h-5 w-32" />
            {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-3 w-full" />)}
          </section>
        )}
        measure={<Skeleton className="h-8 w-36" />}
      >
        <Skeleton className="h-[154px] w-full" />
        <Skeleton className="mt-2 h-3 w-20" />
      </OverviewCharts>
      <div aria-hidden="true" className="lens-panel eff-kpis">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="space-y-2">
            <Skeleton className="h-3 w-20 max-w-full" />
            <Skeleton className="h-7 w-24 max-w-full" />
            <Skeleton className="h-3 w-28 max-w-full" />
          </div>
        ))}
      </div>
      <p role="status" className={progress ? "text-sm text-muted-foreground" : "sr-only"}>{progress ?? "Loading overview…"}</p>
      <DecisionModelPause pause={pause} />
    </>
  );
}

export function DecisionModelPause({ pause }: { pause: Configuration["analysis_pause"] }) {
  if (!pause) return null;
  return (
    <p role="status">
      {pause.reason === "rate_limited" ? "Decision model rate limit reached." : "Decision model temporarily unavailable."} Lens will retry automatically.
    </p>
  );
}

export function FirstBreakdown({ data, workPage, loadingOverview, viewWork, openMatches, openTrace }: {
  data?: Breakdown;
  workPage: boolean;
  loadingOverview?: { progress?: string; pause?: Configuration["analysis_pause"] };
  viewWork: () => void;
  openMatches: (kind: "work" | "model", name: string) => void;
  openTrace: (id: string, ref: string) => void;
}) {
  const previewRows = data?.rows ?? [];
  const work = previewRows.filter((row) => row.kind === "work");
  const rows = work.length ? (workPage ? work : work.slice(0, 6)) : previewRows.filter((row) => row.kind === "model");
  const latest = work[0]?.latest;
  const latestLink = latest && <LinkAction go={() => openTrace(...latest)}>Open latest {work[0].name} trace</LinkAction>;
  const billing = data?.billing && data.billing.responses > 0 ? <BillingPreview billing={data.billing} /> : null;
  const classified = work.reduce((sum, row) => sum + row.traces, 0);
  const count = counted(classified, "classified trace");
  const breakdown = !rows.length ? null : !workPage && work.length ? (
    <Panel title="Work breakdown" action={<LinkAction go={viewWork}>View all {counted(work.length, "work type")}</LinkAction>}>
      {!loadingOverview && <p className="mb-3 text-sm">{count}</p>}
      <ul className="eff-bars">
        {rows.map((row, i) => (
          <li key={row.name}>
            <button className="eff-bar-row" onClick={() => openMatches(row.kind, row.name)}
              aria-label={row.name} aria-description={counted(row.traces, "classified trace")}>
              <span>{row.name}</span>
              <span aria-hidden className="eff-bar"><i style={{ width: barWidth(row.traces, classified), background: palette[i] }} /></span>
              <b>{row.traces.toLocaleString()}</b>
            </button>
          </li>
        ))}
      </ul>
      {!loadingOverview && <>{latestLink}{billing}</>}
    </Panel>
  ) : (
    <Panel title={work.length ? "Work breakdown" : data?.sample_size ? "Sample of gateway usage" : "Usage by model"} action={latestLink}>
      {!loadingOverview && billing}
      {data?.sample_size && <p className="mb-2 text-xs text-muted-foreground">Based on {counted(data.sample_size, "gateway response")} in this date range.</p>}
      <table className="org-table">
        <thead><tr><th>{work.length ? "Work type" : "Model"}</th><th>{work.length ? "Classified traces" : "Gateway responses"}</th>{!work.length && <th>Recorded spend</th>}</tr></thead>
        <tbody>{rows.map((row) => (
          <tr key={row.name}>
            <td><button className="font-medium hover:underline" onClick={() => openMatches(row.kind, row.name)}>{row.name}</button></td>
            <td>{(row.kind === "work" ? row.traces : row.responses).toLocaleString()}</td>
            {row.kind === "model" && <td>{row.priced ? dollars(row.spend) : "—"}</td>}
          </tr>
        ))}</tbody>
      </table>
    </Panel>
  );
  return loadingOverview ? (
    <OverviewLoading {...loadingOverview} breakdown={breakdown} headline={work.length ? count : undefined} detail={billing} action={latestLink} />
  ) : breakdown;
}

function BillingPreview({ billing }: { billing: NonNullable<Breakdown["billing"]> }) {
  return (
    <p className="text-sm text-muted-foreground">
      {counted(billing.responses, "gateway response")} · {compact(billing.tokens)} tokens
      {billing.priced > 0 && ` · ${dollars(billing.spend)} recorded spend`}
    </p>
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
  const plot = useRef<HTMLDivElement>(null);
  const { width: plotWidth = 550 } = useResizeObserver({ ref: plot as RefObject<HTMLDivElement> });
  const width = Math.ceil(days / 60);
  const points: Array<[number, number]> = Array.from({ length: Math.ceil(days / width) }, (_, i) => [
    startMs + i * width * 86400000,
    0,
  ]);
  for (const [day, m] of Object.entries(data.groups.days ?? {})) {
    const point = points[Math.floor((Date.parse(day) - startMs) / (width * 86400000))];
    if (point) point[1] += value(m, metric);
  }
  const max = Math.max(1, ...points.map((p) => p[1]));
  const bw = Math.max(1, plotWidth - 55) / points.length;
  return (
    <div ref={plot}>
      <svg className="eff-daily" viewBox={`0 0 ${Math.max(1, plotWidth)} 160`} role="img" aria-label={metric + " by day, UTC"}>
        {[0, 0.5, 1].map((p) => (
          <g key={p}>
            <line
              x1="46"
              x2={plotWidth - 9}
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
    </div>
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
  background?: boolean;
  analysisSince?: number | null;
  includeHistory?: { run: () => void; busy: boolean; failed: boolean };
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
  onEdit?: () => void;
  onExport?: () => void;
}
export function UsageCharts({
  data,
  workOnly,
  recentSample,
  analysisPause,
  workModelsStatus,
  retryWorkModels,
  canSample,
  background = true,
  analysisSince,
  includeHistory,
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
  onEdit,
  onExport,
}: ChartProps) {
  const [selectedMetric, setMetric] = useState<Metric | null>(null),
    [org, setOrg] = useState<"teams" | "users">(() => Object.keys(data.groups.teams ?? {}).some((t) => t !== "Unattributed") ? "teams" : "users"),
    [selectedDim, setWorkDim] = useQueryState("group_by", parseAsStringLiteral(["work", "models"] as const)),
    [paging, setPaging] = useState<{ key: string; offset: number; search: string } | null>(null);
  const teamSizes = useMemo(() => {
    const counts = new Map<string, number>();
    for (const teams of Object.values(data.user_teams ?? {})) {
      for (const team of teams) counts.set(team, (counts.get(team) ?? 0) + 1);
    }
    return counts;
  }, [data.user_teams]);
  const m = data.totals;
  const work = data.groups.work ?? {};
  const categories = Object.entries(work).filter(([name]) => isWorkCategory(name));
  const categorizedSpend = categories.reduce((sum, [, row]) => sum + row.spend, 0);
  const defaultSpend = categories.length ? categorizedSpend : m.spend;
  const metric = selectedMetric ?? (defaultSpend > 0 ? "spend" : "sessions");
  const measure = (
    <Switch
      current={metric}
      change={setMetric}
      label="Chart measure"
      options={{ spend: "Spend", tokens: "Tokens", sessions: "Sessions" }}
    />
  );
  const showModels = hasModelBreakdown(data);
  const workDim = selectedDim ?? (showModels ? "models" : "work");
  const breakdownRows = (showModels ? Object.entries(data.groups.models ?? {}) : categories)
    .toSorted((a, b) => value(b[1], metric) - value(a[1], metric));
  const openBreakdown = () => {
    void setWorkDim(showModels ? "models" : "work");
    navigate("work");
  };
  const categorizedSessions = categories.reduce((sum, [, row]) => sum + row.sessions, 0);
  const leadingCategory = categories.filter(([name]) => name !== "Other")
    .sort((a, b) => b[1].spend - a[1].spend || b[1].sessions - a[1].sessions)[0];
  const pending = work["Awaiting analysis"]?.sessions ?? 0;
  const withoutTrace = work["Gateway only"]?.sessions ?? 0;
  const noContent = work["Not classified"]?.sessions ?? 0;
  const coverage = (
    <div className="space-y-2 text-sm text-muted-foreground">
      <DecisionModelPause pause={analysisPause} />
      {recentSample && recentSample.size > recentSample.processed && (
        <p role="status">{recentSample.processed} of {recentSample.size} recent workspace sessions analyzed. Results update here.</p>
      )}
      {recentSample?.size === 0 && <p>No recent sessions to analyze. Send a trace, then try again.</p>}
      {pending > 0 && <>
        <p role="status" className="font-medium text-foreground">{categorizedSessions.toLocaleString()} of {(categorizedSessions + noContent + pending).toLocaleString()} recorded traces categorized in this period</p>
        <p>{!background ? "Background analysis is paused." : analysisPause ? null :
          analysisSince && startMs < analysisSince ? `Automatic analysis covers sessions active since ${new Date(analysisSince).toLocaleString()}.` :
          modeled ? "Your decision model classifies new sessions automatically." : null}</p>
        {includeHistory && <div>
          <Button size="sm" variant="outline" onClick={includeHistory.run} disabled={includeHistory.busy}>Include earlier sessions</Button>
          <p>Applies to all workspace history. Model calls are billed through your gateway.</p>
          {includeHistory.failed && <p role="alert">Could not include earlier sessions. Try again.</p>}
        </div>}
      </>}
      {noContent > 0 && <p>{counted(noContent, "session")} had no captured conversation to classify.</p>}
      {withoutTrace > 0 && <p>{counted(withoutTrace, "billing session")} {withoutTrace === 1 ? "has" : "have"} no matching trace. Gateway usage is included in the totals.</p>}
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
            const amount = value(row, metric);
            const display = metric === "spend" && !row.priced ? "Unpriced" : fmt(amount, metric);
            const spoken = metric === "spend" ? display : counted(amount, metric === "tokens" ? "token" : "session");
            return <Row key={name} className="eff-bar-row" onClick={Row === "button" ? drill : undefined}
              aria-label={Row === "button" ? `${name}, ${spoken}` : undefined}>
              <span>{name}</span>
              <span className="eff-bar"><i style={{ width: barWidth(amount, value(breakdownRows[0][1], metric)), background: palette[i] }} /></span>
              <b>{display}</b>
            </Row>;
          })}
        </div>
      )}
      {(pending > 0 || noContent > 0 || withoutTrace > 0 || analysisPause) && (
        <LinkAction go={() => { void setWorkDim("work"); navigate("work"); }}>
          {analysisPause || !background ? "Work analysis paused" : pending ? `${counted(pending, "trace")} awaiting analysis` : "View analysis details"}
        </LinkAction>
      )}
    </Panel>
  );
  const table = (dim: Dimension, full: boolean) => {
    const showTopModel = full && dim === "work";
    const showDifficulty = dim !== "models" && !!m.rated;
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
    const key = JSON.stringify([dim, scope, startMs, days, metric]);
    const current = paging?.key === key ? paging : undefined;
    const expanded = full || current !== undefined;
    const search = current?.search ?? "";
    const term = search.trim().toLowerCase();
    const displayName = (id: string) =>
      id === "Unattributed"
        ? id
        : dim === "users"
          ? userDisplayName(data, id)
          : dim === "teams"
            ? teamDisplayName(data, id)
            : id;
    const contextText = (id: string) =>
      id === "Unattributed"
        ? ""
        : dim === "users"
          ? userContext(data, id)
          : dim === "teams"
            ? (data.team_orgs?.[id] ?? "")
            : "";
    const filtered = term
      ? rows.filter(([id]) =>
          [id, displayName(id), contextText(id)].some((field) => field.toLowerCase().includes(term)),
        )
      : rows;
    const size = expanded ? 50 : 5;
    const last = Math.max(0, Math.floor((filtered.length - 1) / size) * size);
    const offset = Math.min(current?.offset ?? 0, last);
    const select = (name: string) =>
      dim === "teams" || dim === "users"
        ? onTeam((dim === "teams" ? "team:" : "user:") + name)
        : dim === "work"
          ? onWork(name)
          : onModel(name);
    return (
      <div className="org-table-scroll">
        {expanded && rows.length > size && (
          <Input className="my-2 max-w-xs" aria-label={`Find a ${label.toLowerCase()}`} placeholder={`Find a ${label.toLowerCase()}`}
            value={search} onChange={(event) => setPaging({ key, offset: 0, search: event.target.value })} />
        )}
        <table className="org-table">
          <thead>
            <tr>
              {[
                label,
                ...(showTopModel ? ["Most used model"] : []),
                ...(showDifficulty ? ["Avg difficulty"] : []),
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
            {filtered.slice(offset, offset + size).map(([name, r], i) => {
              const title = displayName(name);
              const detail =
                dim === "users" && name !== "Unattributed"
                  ? userContext(data, name)
                  : dim === "teams" && name !== "Unattributed"
                    ? [data.team_orgs?.[name], counted(teamSizes.get(name) ?? 0, "user")].filter(Boolean).join(" · ")
                    : "";
              return (
              <tr key={name}>
                <td>
                  {name === "Unattributed" || (dim === "work" && name === "Gateway only") || (dim === "models" && r.traces === 0) ? (
                    dim === "work" && name === "Gateway only" ? "Trace not available" : title
                  ) : (
                    <button className="text-left font-medium hover:underline" onClick={() => select(name)}>
                      {title}
                    </button>
                  )}
                  {detail && <small>{detail}</small>}
                </td>
                {showTopModel && <td>{data.work_top_models?.[name] ?? "—"}</td>}
                {showDifficulty && <td>{difficultyText(averageDifficulty(r))}</td>}
                <td>
                  <div className="org-share">
                    <span className="eff-bar">
                      <i
                        style={{
                          width: barWidth(value(r, metric), value(m, metric)),
                          background: full ? palette[i % palette.length] : palette[0],
                        }}
                      />
                    </span>
                    {metric === "spend" && !r.priced ? "—" : percent(value(r, metric), value(m, metric))}
                  </div>
                </td>
                <td>{r.sessions.toLocaleString()}</td>
                <td>{compact(r.input + r.output)}</td>
                <td>{r.priced ? dollars(r.spend) : "—"}</td>
                {full && <td>{percent(r.cached, r.input)}</td>}
              </tr>
              );
            })}
          </tbody>
        </table>
        {rows.length === 0 && <p className="eff-muted p-4">No usage in this period.</p>}
        {!!rows.length && !filtered.length && <p role="status" className="eff-muted p-4">No matches.</p>}
        {expanded && filtered.length > size && (
          <div className="flex flex-wrap items-center gap-2 p-2">
            <span className="eff-muted" role="status">{(offset + 1).toLocaleString()}–{Math.min(filtered.length, offset + size).toLocaleString()} of {filtered.length.toLocaleString()}</span>
            <Button size="sm" variant="outline" disabled={!offset} onClick={() => setPaging({ key, offset: offset - size, search })}>Previous</Button>
            <Button size="sm" variant="outline" disabled={offset >= last} onClick={() => setPaging({ key, offset: offset + size, search })}>Next</Button>
          </div>
        )}
        {!full && rows.length > 5 && (
          <Button size="sm" variant="link" onClick={() => setPaging(expanded ? null : { key, offset: 0, search: "" })}>
            {expanded ? "Show fewer" : "View all " + rows.length.toLocaleString() + " " + dim}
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
            {onExport && workDim === "work" && !!m.rated && (
              <Button size="sm" onClick={onExport}>
                Export as Autorouter
              </Button>
            )}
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
    ...(m.rated ? [["Average difficulty", difficultyText(averageDifficulty(m)), counted(m.rated, "rated session") + " · 1 to 5"]] : []),
  ];
  const by = scope.startsWith("team:") ? "users" : org;
  const top = data.top_sessions?.[0];
  const model = Object.entries(data.groups.models ?? {}).filter(([name]) => name !== "Unattributed")
    .sort((a, b) => m.spend ? b[1].spend - a[1].spend : b[1].calls - a[1].calls)[0];
  const insight = leadingCategory
    ? {
        title: leadingCategory[1].spend > 0
          ? `${leadingCategory[0]} accounts for ${percent(leadingCategory[1].spend, categorizedSpend)} of categorized spend`
          : `${leadingCategory[0]} in ${counted(leadingCategory[1].sessions, "session")}`,
        detail: `Lens has categorized ${categorizedSessions.toLocaleString()} of ${counted(categorizedSessions + pending + noContent, "recorded session")} in this period.`,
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
      <OverviewCharts breakdown={breakdown} measure={measure}>
        <Trend {...{ data, metric, days, startMs }} />
      </OverviewCharts>
      <div className={`lens-panel eff-kpis${stats.length > 4 ? " eff-kpis-5" : ""}`}>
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
                change={setOrg}
                label="Compare usage"
                options={{ teams: "Teams", users: "Users" }}
              />
            )}
          </div>
          {table(by, false)}
        </section>
      )}
      <div className="eff-section">
        <h3>{top && top.metrics.spend > 0 ? "Highest-spend sessions" : "Recorded sessions"}</h3>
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
