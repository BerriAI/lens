import { useEffect, useState } from "react";
import { Check, Loader2, Square } from "lucide-react";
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
  if (elapsed >= duration) return null;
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

function TaskRow({ task }: { task: ReportTask }) {
  const running = task.status === "running";
  const status = taskStatus[task.status];
  const Icon = status.icon;
  const label = running
    ? activeOperation(task.operations) || status.label
    : status.label;
  return (
    <li className="flex items-start gap-3">
      <Icon
        aria-hidden
        className={`mt-1 size-4 shrink-0 ${running ? "animate-spin" : "text-muted-foreground"}`}
      />
      <p
        className={`min-w-0 flex-1 break-words leading-6 ${running ? "font-medium" : "text-muted-foreground"}`}
      >
        {task.label}
      </p>
      <span className="max-w-40 shrink-0 pt-0.5 text-right text-xs leading-5 text-muted-foreground">
        {label}
      </span>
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
    model: "Reviewing evidence",
    read: "Reading evidence",
    search: "Querying traces",
    python: "Analyzing",
    query: "Querying traces",
    catalog: "Finding traces",
    review_catalog: "Finding previous reviews",
    read_reviews: "Reading previous reviews",
    search_reviews: "Searching previous reviews",
    history: "Checking earlier findings",
    checkpoint: "Saving verified findings",
    delegate: "Comparing reviews",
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
      ? null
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
  const mainTask =
    mainTasks.find((task) => task.status === "running") ?? mainTasks[0];
  const mainActivity = writing
    ? "Combining verified findings"
    : mainTask
      ? mainTask.status !== "running"
        ? taskStatus[mainTask.status].label
        : activeOperation(mainTask.operations) ||
          (subagentTasks.some((task) => task.status === "running")
            ? "Waiting for subagent findings"
            : "Inspecting evidence")
      : analyzing
        ? investigation
          ? stage
          : "Reviewing sampled trace excerpts"
        : null;
  const heading = writing
    ? "Writing report"
    : analyzing
      ? `Analyzing ${count(report.sampled_traces)} sessions`
      : "Selecting sessions";
  return (
    <section className="space-y-5 border-y py-6" aria-label="Report progress">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-48 flex-1 space-y-2">
          <h3
            className="flex items-center gap-2 font-medium"
            aria-live="polite"
          >
            <Loader2 aria-hidden className="size-4 animate-spin" />
            {heading}
          </h3>
          {mainActivity && (
            <ul
              aria-label="Main task"
              className="pl-6 text-sm text-muted-foreground"
            >
              <li>{mainActivity}</li>
            </ul>
          )}
        </div>
        <div className="max-w-xs space-y-1 text-right text-sm">
          {timing && <p>{timing}</p>}
          <p className="text-xs text-muted-foreground tabular-nums">
            {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}{" "}
            elapsed
          </p>
        </div>
      </div>
      {progress && (
        <div className="space-y-5 text-sm">
          {(subagentTasks.length > 0 || earlierCompleted > 0) && (
            <section
              aria-label="Analysis tasks"
              className="ml-2 space-y-3 border-l pl-6"
            >
              <h4 className="text-xs font-medium text-muted-foreground">
                Subagents
              </h4>
              <ul className="space-y-3" aria-label="Subagent tasks">
                {subagentTasks.map((task) => (
                  <TaskRow key={task.id} task={task} />
                ))}
              </ul>
              {earlierCompleted > 0 && (
                <p className="text-xs text-muted-foreground">
                  {count(earlierCompleted)} earlier{" "}
                  {earlierCompleted === 1 ? "subagent task" : "subagent tasks"}{" "}
                  completed
                </p>
              )}
            </section>
          )}
          <details className="space-y-3 text-muted-foreground">
            <summary className="cursor-pointer">Analysis details</summary>
            <p className="pt-3 tabular-nums">
              {estimatedSpend ? "Estimated analysis spend" : "Analysis spend"}:{" "}
              {money(progress.cost_usd)} of {money(report.request.budget_usd)}{" "}
              limit
            </p>
            {timingDetail && <p className="text-xs">{timingDetail}</p>}
            {(progress.fetched_spans ?? 0) > 0 && (
              <p aria-label="Original evidence opened">
                {count(progress.fetched_spans ?? 0)} original spans opened
                across {count(progress.fetched_sessions ?? 0)} traces
              </p>
            )}
            <dl className="flex flex-wrap gap-x-8 gap-y-3 tabular-nums">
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
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        You can leave this page. Your report will be saved in Reports when it is
        ready.
      </p>
    </section>
  );
}
