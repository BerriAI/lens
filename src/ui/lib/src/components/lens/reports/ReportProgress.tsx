import { useEffect, useState } from "react";
import { Check, Circle, Loader2 } from "lucide-react";
import type { Report, ReportSummary } from "./types";

export function reportEstimate(reports: ReportSummary[], template: ReportSummary["template"]) {
  const completed = reports
    .filter((report) => report.status === "completed" && report.completed_at)
    .map((report) => ({
      ...report,
      duration: Date.parse(report.completed_at!) - Date.parse(report.created_at),
    }))
    .filter(({ duration }) => Number.isFinite(duration) && duration > 0)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const matching = completed.filter((report) => report.template === template);
  const recent = (matching.length ? matching : completed).slice(0, 10);
  const durations = recent.map(({ duration }) => duration).sort((a, b) => a - b);
  const middle = Math.floor(durations.length / 2);
  return durations.length
    ? {
        duration: durations.length % 2 ? durations[middle] : (durations[middle - 1] + durations[middle]) / 2,
        samples: durations.length,
      }
    : null;
}

export function remainingTime(duration: number | undefined, elapsed: number) {
  if (duration === undefined) return "Estimating time remaining…";
  if (elapsed >= duration) return "Taking longer than recent reports";
  const seconds = Math.max(5, Math.ceil((duration - elapsed) / 5000) * 5);
  return seconds < 60 ? `About ${seconds}s remaining` : `About ${Math.ceil(seconds / 60)} min remaining`;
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
  const estimate = reportEstimate(reports, report.template);
  const analyzing = report.metrics !== null;
  const steps = [
    { label: "Select matching traces", done: analyzing, current: !analyzing },
    {
      label: analyzing
        ? `Analyze ${report.sampled_traces.toLocaleString()} sampled traces and write the report`
        : "Analyze traces and write the report",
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
          {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")} elapsed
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
      <div className="space-y-1 text-sm text-muted-foreground">
        <p>{remainingTime(estimate?.duration, elapsed)}</p>
        <p className="text-xs">
          {estimate
            ? `Estimated from ${estimate.samples} recent completed ${estimate.samples === 1 ? "report" : "reports"}. Timing varies with scope and model.`
            : "Completed reports will provide a timing baseline."}
        </p>
      </div>
      <p className="text-sm text-muted-foreground">
        You can leave this page. Your report will be saved in Reports when it is ready.
      </p>
    </section>
  );
}
