import { useEffect, useState } from "react";
import { Check, Circle, Loader2, Square } from "lucide-react";
import { count, money } from "./ReportDocument";
import type {
  Report,
  ReportAnalysisProgress,
  ReportSummary,
  ReportTask,
} from "./types";

export function reportEstimate(
  reports: ReportSummary[],
  template: ReportSummary["template"],
  analysisVersion = 0,
) {
  const completed = reports
    .filter(
      (report) =>
        report.status === "completed" &&
        report.completed_at &&
        (report.analysis_version ?? 0) === analysisVersion,
    )
    .map((report) => ({
      ...report,
      duration:
        Date.parse(report.completed_at!) - Date.parse(report.created_at),
    }))
    .filter(({ duration }) => Number.isFinite(duration) && duration > 0)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const matching = completed.filter((report) => report.template === template);
  const recent = (matching.length ? matching : completed).slice(0, 10);
  const durations = recent
    .map(({ duration }) => duration)
    .sort((a, b) => a - b);
  const middle = Math.floor(durations.length / 2);
  return durations.length
    ? {
        duration:
          durations.length % 2
            ? durations[middle]
            : (durations[middle - 1] + durations[middle]) / 2,
        samples: durations.length,
      }
    : null;
}

export function remainingTime(duration: number | undefined, elapsed: number) {
  if (duration === undefined) return "Estimating time remaining…";
  if (elapsed >= duration) return "Taking longer than recent reports";
  return `About ${timeAmount(duration - elapsed)} remaining`;
}

function timeAmount(duration: number) {
  const seconds = Math.max(5, Math.ceil(duration / 5000) * 5);
  return seconds < 60 ? `${seconds}s` : `${Math.ceil(seconds / 60)} min`;
}

export function spendEstimate(
  cost: number | undefined,
  budget: number,
  elapsed: number,
) {
  if (
    cost === undefined ||
    !Number.isFinite(cost) ||
    cost <= 0 ||
    !Number.isFinite(budget) ||
    budget <= 0 ||
    !Number.isFinite(elapsed) ||
    elapsed <= 0
  )
    return null;
  const remaining = Math.max(0, (budget - cost) / cost) * elapsed;
  return Number.isFinite(remaining) ? remaining : null;
}

export function reportTasks(progress: ReportAnalysisProgress): ReportTask[] {
  const tasks =
    (progress.tasks?.length ? progress.tasks : undefined) ??
    progress.active_tasks?.map((task): ReportTask => ({
      ...task,
      role: task.id.startsWith("delegate:") ? "subagent" : "main",
      status: "running",
    })) ??
    [];
  return [...tasks].sort(
    (left, right) =>
      (Date.parse(left.started_at ?? "") || 0) -
      (Date.parse(right.started_at ?? "") || 0),
  );
}

const taskStatus = {
  running: { label: "Running", icon: Loader2 },
  completed: { label: "Completed", icon: Check },
  stopped: { label: "Stopped", icon: Square },
};

function TaskRow({
  task,
  main,
  waiting,
  writing,
}: {
  task: ReportTask;
  main?: boolean;
  waiting?: boolean;
  writing?: boolean;
}) {
  const running = writing || task.status === "running";
  const status = taskStatus[writing ? "running" : task.status];
  const Icon = status.icon;
  const operation = writing
    ? ""
    : running
      ? activeOperation(task.operations) ||
        (waiting
          ? "Waiting for subagent findings"
          : "Investigating selected traces")
      : "";
  return (
    <li className="flex items-start gap-3">
      <Icon
        aria-hidden
        className={`mt-1 size-4 shrink-0 ${running ? "animate-spin" : "text-muted-foreground"}`}
      />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <p
            className={`break-words leading-6 ${main || running ? "font-medium" : "text-muted-foreground"}`}
          >
            {main ? (writing ? "Writing report" : "Main analysis") : task.label}
          </p>
          <span className="shrink-0 text-xs text-muted-foreground">
            {status.label}
          </span>
        </div>
        {operation && (
          <p className="text-xs leading-5 text-muted-foreground">{operation}</p>
        )}
      </div>
    </li>
  );
}

export function evidenceLoaded(progress: ReportAnalysisProgress) {
  const bytes = progress.fetched_bytes ?? 0;
  return bytes >= 1_000_000
    ? `${(bytes / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 1 })} MB`
    : bytes >= 1000
      ? `${(bytes / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })} KB`
      : `${count(bytes)} bytes`;
}

export function activeOperation(operations: string[]) {
  const labels: Record<string, string> = {
    model: "Assessing evidence",
    read: "Reading trace content",
    search: "Querying trace data",
    python: "Analyzing selected evidence",
    query: "Querying trace data",
    catalog: "Finding relevant traces",
    review_catalog: "Finding previous reviews",
    read_reviews: "Reading previous reviews",
    search_reviews: "Searching previous reviews",
    history: "Checking earlier findings",
    checkpoint: "Saving verified findings",
    delegate: "Comparing independent reviews",
  };
  return Array.from(new Set(operations.map((operation) => labels[operation])))
    .filter(Boolean)
    .join(" · ");
}

export function ReportProgress({
  report,
  reports,
  active,
}: {
  report: Report;
  reports: ReportSummary[];
  active: boolean;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const elapsed = Math.max(0, now - Date.parse(report.created_at));
  const seconds = Math.floor(elapsed / 1000);
  const estimate = reportEstimate(
    reports,
    report.template,
    report.analysis_version ?? 0,
  );
  const analyzing = report.metrics !== null;
  const progress = report.progress;
  const estimatedSpend = progress?.cost_is_estimate !== false;
  const investigation = (report.analysis_version ?? 0) > 0;
  const stage =
    progress?.stage ||
    (analyzing ? "Investigating selected traces" : "Selecting matching traces");
  const writing = stage === "Writing report";
  const budgetTime =
    estimate || writing
      ? null
      : spendEstimate(progress?.cost_usd, report.request.budget_usd, elapsed);
  const tasks = progress ? reportTasks(progress) : [];
  const mainTasks = tasks.filter((task) => task.role === "main");
  const subagentTasks = tasks.filter((task) => task.role === "subagent");
  const earlierCompleted = Math.max(
    0,
    (progress?.subagents_completed ?? 0) -
      subagentTasks.filter((task) => task.status === "completed").length,
  );
  const timing = estimate
    ? remainingTime(estimate.duration, elapsed)
    : writing
      ? "Writing the final report"
      : budgetTime === 0
        ? "Analysis spending limit reached"
        : budgetTime !== null
          ? `About ${timeAmount(budgetTime)} until the analysis limit at the current pace`
          : "Estimating time remaining…";
  const timingDetail = estimate
    ? `Estimated from ${estimate.samples} recent completed ${estimate.samples === 1 ? "report" : "reports"}. Timing varies with scope and model.`
    : writing || budgetTime === 0
      ? null
      : budgetTime !== null
        ? `Based on elapsed time and ${estimatedSpend ? "estimated " : ""}analysis spend so far. The report can finish earlier.`
        : "A spending estimate will appear after the first model call completes.";
  const steps = [
    { label: "Select matching traces", done: analyzing, current: !analyzing },
    {
      label: investigation
        ? stage
        : analyzing
          ? `Analyze excerpts from ${report.sampled_traces.toLocaleString()} sampled traces and write the report`
          : "Analyze trace excerpts and write the report",
      done: false,
      current: analyzing,
    },
    { label: "Report ready", done: false, current: false },
  ];
  return (
    <section className="space-y-5 border-y py-6" aria-label="Report progress">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-medium">Generating report</h3>
        <p className="text-sm text-muted-foreground tabular-nums">
          {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}{" "}
          elapsed
        </p>
      </div>
      <ol aria-live="polite" aria-atomic="true" className="space-y-3 text-sm">
        {steps.map(({ label, done, current }) => (
          <li
            key={label}
            aria-current={current ? "step" : undefined}
            className={`flex items-center gap-3 ${current ? "font-medium" : "text-muted-foreground"}`}
          >
            {done ? (
              <Check aria-hidden className="size-4" />
            ) : current ? (
              <Loader2 aria-hidden className="size-4 animate-spin" />
            ) : (
              <Circle aria-hidden className="size-4" />
            )}
            {label}
          </li>
        ))}
      </ol>
      {progress && (
        <div className="space-y-5 text-sm">
          {(tasks.length > 0 || earlierCompleted > 0) && (
            <section aria-label="Analysis tasks" className="space-y-4">
              {mainTasks.length > 0 && (
                <ul className="space-y-3" aria-label="Main task">
                  {mainTasks.map((task) => (
                    <TaskRow
                      key={task.id}
                      task={task}
                      main
                      writing={writing}
                      waiting={subagentTasks.some(
                        (child) => child.status === "running",
                      )}
                    />
                  ))}
                </ul>
              )}
              {(subagentTasks.length > 0 || earlierCompleted > 0) && (
                <div className="ml-2 space-y-3 border-l pl-6">
                  <h4 className="text-xs font-medium text-muted-foreground">
                    Subagent tasks
                  </h4>
                  <ul className="space-y-4" aria-label="Subagent tasks">
                    {subagentTasks.map((task) => (
                      <TaskRow key={task.id} task={task} />
                    ))}
                  </ul>
                  {earlierCompleted > 0 && (
                    <p className="text-xs text-muted-foreground">
                      {count(earlierCompleted)} earlier{" "}
                      {earlierCompleted === 1
                        ? "subagent task"
                        : "subagent tasks"}{" "}
                      completed
                    </p>
                  )}
                </div>
              )}
            </section>
          )}
          {(progress.fetched_spans ?? 0) > 0 && (
            <p
              aria-label="Original evidence opened"
              className="text-muted-foreground"
            >
              {count(progress.fetched_spans ?? 0)} original spans opened across{" "}
              {count(progress.fetched_sessions ?? 0)} traces
            </p>
          )}
          <details className="space-y-3 text-muted-foreground">
            <summary className="cursor-pointer">Analysis details</summary>
            <dl className="flex flex-wrap gap-x-8 gap-y-3 pt-3 tabular-nums">
              {[
                ["Model calls", count(progress.model_calls)],
                ["Tool calls", count(progress.tool_calls)],
                [
                  "Reviews returned",
                  `${count(progress.subagents_completed ?? 0)} of ${count(progress.subagents_started ?? 0)}`,
                ],
                ["Content reads", count(progress.content_requests ?? 0)],
                [
                  "Query results and evidence returned",
                  evidenceLoaded(progress),
                ],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd className="mt-1 text-foreground">{value}</dd>
                </div>
              ))}
            </dl>
            <p className="max-w-2xl text-xs leading-5">
              Data returned includes rereads. Opening a trace or returning a
              review does not mean the trace has been fully reviewed or a
              finding has been verified.
            </p>
          </details>
          <p className="text-xs text-muted-foreground tabular-nums">
            {estimatedSpend ? "Estimated analysis spend" : "Analysis spend"}:{" "}
            {money(progress.cost_usd)} of {money(report.request.budget_usd)}{" "}
            limit
          </p>
        </div>
      )}
      <div className="space-y-1 text-sm text-muted-foreground">
        <p>{timing}</p>
        {timingDetail && <p className="text-xs">{timingDetail}</p>}
      </div>
      <p className="text-sm text-muted-foreground">
        You can leave this page. Your report will be saved in Reports when it is
        ready.
      </p>
    </section>
  );
}
