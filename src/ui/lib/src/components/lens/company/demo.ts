import type { Dashboard, Metrics, Config } from "./types";
import { emptyMetrics } from "./types";
import { makeTrace } from "../data/demo/fixtures";
import type { SpanDetail, Trace } from "../traces/types";

import snapshot from "./demoSessions.json";
import { z } from "zod";

// Captured from the prototype's fictional coworker generator. Times are relative to the snapshot end.
const sampleRow = z.tuple([
  z.number(),
  z.string(),
  z.string(),
  z.string(),
  z.number(),
  z.number(),
  z.number(),
  z.number(),
  z.number(),
  z.boolean(),
  z.number(),
  z.number(),
  z.number(),
]);
const roster: Record<string, string[]> = {
  Engineering: ["Alex Morgan", "Ari Lane", "Nora Bell", "Evan Reed"],
  "Product & design": ["Mina Cho", "Theo Vale", "Iris Chen"],
  "Customer success": ["Lena Cole", "Owen Hart", "Sam Ellis"],
  Operations: ["Tess Ward", "Noah Park", "Ada Shah"],
};
export interface DemoIndex {
  matches: Record<string, string[]>;
  scores: Record<string, Record<string, number>>;
}
export interface DemoEntry {
  id: string;
  time: number;
  person: string;
  team: string;
  work: string;
  title: string;
  model: string;
  effort?: string;
  serviceTier?: string;
  routine: boolean;
  errors: number;
  tools: number;
  metrics: Metrics;
  index: number;
  estimates: Record<string, number>;
}
const difficultyByWork: Record<string, number> = {
  Debugging: 4.4, Implementation: 3.7, Research: 3.5, "Product strategy": 3.4, "Data analysis": 3.3, "Code review": 3.1,
  "Product design": 3, Planning: 2.9, "Testing & evaluation": 2.7, Operations: 2.4, "Technical documentation": 2.3,
  "Writing & editing": 2.1, "Customer support": 2, Spreadsheets: 1.9, "Data extraction": 1.6, Summarization: 1.4,
  Translation: 1.3, "Classification & tagging": 1.2,
};
// Stands in for the 1 to 5 difficulty the decision model would return with the work type.
const demoDifficulty = (work: string, team: string, routine: boolean, index: number) =>
  Math.min(5, Math.max(1, Math.round((difficultyByWork[work] ?? 2.5) + (team === "Engineering" ? 0.4 : 0) - (routine ? 1 : 0) + ((index % 5) - 2) * 0.25)));
export function companyDemo(now: number): DemoEntry[] {
  const rows = z.record(z.string(), z.array(sampleRow)).parse(snapshot);
  const entries: DemoEntry[] = [];
  for (const [team, names] of Object.entries(roster))
    for (const person of names) {
      for (const [
        age,
        work,
        title,
        model,
        calls,
        input,
        output,
        cached,
        spend,
        routine,
        modelDelta,
        batch,
        cache,
      ] of rows[person]) {
        const index = entries.length + 10000;
        const estimates: Record<string, number> = {};
        if (modelDelta > 0) estimates["model:gpt-6-luna"] = modelDelta;
        if (batch > 0) estimates.batch = batch;
        if (cache > 0) estimates.cache = cache;
        entries.push({
          id: (index + 1).toString(16).padStart(32, "0"),
          time: now + age * 1000,
          person,
          team,
          work,
          title,
          model,
          effort: model === "gpt-6.2-astra" ? (routine ? "high" : "xhigh") : undefined,
          serviceTier: model === "gpt-6-luna" ? undefined : calls > 12 ? "priority" : "default",
          routine,
          errors: 0,
          tools: Math.floor(calls / 2),
          index,
          estimates,
          metrics: {
            spend,
            calls,
            input,
            output,
            cached,
            priced: calls,
            sessions: 1,
            difficulty: demoDifficulty(work, team, routine, index),
            rated: 1,
          },
        });
      }
    }
  return entries.sort((a, b) => b.time - a.time);
}
export function demoAgent(e: DemoEntry) {
  return e.team === "Engineering" ? "Codex" : "Workspace assistant";
}
function scene(e: DemoEntry) {
  return {
    agent: demoAgent(e),
    question: e.title,
    tool: e.team === "Engineering" ? "read_file" : "search_records",
    result: "Found the requested records.",
    answer: "Reviewed the results and prepared the requested update.",
  };
}
export function demoSummary(e: DemoEntry): Trace["summary"] {
  const m = e.metrics;
  return {
    trace_id: e.id,
    trace_ref: e.id,
    start_time: new Date(e.time).toISOString(),
    last_activity_time: new Date(e.time + m.calls * 6000).toISOString(),
    output_preview: scene(e).answer,
    name: e.title,
    service: "Demo workspace",
    agent_names: [scene(e).agent],
    frameworks: [],
    owner: {
      user_id: e.person,
      team_id: e.team,
      user_email: "",
      key_alias: "",
      api_key_hash: "",
    },
    models: [e.model],
    input_preview: e.title,
    spend: m.spend,
    input_tokens: m.input,
    output_tokens: m.output,
    llm_calls: m.calls,
    priced_calls: m.priced,
    tool_calls: e.tools,
    agent_count: 1,
    agent_invocations: 1,
    status: "ok",
    error_count: 0,
    span_count: 1 + m.calls + e.tools,
    duration_ms: m.calls * 6000,
  };
}
export function demoRun(e: DemoEntry): { trace: Trace; details: SpanDetail[] } {
  const run = makeTrace(scene(e), 0, e.time);
  const summary = demoSummary(e);
  const [root, tool, model] = run.trace.spans;
  const [rootDetail, toolDetail, modelDetail] = run.details;
  const firstChildId = Number.parseInt(root.span_id, 16) + 1;
  const spans = [{ ...root, duration_ms: summary.duration_ms }];
  const details: SpanDetail[] = [{ ...rootDetail, attributes: { ...rootDetail.attributes, "session.id": e.id } }];
  const portion = (n: number, index: number) =>
    Math.floor(((index + 1) * n) / e.metrics.calls) - Math.floor((index * n) / e.metrics.calls);
  for (let i = 0; i < e.metrics.calls; i++) {
    const span_id = (firstChildId + i * 2).toString(16).padStart(16, "0");
    spans.push({
      ...model,
      span_id,
      model: e.model,
      spend: e.metrics.spend / e.metrics.calls,
      start_offset_ms: i * 6000,
      input_tokens: portion(e.metrics.input, i),
      output_tokens: portion(e.metrics.output, i),
    });
    details.push({
      ...modelDetail,
      span_id,
      attributes: {
        ...modelDetail.attributes,
        "gen_ai.request.model": e.model,
      },
    });
    if (i < e.tools) {
      const toolId = (firstChildId + i * 2 + 1).toString(16).padStart(16, "0");
      spans.push({
        ...tool,
        span_id: toolId,
        start_offset_ms: i * 6000 + 1500,
      });
      details.push({ ...toolDetail, span_id: toolId });
    }
  }
  return {
    trace: {
      summary,
      agents: [
        {
          ...run.trace.agents[0],
          llm_calls: e.metrics.calls,
          tool_calls: e.tools,
          duration_ms: summary.duration_ms,
          spend: e.metrics.spend,
          priced_calls: e.metrics.calls,
        },
      ],
      spans,
    },
    details,
  };
}
export const includesOwner = (e: DemoEntry, scope: string) =>
  scope === "all" ||
  scope === "user:" + e.person ||
  scope === "team:" + e.team ||
  (scope === "self" && e.person === "Alex Morgan");
export function demoDashboard(
  entries: DemoEntry[],
  scope: string,
  startMs: number,
  endMs: number,
  config: Config,
  modeled: boolean,
  now: number,
): { dashboard: Dashboard; index: DemoIndex } {
  const index: DemoIndex = { matches: {}, scores: {} };
  const users: Record<string, Set<string>> = {};
  const workCalls = new Map<string, Map<string, { calls: number; label: string }>>();
  const note = (kind: string, key: string, id: string) => (index.matches[kind + ":" + key] ??= []).push(id);
  const result: Dashboard = {
    top_sessions: [],
    user_teams: {},
    totals: emptyMetrics(),
    groups: {},
    work_top_models: {},
    opportunities: {},
    signals: {},
    updated: modeled ? now - 1800000 : 0,
    savings: 0,
    metadata_savings: 0,
  };

  for (const e of entries.filter((e) => includesOwner(e, scope) && e.time >= startMs && e.time < endMs)) {
    const m = e.metrics;
    const add = (dest: Metrics) => {
      for (const key of Object.keys(m) as (keyof Metrics)[]) dest[key] = (dest[key] ?? 0) + (m[key] ?? 0);
    };
    add(result.totals);
    const work = modeled ? (config.categories.includes(e.work) ? e.work : "Other") : "Awaiting analysis";
    if (e.model && m.calls > 0) {
      const variants = workCalls.get(work) ?? new Map();
      const parts = [e.model, e.effort ?? "", e.serviceTier ?? ""];
      const key = JSON.stringify(parts);
      variants.set(key, { calls: (variants.get(key)?.calls ?? 0) + m.calls, label: parts.filter(Boolean).join(" · ") });
      workCalls.set(work, variants);
    }
    for (const [dim, key] of [
      ["days", new Date(e.time).toISOString().slice(0, 10)],
      ["users", e.person],
      ["teams", e.team],
      ["work", work],
      ["models", e.model],
    ] as const) {
      const by = (result.groups[dim] ??= {});
      add((by[key] ??= emptyMetrics()));
    }
    const teams = (result.user_teams[e.person] ??= []);
    if (!teams.includes(e.team)) teams.push(e.team);
    note("model", e.model, e.id);
    result.top_sessions.push({
      id: e.id,
      ref: e.id,
      title: e.title,
      model: e.model,
      work,
      metrics: m,
    });
    note("work", work, e.id);
    for (const s of config.signals) {
      const vals = {
        input_tokens: m.input,
        output_tokens: m.output,
        tool_errors: e.errors,
        tool_calls: e.tools,
      };
      if (s.kind === "metadata" && vals[s.field] >= s.minimum) {
        result.signals[s.id] = (result.signals[s.id] ?? 0) + 1;
        note("signal", s.id, e.id);
        (index.scores[e.id] ??= {})[s.id] = 1;
      }
    }
    const estimates = modeled
      ? e.estimates
      : Object.fromEntries(
          Object.entries(e.estimates).filter(([k]) => k === "cache" || k === "pages" || k === "failures"),
        );
    result.savings += Math.max(0, ...Object.values(estimates));
    result.metadata_savings += Math.max(0, estimates.cache ?? 0, estimates.pages ?? 0, estimates.failures ?? 0);
    for (const [id, usd] of Object.entries(estimates)) {
      const o = (result.opportunities[id] ??= {
        dollars: 0,
        traces: 0,
        users: 0,
        teams: {},
      });
      o.dollars += usd;
      o.traces += 1;
      note("opportunity", id, e.id);
      o.users = (users[id] ??= new Set()).add(e.person).size;
      o.teams[e.team] = (o.teams[e.team] ?? 0) + usd;
    }
  }
  result.work_top_models = Object.fromEntries(
    Array.from(workCalls, ([work, calls]) => {
      const [[, winner]] = [...calls].sort(([a, left], [b, right]) => right.calls - left.calls || (a < b ? 1 : -1));
      return [work, winner.label];
    }),
  );
  result.top_sessions.sort((a, b) => b.metrics.spend - a.metrics.spend);
  result.top_sessions = result.top_sessions.slice(0, 4);
  return { dashboard: result, index };
}
