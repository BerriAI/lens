import { traceAgentNames } from "../../traces/utils";
import type { ProfilesApi } from "../../profiles/api";
import type { MatrixCell, ProfileSummary, ProfilesFlow, ProfilesOverview, TaskDefinition, Taxonomy } from "../../profiles/schemas";
import { usageCategory } from "../../profiles/usageProfile";
import type { TimeWindow } from "../../../shared/timeRange/timeRange";
import type { LensDemoData } from "./fixtures";
import { boundPrompt, boundToolNames, type ClassifiedUsageSample } from "../../profiles/enrichedUsage";

const readOnly = () => Promise.reject(new Error("The demo is read-only"));

interface DemoRun {
  traceId: string;
  startMs: number;
  preview: string;
  profileId: string;
  name: string;
  calls: DemoCall[];
  spend: number | null;
}

interface DemoCall {
  model: string;
  spend: number | null;
}

const pricedSpend = (calls: readonly DemoCall[]): number | null => {
  const priced = calls.flatMap((call) => (call.spend === null ? [] : [call.spend]));
  return priced.length ? priced.reduce((sum, spend) => sum + spend, 0) : null;
};

const priced = (runs: readonly DemoRun[]) => runs.flatMap((run) => run.calls).filter((call) => call.spend !== null).length;
const requests = (runs: readonly DemoRun[]) => runs.reduce((sum, run) => sum + run.calls.length, 0);
const spendOf = (runs: readonly DemoRun[]) => pricedSpend(runs.flatMap((run) => run.calls));

const DEMO_CLASSIFIER = "gpt-6.1-sol";
const DEMO_FLOW_MODELS = ["claude-opus-5-5", "gpt-6.1-sol", "gemini-4-argon"];
const DEMO_HARNESSES = ["claude-code", "codex", "cursor"];
const DEMO_RATES = [12, 5, 2];
const DEMO_TOKENS_PER_REQUEST = 1_850_000;
/** Share of an agent's demo tokens per work type, then how each splits across DEMO_FLOW_MODELS and how much of it errored. */
const DEMO_FLOW_SHAPE = [
  { share: 0.66, models: [0.62, 0.3, 0.08], errored: 0.04 },
  { share: 0.17, models: [0.45, 0.4, 0.15], errored: 0.09 },
  { share: 0.13, models: [0.5, 0.42, 0.08], errored: 0.06 },
  { share: 0.06, models: [0.7, 0.3, 0], errored: 0.14 },
  { share: 0.09, models: [0, 0.35, 0.65], errored: 0.02 },
  { share: 0.1, models: [0.2, 0.55, 0.25], errored: 0.05 },
  { share: 0.07, models: [0.1, 0.3, 0.6], errored: 0.01 },
  { share: 0.04, models: [0, 0.2, 0.8], errored: 0.03 },
];
const DEMO_FLOW_EVIDENCE: Record<string, { prompt: string; tools: string[] }> = {
  "Coding and feature work": { prompt: "Add a retry counter to the job history view and cover it with a component test.", tools: ["read_file", "apply_patch", "run_tests"] },
  Troubleshooting: { prompt: "Find why the nightly import has started timing out without changing the deployment.", tools: ["query_logs", "inspect_metrics"] },
  "Bug fixes": { prompt: "Fix the pagination bug that repeats the last row on the next page.", tools: ["read_file", "apply_patch", "run_tests"] },
  "Incident remediation": { prompt: "Summarize the queue backlog and prepare a recovery checklist for the on-call team.", tools: ["inspect_metrics", "read_runbook"] },
  "Slack responses": { prompt: "Draft a Slack reply explaining when the dashboard numbers will refresh.", tools: ["search_messages"] },
  "Data analysis": { prompt: "Compare weekly conversion rates by cohort and flag unusually large changes.", tools: ["query_dataset", "plot_series"] },
  "Presentations and documentation": { prompt: "Write a short guide explaining how to interpret the usage report.", tools: ["read_docs", "draft_doc"] },
  "Admin work": { prompt: "Group the open access requests by owner and draft a follow-up checklist.", tools: ["list_requests", "draft_checklist"] },
};

const flowModel = (model: string): ProfilesFlow["models"][number] => ({
  column_key: `group:${model}`,
  model_config_id: null,
  model_name: model,
  model_group: model,
  provider: "",
  configured: false,
  capabilities: { function_calling: null, vision: null, reasoning: null, structured_output: null },
});

/** Sample token volumes for the demo, sized to the agent's requests: the same total before and after work types are enabled, only the grouping changes. */
function demoFlow(
  window: TimeWindow,
  agent: string,
  tasks: readonly TaskDefinition[] | undefined,
  requestTotal: number,
  spendTotal: number | null,
): ProfilesFlow {
  const total = DEMO_TOKENS_PER_REQUEST * requestTotal;
  const groups = tasks?.length
    ? tasks.map((task) => ({ profile_id: `task:${task.task_id}`, name: task.name, source: "enhanced" as const }))
    : [{ profile_id: "unclassified", name: "Unclassified", source: "unclassified" as const }];
  const candidates = groups.flatMap((group, index) => {
    const shape = DEMO_FLOW_SHAPE[index % DEMO_FLOW_SHAPE.length];
    return DEMO_FLOW_MODELS.flatMap((model, at) =>
      (["completed", "errored"] as const).flatMap((outcome) => {
        const fraction = outcome === "errored" ? shape.errored : 1 - shape.errored;
        const weight = shape.share * shape.models[at] * fraction;
        return weight ? [{ profile_id: group.profile_id, column_key: `group:${model}`, outcome, model: at, weight }] : [];
      }),
    );
  });
  const heaviest = new Set(candidates.toSorted((a, b) => b.weight - a.weight).slice(0, requestTotal));
  const sized = candidates.flatMap((candidate, index) => {
    if (!heaviest.has(candidate)) return [];
    const { model, ...path } = candidate;
    return [{
      ...path,
      rate: DEMO_RATES[model],
      harness: DEMO_HARNESSES[(model + Math.floor(index / 5)) % DEMO_HARNESSES.length],
    }];
  });
  const weightTotal = sized.reduce((sum, path) => sum + path.weight, 0);
  const spendWeightTotal = sized.reduce((sum, path) => sum + path.weight * path.rate, 0);
  const exact = sized.map((path) => (path.weight / weightTotal) * (requestTotal - sized.length));
  const counts = exact.map((value) => 1 + Math.floor(value));
  const spare = requestTotal - counts.reduce((sum, count) => sum + count, 0);
  const byRemainder = exact.map((value, index) => ({ index, rest: value - counts[index] })).sort((a, b) => b.rest - a.rest);
  for (const { index } of byRemainder.slice(0, spare)) counts[index] += 1;
  return {
    window: { agent, start_ms: window.startMs, end_ms: window.endMs },
    coverage: { runs_listed: 0, runs_resolved: 0, truncated: false },
    profiles: groups.map((group) => ({ ...group, required_capabilities: null })),
    models: DEMO_FLOW_MODELS.map(flowModel),
    paths: sized.map(({ weight, rate, ...path }, index) => {
      const tokens = Math.round((weight / weightTotal) * total);
      return {
        ...path,
        request_count: counts[index],
        input_tokens: Math.round(tokens * 0.86),
        output_tokens: tokens - Math.round(tokens * 0.86),
        spend_usd: spendTotal === null ? null : spendTotal * (weight * rate / spendWeightTotal),
      };
    }),
    pending_runs: 0,
  };
}

function demoFlowSamples(data: LensDemoData, flow: ProfilesFlow): ClassifiedUsageSample[] {
  const { agent, start_ms, end_ms } = flow.window;
  const traces = data.runs.filter(({ trace: { summary } }) => {
    const start = Date.parse(summary.start_time);
    return start >= start_ms && start < end_ms && traceAgentNames(summary).includes(agent);
  });
  if (!traces.length) return [];
  return flow.paths.map((path, index) => {
    const { trace: { summary, spans } } = traces[index % traces.length];
    const workType = flow.profiles.find(({ profile_id }) => profile_id === path.profile_id)!;
    const evidence = DEMO_FLOW_EVIDENCE[workType.name];
    const prompt = boundPrompt(evidence?.prompt ?? summary.input_preview);
    const toolNames = boundToolNames(evidence?.tools ?? spans.filter(({ type }) => type === "tool").map(({ name }) => name));
    const classified = workType.source === "enhanced";
    return {
      column: path.column_key,
      prompt,
      event: {
        schema_version: "1.0",
        event_id: `${agent}:${path.profile_id}:${path.column_key}:${path.outcome}:${path.harness}`,
        occurred_at: summary.start_time,
        session_id: summary.trace_id,
        user: { id: null, team: null },
        harness: path.harness ?? null,
        model: path.column_key.replace("group:", ""),
        work_type: { id: workType.profile_id, name: workType.name },
        outcome: path.outcome,
        request_count: path.request_count,
        tokens: { input: path.input_tokens, output: path.output_tokens, cache_read_input: null },
        cost_usd: path.spend_usd ?? null,
        classification: {
          version: "demo-fixture-v1",
          confidence: classified ? 0.87 + (index % 9) / 100 : null,
          rationale: classified ? `Sample assignment to ${workType.name} from the demo taxonomy.` : null,
          prompt_chars_used: prompt.length,
          tool_names: toolNames,
        },
      },
    };
  });
}

function demoTaxonomy(agent: string, tasks: TaskDefinition[], revision: number): Taxonomy {
  return {
    taxonomy_id: `demo-${agent}`,
    agent,
    version: 1,
    revision,
    status: "frozen",
    tasks,
    points: [],
    job: null,
    discovered_at: null,
    frozen_at: null,
    error: null,
    models: { distill: "", embedding: "", synthesis: "", decision: DEMO_CLASSIFIER },
    discovery: null,
    windows: [{ start_ms: 0, end_ms: null }],
  };
}

function demoRuns(
  data: LensDemoData,
  window: TimeWindow,
  agent: string,
  tasks: readonly TaskDefinition[] | undefined = undefined,
): DemoRun[] {
  return data.runs.flatMap((run, index) => {
    const trace = run.trace.summary;
    const task = tasks?.length ? tasks[index % tasks.length] : undefined;
    const startMs = Date.parse(trace.start_time);
    if (startMs < window.startMs || startMs >= window.endMs) return [];
    if (agent && !traceAgentNames(trace).includes(agent)) return [];
    const category = run.details.map((detail) => usageCategory(detail.attributes)).find(Boolean);
    const calls = run.trace.spans
      .filter((span) => span.type === "llm")
      .map((span) => ({ model: span.model ?? "", spend: span.spend }));
    return [
      {
        traceId: trace.trace_id,
        startMs,
        preview: trace.input_preview,
        profileId: category ? `recorded:${category}` : task ? `task:${task.task_id}` : "unclassified",
        name: category ?? task?.name ?? "Unclassified",
        calls,
        spend: pricedSpend(calls),
      },
    ];
  });
}

function summaries(runs: DemoRun[]): ProfileSummary[] {
  const groups = new Map<string, DemoRun[]>();
  for (const run of runs) groups.set(run.profileId, [...(groups.get(run.profileId) ?? []), run]);
  const ranked = [...groups.values()].sort((a, b) => b.length - a.length || a[0].profileId.localeCompare(b[0].profileId));
  return ranked.map(
    (group): ProfileSummary => ({
      profile_id: group[0].profileId,
      name: group[0].name,
      source: group[0].profileId === "unclassified" ? "unclassified" : group[0].profileId.startsWith("task:") ? "enhanced" : "recorded",
      run_count: group.length,
      share: group.length / runs.length,
      request_count: requests(group),
      cost_observations: priced(group),
      spend_usd: spendOf(group),
    }),
  );
}

function overview(runs: DemoRun[], window: TimeWindow, agent: string): ProfilesOverview {
  return {
    window: { agent, start_ms: window.startMs, end_ms: window.endMs },
    coverage: { runs_listed: runs.length, runs_resolved: runs.length, truncated: false },
    totals: {
      runs: runs.length,
      requests: requests(runs),
      matched_requests: priced(runs),
      cost_observations: priced(runs),
      spend_usd: spendOf(runs),
      other_agent_requests: 0,
      shared_requests: 0,
    },
    profiles: summaries(runs),
    points: [],
  };
}

function cells(runs: DemoRun[]): MatrixCell[] {
  const grouped = new Map<string, DemoCall[]>();
  for (const run of runs)
    for (const call of run.calls) {
      const key = `${run.profileId}\u0000${call.model ? `group:${call.model}` : "unmatched:"}`;
      grouped.set(key, [...(grouped.get(key) ?? []), call]);
    }
  return [...grouped].map(([key, calls]) => {
    const [profileId, columnKey] = key.split("\u0000");
    const observations = calls.filter((call) => call.spend !== null).length;
    const spend = pricedSpend(calls);
    return {
      profile_id: profileId,
      column_key: columnKey,
      request_count: calls.length,
      avg_cost_usd: spend === null ? null : spend / observations,
      cost_observations: observations,
      p95_latency_ms: null,
      latency_observations: 0,
      eval_success_rate: null,
      eval_sample_count: 0,
    };
  });
}

export function demoProfilesApi(data: LensDemoData, usage: ProfilesApi["usage"]): ProfilesApi {
  const enabled = new Map<string, { tasks: TaskDefinition[]; revision: number }>();
  const flow = (window: TimeWindow, agent: string) => {
    const runs = demoRuns(data, window, agent);
    return demoFlow(window, agent, enabled.get(agent)?.tasks, requests(runs), spendOf(runs));
  };
  const view = (agent: string) => {
    const state = enabled.get(agent);
    return {
      taxonomy: null,
      active: state ? demoTaxonomy(agent, state.tasks, state.revision) : null,
      discovery_available: false,
      can_write: true,
    };
  };
  return {
    scope: "demo",
    usage,
    overview: async (window, agent) => overview(demoRuns(data, window, agent, enabled.get(agent)?.tasks), window, agent),
    matrix: async (window, agent) => {
      const runs = demoRuns(data, window, agent, enabled.get(agent)?.tasks);
      const matrixCells = cells(runs);
      const columns = [...new Set(matrixCells.map((cell) => cell.column_key))].sort();
      return {
        window: { agent, start_ms: window.startMs, end_ms: window.endMs },
        coverage: { runs_listed: runs.length, runs_resolved: runs.length, truncated: false },
        profiles: summaries(runs).map((profile) => ({
          profile_id: profile.profile_id,
          name: profile.name,
          source: profile.source,
          required_capabilities: null,
        })),
        models: columns.map((column) => {
          const model = column.replace(/^(group|unmatched):/, "");
          return {
            column_key: column,
            model_config_id: null,
            model_name: model,
            model_group: model,
            provider: "",
            configured: false,
            capabilities: { function_calling: null, vision: null, reasoning: null, structured_output: null },
          };
        }),
        cells: matrixCells,
        compatibility: [],
        other_agent_requests: 0,
      };
    },
    detail: async (window, agent, profileId) => {
      const runs = demoRuns(data, window, agent, enabled.get(agent)?.tasks);
      const profile = summaries(runs).find((item) => item.profile_id === profileId || item.name === profileId);
      if (!profile) throw new Error("Profile not found in this agent and time range");
      const own = runs.filter((run) => run.profileId === profile.profile_id);
      return {
        window: { agent, start_ms: window.startMs, end_ms: window.endMs },
        coverage: { runs_listed: runs.length, runs_resolved: runs.length, truncated: false },
        profile,
        definition: null,
        runs: own.map((run) => ({
          trace_id: run.traceId,
          trace_ref: "",
          start_ms: run.startMs,
          input_preview: run.preview,
          request_count: run.calls.length,
          spend_usd: run.spend,
          resolved: true,
        })),
        models: cells(own),
      };
    },
    flow: async (window, agent) => flow(window, agent),
    flowSamples: async (window, agent) => demoFlowSamples(data, flow(window, agent)),
    taxonomy: async (agent) => view(agent),
    settings: async (agent) => ({
      settings: {
        agent,
        enabled: enabled.has(agent),
        models: { discovery: "", embedding: "", classification: enabled.has(agent) ? DEMO_CLASSIFIER : "" },
        revision: enabled.get(agent)?.revision ?? 0,
        updated_at: null,
      },
      defaults: { discovery: "", embedding: "", classification: DEMO_CLASSIFIER },
      options: { discovery: [], embedding: [], classification: [DEMO_CLASSIFIER] },
      can_write: true,
    }),
    start: readOnly,
    startWorkTypes: async ({ agent, work_types }) => {
      enabled.set(agent, {
        revision: 1,
        tasks: work_types.map((item, index) => ({
          task_id: `demo-${index + 1}`,
          name: item.name,
          description: item.description,
          inclusion_criteria: "",
          exclusion_criteria: "",
          required_capabilities: [],
          example_trace_ids: [],
        })),
      });
      return view(agent);
    },
    categories: async ({ agent, tasks }) => {
      enabled.set(agent, { tasks, revision: (enabled.get(agent)?.revision ?? 0) + 1 });
      return view(agent);
    },
    saveSettings: readOnly,
    preview: readOnly,
    discover: readOnly,
    activate: readOnly,
    resume: readOnly,
    reset: readOnly,
  };
}
