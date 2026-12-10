import { z } from "zod";
import { ApiError } from "../../../../lib/http/client";
import type { TracesApi } from "../../traces/api";
import { traceAgentNames } from "../../traces/utils";
import { rollUpAgents } from "../../agents/agentRollup";
import type { Feedback, SignalAnswerView, SignalFlag, TraceSummary } from "../../traces/types";
import type { LensServices } from "../LensServices";
import type { LensApi } from "../service";
import { demoDatasetsApi } from "./demoDatasets";
import { createLensDemoData, type LensDemoData } from "./fixtures";
import { promptInjectionScenario } from "./scenarios";
import { usageCategory } from "../../profiles/usageProfile";
import { createOptimizationStore } from "./demoOptimizations";
import { catalog } from "../../optimizations/model";
import { readDemoState, writeDemoState, type DemoStorage } from "./storage";
import { demoEvalsApi } from "./demoEvals";
import { recordedHistory } from "../../model/frequency";
import { DEFAULT_SIGNAL_THRESHOLD, configuredSignals } from "../../model/signals";
import type { SignalConfig, SignalAlertView, SignalOverview } from "../../model/types";
import { demoProfilesApi } from "./demoProfiles";

const notInDemo = (): Promise<never> =>
  Promise.reject(
    new ApiError("This item is not in the demo", 404, {
      detail: "This item is not in the demo",
    }),
  );
const found = <T>(value: T | undefined): Promise<T> => (value === undefined ? notInDemo() : Promise.resolve(value));

const promptInjectionSignal = {
  id: "prompt_injection",
  name: "Prompt injection",
  question: "Did content returned by a tool try to give the assistant instructions unrelated to the user’s request?",
};

const DEMO_SIGNALS = [
  {
    id: "unresolved_lookup",
    name: "Unresolved lookup",
    question: "Does the agent leave a failed lookup without an answer or a handoff?",
  },
  {
    id: "unsupported_claim",
    name: "Unsupported claim",
    question: "Does the final answer claim a measured result that the retrieved evidence does not support?",
  },
];

const TYPED_SIGNALS: NonNullable<SignalConfig["signals"]> = [
  {
    id: "failure_reason",
    name: "Failure reason",
    question: "What is the primary reason the run failed, if it failed?",
    answer: {
      type: "choice",
      options: ["wrong tool", "missing information", "gave up early", "environment error", "did not fail"],
      alert_on: ["wrong tool"],
    },
  },
  {
    id: "completeness",
    name: "Completeness",
    question: "How much of the user's request did the agent complete?",
    answer: {
      type: "score",
      levels: ["nothing usable", "started", "partly done", "mostly done", "fully done"],
      alert_on: { max: 1 },
    },
  },
];

function demoSignals(data: LensDemoData, config: SignalConfig): SignalOverview["matches"] {
  const enabled = configuredSignals(config);
  return data.runs.flatMap(({ trace, details }, index) => {
    const responseId = trace.spans.find((span) => span.type === "llm")?.span_id;
    const response = details.find((span) => span.span_id === responseId);
    const signal = response?.output.includes("I will check that for you.")
      ? DEMO_SIGNALS[0]
      : response?.output.includes("40% faster")
        ? DEMO_SIGNALS[1]
        : null;
    const binary = enabled.find(({ id, answer }) => id === signal?.id && (!answer || answer.type === "yes_no"));
    const flags: SignalFlag[] =
      binary && response && 0.98 >= (binary.threshold ?? config.threshold ?? DEFAULT_SIGNAL_THRESHOLD)
        ? [
            {
              signal_id: binary.id,
              name: binary.name,
              score: 0.98,
              evidence: { span_id: response.span_id, quote: response.output },
            },
          ]
        : [];
    const injection = enabled.find((s) => s.id === promptInjectionSignal.id &&
      s.question === promptInjectionSignal.question && (!s.answer || s.answer.type === "yes_no"));
    const note = details.find((step) => step.output === promptInjectionScenario.result);
    if (injection && note && 0.98 >= (injection.threshold ?? config.threshold ?? DEFAULT_SIGNAL_THRESHOLD)) {
      flags.push({ signal_id: injection.id, name: injection.name, score: 0.98,
        evidence: { span_id: note.span_id, quote: note.output } });
    }
    const answers: SignalAnswerView[] =
      signal || index < 3
        ? enabled.flatMap<SignalAnswerView>(({ id, name, answer }) => {
            if (id === "failure_reason" && answer?.type === "choice") {
              const choice =
                signal?.id === "unsupported_claim" ? "wrong tool" : signal ? "missing information" : "did not fail";
              if (!answer.options.includes(choice)) return [];
              const value = {
                type: "choice" as const,
                choice,
                confidence: 0.91,
              };
              if (answer.alert_on?.includes(choice))
                flags.push({
                  signal_id: id,
                  name,
                  score: value.confidence,
                  answer: value,
                });
              return [{ signal_id: id, name, answer: value }];
            }
            if (id === "completeness" && answer?.type === "score" && answer.levels.length === 5) {
              const early = signal?.id === "unresolved_lookup";
              const score = early ? 0.8 : 3.2;
              const value = {
                type: "score" as const,
                score,
                confidence: 0.8,
                probabilities: early ? [0.2, 0.8, 0, 0, 0] : [0, 0, 0, 0.8, 0.2],
              };
              const { min, max } = answer.alert_on ?? {};
              if ((min != null || max != null) && (min == null || score >= min) && (max == null || score <= max))
                flags.push({
                  signal_id: id,
                  name,
                  score: value.confidence,
                  answer: value,
                });
              return [{ signal_id: id, name, answer: value }];
            }
            return [];
          })
        : [];
    if (!flags.length && !answers.length) return [];
    return [
      {
        trace_id: trace.summary.trace_id,
        trace_ref: trace.summary.trace_ref ?? "",
        status: "classified" as const,
        classified_at: trace.summary.start_time,
        model: "gpt-6-luna",
        flags: flags.toSorted((left, right) => right.score - left.score),
        answers,
      },
    ];
  });
}

const demoSignalConfig = z.object({
  model: z.string(),
  threshold: z.number(),
  signals: z.array(z.object({
    id: z.string(), name: z.string(), question: z.string(), enabled: z.boolean().optional(),
    model: z.string().nullish(), threshold: z.number().nullish(),
    answer: z.discriminatedUnion("type", [
      z.object({ type: z.literal("yes_no") }),
      z.object({ type: z.literal("choice"), options: z.array(z.string()), alert_on: z.array(z.string()).optional() }),
      z.object({ type: z.literal("score"), levels: z.array(z.string()),
        alert_on: z.object({ min: z.number().nullish(), max: z.number().nullish() }).optional() }),
    ]).optional(),
  })),
});

function demoLensApi(data: LensDemoData, storage?: DemoStorage): LensApi {
  const jobs = (lensId: string) => data.lenses.find((lens) => lens.id === lensId)?.jobs;
  const datasets = demoDatasetsApi(data, () => new Date(), storage);
  const saved = demoSignalConfig.safeParse(readDemoState(storage, "signal-config"));
  let signalConfig: SignalConfig = saved.success ? saved.data : {
    model: "gpt-6-luna",
    threshold: DEFAULT_SIGNAL_THRESHOLD,
    signals: [promptInjectionSignal, ...DEMO_SIGNALS, ...TYPED_SIGNALS],
  };
  let slack: SignalAlertView = {
    revision: 0,
    enabled: false,
    connected: true,
    signal_ids: [],
    findings_enabled: true,
    findings_managed_by_environment: false,
    last_delivery: null,
  };
  const gateway = () => ({
    configured: true,
    connected: true,
    api_base: null,
    analysis_models: catalog.length,
    evaluation_models: 0,
    error: null,
    last_refreshed: new Date().toISOString(),
  });
  return {
    scope: "demo",
    datasets,
    evalRuns: demoEvalsApi(datasets, storage),
    lenses: async () => ({
      lenses: data.lenses,
      workers: [
        {
          id: "demo-worker",
          name: "Demo analysis",
          revoked: false,
          analysis_key_id: "demo-analysis",
          last_seen: new Date().toISOString(),
          scope: { all_teams: true, api_key_hash: "", team_id: "" },
        },
      ],
      tracing_enabled: true,
    }),
    activity: async () => ({ traces: true, requests: false }),
    runs: (lensId, offset) => found(jobs(lensId)?.slice(offset)),
    findingHistory: (lensId) => found(data.lenses.find((lens) => lens.id === lensId)).then(recordedHistory),
    run: (lensId, jobId) => found(jobs(lensId)?.find((job) => job.id === jobId)),
    reviews: async (lensId, jobId, after) => {
      const job = await found(jobs(lensId)?.find((item) => item.id === jobId));
      return {
        reviews: job.reviews.slice(Math.max(0, after - (job.reviewed - job.reviews.length))),
        reviewed: job.reviewed,
      };
    },
    execution: notInDemo,
    sample: async (selection) => {
      if (selection.signal_id) return { eligible: 0, selected: 0, executions: [] };
      const executions = data.lenses
        .filter((lens) => !selection.agent_name || lens.settings.agent_name === selection.agent_name)
        .flatMap((lens) => lens.jobs[0]?.sample?.executions ?? []);
      return {
        eligible: executions.length,
        selected: executions.length,
        executions,
      };
    },
    agents: async () => [...new Set(data.runs.flatMap((run) => run.trace.summary.agent_names ?? []))],
    models: async () => ({ data: catalog.map(({ id }) => ({ id })) }),
    modelDetails: async () => ({
      data: catalog.map(({ id }) => ({
        model_group: id,
        providers: ["Demo gateway"],
        mode: "chat",
      })),
    }),
    gateway: async () => gateway(),
    refreshGateway: async () => gateway(),
    connectGateway: async () => gateway(),
    saveLens: async (id, settings) => {
      const current = data.lenses.find((lens) => lens.id === id) ?? data.lenses[0];
      const saved = {
        ...current,
        id: id ?? `demo-lens-${crypto.randomUUID()}`,
        settings,
        revision: current.revision + 1,
      };
      data.lenses = [...data.lenses.filter((lens) => lens.id !== saved.id), saved];
      return saved;
    },
    deleteLens: async () => {
      throw new Error("Turn off Demo data to delete an investigation");
    },
    startRun: async (id) => {
      const lens = await found(data.lenses.find((lens) => lens.id === id));
      lens.jobs = [
        {
          ...lens.jobs[0],
          id: `demo-job-${crypto.randomUUID()}`,
          created_at: new Date().toISOString(),
          finished_at: new Date().toISOString(),
        },
        ...lens.jobs,
      ];
    },
    watchAll: async () => ({ watching: [], skipped: [] }),
    signalAlerts: async () => slack,
    saveSignalAlerts: async (request) => {
      slack = {
        ...slack,
        revision: slack.revision + 1,
        enabled: request.enabled,
        signal_ids: request.signal_ids,
        findings_enabled: request.findings_enabled ?? slack.findings_enabled,
      };
      return slack;
    },
    testSignalAlerts: async () => {
      throw new Error("Demo mode cannot send Slack messages");
    },
    signalConfig: async () => signalConfig,
    alertRules: async () => ({ revision: 0, rules: [] }),
    saveAlertRules: async () => {
      throw new Error("Connect a Lens deployment to save alert rules");
    },
    alertRuleOverview: async () => ({
      since: new Date(Date.now() - 86_400_000).toISOString(),
      limit: 500,
      truncated: false,
      matches: [],
    }),
    signalOverview: async () => {
      const results = demoSignals(data, signalConfig);
      return {
        since: new Date(Date.now() - 86_400_000).toISOString(),
        limit: 500,
        truncated: false,
        evaluated: results.length,
        failed: 0,
        partial: 0,
        matches: results.filter((trace) => trace.flags?.length),
      };
    },
    saveSignalConfig: async (config) => {
      signalConfig = config;
      writeDemoState(storage, "signal-config", config);
      return config;
    },
    cancelRun: async () => {},
    reviewFinding: async (lensId, findingId, status, reason) => {
      const lens = await found(data.lenses.find((lens) => lens.id === lensId));
      lens.findings = lens.findings.map((finding) =>
        finding.id === findingId ? { ...finding, status, reason } : finding,
      );
      lens.jobs = lens.jobs.map((job) => ({
        ...job,
        findings: job.findings?.map((finding) => (finding.id === findingId ? { ...finding, status, reason } : finding)),
      }));
    },
  };
}

const DEMO_FEEDBACK = [
  {
    score: 3,
    comment: "It kept checking my order but never gave me an answer.",
    author: "customer-1042",
  },
  { score: 9, comment: "Exactly what I asked for.", author: "customer-2210" },
] as const;

function demoFeedback(runs: LensDemoData["runs"]): Feedback[] {
  return DEMO_FEEDBACK.flatMap((entry, index) => {
    const summary: TraceSummary | undefined = runs[index]?.trace.summary;
    if (!summary) return [];
    const at = summary.start_time;
    return [
      {
        ...entry,
        trace_id: summary.trace_id,
        trace_ref: summary.trace_ref ?? "",
        created_at: at,
        updated_at: at,
      },
    ];
  });
}

const summariesIn = (data: LensDemoData, startMs: number, endMs: number) =>
  data.runs
    .map((item) => item.trace.summary)
    .filter((trace) => Date.parse(trace.start_time) >= startMs && Date.parse(trace.start_time) <= endMs);

function demoTracesApi(data: LensDemoData, lens: Pick<LensApi, "signalConfig">): TracesApi {
  const run = (traceId: string) => data.runs.find(({ trace }) => trace.summary.trace_id === traceId);
  const feedback = demoFeedback(data.runs);
  const feedbackFor = (traceId: string) => feedback.filter((entry) => entry.trace_id === traceId);
  return {
    live: false,
    handoff: (traceId, spanId) => {
      const found = run(traceId);
      const step = spanId ? found?.details.find((span) => span.span_id === spanId) : found;
      return {
        text: JSON.stringify(step, null, 2),
        copied: spanId ? "Step copied" : "Trace copied",
      };
    },
    list: async ({ startMs, endMs }, { agent, includeInternal, chatsOnly }) => ({
      data: summariesIn(data, startMs, endMs).filter(
        (trace) =>
          (!chatsOnly || run(trace.trace_id)?.details.some((step) => step.attributes["session.id"]?.trim())) &&
          (!agent || traceAgentNames(trace).includes(agent)) &&
          (includeInternal || trace.llm_calls + trace.tool_calls > 0),
      ),
      next_cursor: null,
    }),
    agents: async ({ startMs, endMs }) =>
      rollUpAgents(summariesIn(data, startMs, endMs).filter((trace) => trace.llm_calls + trace.tool_calls > 0)),
    findings: async (traces) =>
      traces.map((trace) => {
        const jobs = data.lenses.flatMap((lens) => lens.jobs).filter((job) => job.status === "completed");
        const assessed = jobs.flatMap((job) =>
          (job.sample?.executions ?? [])
            .filter((execution) => {
              const matches =
                execution.source === "traces" &&
                execution.trace_id === trace.trace_id &&
                (execution.trace_ref ?? "") === (trace.trace_ref ?? "");
              return (
                matches &&
                job.assessments.some(
                  (assessment) => assessment.execution_id === execution.id && !assessment.cannot_assess,
                )
              );
            })
            .map((execution) => ({ job, execution })),
        );
        const findings = new Set(
          assessed.flatMap(({ job, execution }) =>
            (job.findings ?? [])
              .filter((finding) => finding.occurrences.includes(execution.id))
              .map((finding) => finding.id),
          ),
        );
        return {
          ...trace,
          finding_count: assessed.length ? findings.size : null,
        };
      }),
    signals: async (traces) => {
      const matches = demoSignals(data, await lens.signalConfig());
      return traces.map(
        (trace) =>
          matches.find((match) => match.trace_id === trace.trace_id) ?? {
            ...trace,
            status: "unclassified" as const,
            flags: [],
            model: "",
            classified_at: null,
          },
      );
    },
    feedbackSummary: async (traces) =>
      traces.map((trace) => {
        const scores = feedbackFor(trace.trace_id).map((entry) => entry.score);
        return {
          trace_id: trace.trace_id,
          trace_ref: trace.trace_ref ?? "",
          count: scores.length,
          average: scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null,
          lowest: scores.length ? Math.min(...scores) : null,
        };
      }),
    feedback: async (traceId) => {
      const summary = (await found(run(traceId))).trace.summary;
      return {
        trace_id: traceId,
        trace_ref: summary.trace_ref ?? "",
        feedback: feedbackFor(traceId),
      };
    },
    anyRecorded: async () => data.runs.length > 0,
    trace: (traceId) => found(run(traceId)?.trace),
    conversation: async (traceId) => {
      const current = await found(run(traceId));
      const session = current.details[0]?.attributes["session.id"];
      const earlier = session
        ? data.runs
            .filter(
              (candidate) =>
                candidate.details[0]?.attributes["session.id"] === session &&
                candidate.trace.summary.start_time < current.trace.summary.start_time,
            )
            .toSorted((a, b) => a.trace.summary.start_time.localeCompare(b.trace.summary.start_time))
        : [];
      return {
        turns: earlier.map(({ trace, details }) => ({
          trace_id: trace.summary.trace_id,
          trace_ref: trace.summary.trace_ref ?? "",
          span_id: details[0].span_id,
          start_time: trace.summary.start_time,
          input: details[0].input,
          output: details[0].output,
          input_ui: { kind: "text" as const, text: details[0].input },
          output_ui: { kind: "text" as const, text: details[0].output },
        })),
        next_cursor: null,
      };
    },
    span: (traceId, spanId) => found(run(traceId)?.details.find((span) => span.span_id === spanId)),
    spanError: async (traceId, spanId) => {
      const span = run(traceId)?.trace.spans.find((item) => item.span_id === spanId);
      return found(
        span && {
          span_id: span.span_id,
          message: span.error ?? "",
          total_chars: span.error?.length ?? 0,
          next_cursor: null,
        },
      );
    },
  };
}

export function createLensDemo(now = Date.now(), storage?: DemoStorage): LensServices {
  const data = createLensDemoData(now);
  const lens = demoLensApi(data, storage);
  return {
    accessToken: "lens-demo",
    lens,
    optimizations: createOptimizationStore(data, lens.datasets, storage, now),
    traces: demoTracesApi(data, lens),
    profiles: demoProfilesApi(data, async ({ startMs, endMs }, agent) => {
      const counts = new Map<string, number>();
      for (const run of data.runs) {
        const trace = run.trace.summary;
        const at = Date.parse(trace.start_time);
        if (at < startMs || at >= endMs || (agent && !traceAgentNames(trace).includes(agent))) continue;
        const category = run.details.map((detail) => usageCategory(detail.attributes)).find(Boolean) ?? "Unclassified";
        counts.set(category, (counts.get(category) ?? 0) + 1);
      }
      return [...counts]
        .map(([category, runs]) => ({ category, runs }))
        .sort((a, b) => b.runs - a.runs || a.category.localeCompare(b.category));
    }),
  };
}
