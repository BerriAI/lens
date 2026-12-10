import { describe, expect, it } from "vitest";
import { deletionProgress, formatDeletionEta } from "./deleteTracesProgress";

describe("formatDeletionEta", () => {
  it.each([
    [undefined, "Estimating…"],
    [-100, "Estimating…"],
    [0, "Almost done"],
    [999, "Almost done"],
    [1_000, "~1s remaining"],
    [45_400, "~45s remaining"],
    [59_500, "~1m remaining"],
    [60_000, "~1m remaining"],
    [85_000, "~1m 25s remaining"],
    [3_600_000, "~1h remaining"],
    [5_400_000, "~1h 30m remaining"],
  ])("formats %s as %s", (etaMs, expected) => {
    expect(formatDeletionEta(etaMs)).toBe(expected);
  });
});

describe("deletionProgress", () => {
  it("returns null when total_steps is missing", () => {
    expect(
      deletionProgress({ status: "running", step: 2 }),
    ).toBeNull();
  });

  it("computes step progress and ETA for an in-flight job", () => {
    expect(
      deletionProgress({
        status: "running",
        step: 11,
        total_steps: 17,
        step_label: "Deleting logs",
        eta_ms: 85_000,
      }),
    ).toEqual({
      completedSteps: 11,
      currentStep: 12,
      totalSteps: 17,
      percent: 65,
      stepLabel: "Deleting logs",
      etaText: "~1m 25s remaining",
    });
  });

  it("clamps step counts and shows estimating before samples exist", () => {
    expect(
      deletionProgress({
        status: "running",
        step: 0,
        total_steps: 10,
        step_label: "Preparing deletion",
      }),
    ).toEqual({
      completedSteps: 0,
      currentStep: 1,
      totalSteps: 10,
      percent: 0,
      stepLabel: "Preparing deletion",
      etaText: "Estimating…",
    });
  });

  it.each([
    [0, 6],
    [0.5, 9],
    [1, 12],
    [1.7, 12],
    [-0.3, 6],
  ])(
    "moves the bar within the current step at step_progress %s",
    (stepProgress, percent) => {
      expect(
        deletionProgress({
          status: "running",
          step: 1,
          total_steps: 17,
          step_label: "Deleting trace spans",
          step_progress: stepProgress,
        })?.percent,
      ).toBe(percent);
    },
  );

  it("ignores step_progress once the job is no longer running", () => {
    expect(
      deletionProgress({
        status: "failed",
        step: 1,
        total_steps: 17,
        step_label: "Deleting trace spans",
        step_progress: 0.5,
      })?.percent,
    ).toBe(6);
  });

  it("reports 100% for a completed job", () => {
    expect(
      deletionProgress({
        status: "completed",
        step: 9,
        total_steps: 10,
        step_label: "Completed",
      }),
    ).toEqual({
      completedSteps: 10,
      currentStep: 10,
      totalSteps: 10,
      percent: 100,
      stepLabel: "Completed",
      etaText: "Estimating…",
    });
  });
});
