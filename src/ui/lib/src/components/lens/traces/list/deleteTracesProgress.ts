import type { components } from "../../../../lib/http/schema";

type Job = components["schemas"]["TraceDeletionJob"];

export type DeletionProgress = {
  completedSteps: number;
  currentStep: number;
  totalSteps: number;
  percent: number;
  stepLabel: string;
  etaText: string;
};

export function formatDeletionEta(etaMs: number | undefined): string {
  if (etaMs === undefined || !Number.isFinite(etaMs) || etaMs < 0) {
    return "Estimating…";
  }
  if (etaMs < 1_000) {
    return "Almost done";
  }
  if (etaMs < 59_500) {
    return `~${Math.round(etaMs / 1_000)}s remaining`;
  }
  if (etaMs < 3_600_000) {
    const totalSeconds = Math.round(etaMs / 1_000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds === 0
      ? `~${minutes}m remaining`
      : `~${minutes}m ${seconds}s remaining`;
  }
  const totalMinutes = Math.round(etaMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0
    ? `~${hours}h remaining`
    : `~${hours}h ${minutes}m remaining`;
}

export function deletionProgress(
  job:
    | Pick<
        Job,
        | "status"
        | "step"
        | "total_steps"
        | "step_label"
        | "step_progress"
        | "eta_ms"
      >
    | null
    | undefined,
): DeletionProgress | null {
  if (!job || !job.total_steps || job.total_steps <= 0) {
    return null;
  }
  const totalSteps = job.total_steps;
  const completedSteps =
    job.status === "completed"
      ? totalSteps
      : Math.min(Math.max(job.step, 0), totalSteps);
  const currentStep = Math.min(completedSteps + 1, totalSteps);
  const stepProgress =
    job.status === "running" && completedSteps < totalSteps
      ? Math.min(Math.max(job.step_progress ?? 0, 0), 1)
      : 0;
  const percent = Math.round(
    ((completedSteps + stepProgress) / totalSteps) * 100,
  );
  return {
    completedSteps,
    currentStep,
    totalSteps,
    percent,
    stepLabel: job.step_label ?? "Deleting records",
    etaText: formatDeletionEta(job.eta_ms),
  };
}
