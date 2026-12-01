import { describe, expect, it } from "vitest";
import { remainingTime, reportEstimate } from "./ReportProgress";
import type { ReportSummary } from "./types";

const completed = (seconds: number, template: ReportSummary["template"] = "cost"): ReportSummary => ({
  id: `report-${seconds}`,
  question: "Question",
  template,
  status: "completed",
  created_at: "2026-11-30T00:00:00Z",
  completed_at: new Date(Date.parse("2026-11-30T00:00:00Z") + seconds * 1000).toISOString(),
});

describe("report ETA", () => {
  it("uses the median of completed reports of the same type", () => {
    expect(reportEstimate([completed(10), completed(90), completed(20), completed(200, "custom")], "cost")).toEqual({
      duration: 20_000,
      samples: 3,
    });
  });
  it("ignores failures and old reports without completion timestamps", () => {
    expect(
      reportEstimate(
        [
          { ...completed(10), status: "failed" },
          { ...completed(20), completed_at: undefined },
        ],
        "cost",
      ),
    ).toBeNull();
  });
  it("uses other completed reports while a new template has no history", () => {
    expect(reportEstimate([completed(30), completed(50)], "custom")).toEqual({
      duration: 40_000,
      samples: 2,
    });
  });
  it.each([
    [undefined, 10_000, "Estimating time remaining…"],
    [60_000, 16_000, "About 45s remaining"],
    [90_000, 10_000, "About 2 min remaining"],
    [20_000, 25_000, "Taking longer than recent reports"],
  ])("shows an honest estimate for %s duration and %s elapsed", (duration, elapsed, label) => {
    expect(remainingTime(duration, elapsed)).toBe(label);
  });
});
