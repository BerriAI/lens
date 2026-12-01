import { describe, expect, it } from "vitest";
import {
  activeOperation,
  evidenceLoaded,
  remainingTime,
  reportEstimate,
  reportTasks,
  spendEstimate,
} from "./ReportProgress";
import type { ReportAnalysisProgress, ReportSummary } from "./types";

const completed = (
  seconds: number,
  template: ReportSummary["template"] = "cost",
): ReportSummary => ({
  id: `report-${seconds}`,
  question: "Question",
  template,
  status: "completed",
  created_at: "2026-11-30T00:00:00Z",
  completed_at: new Date(
    Date.parse("2026-11-30T00:00:00Z") + seconds * 1000,
  ).toISOString(),
});

describe("report ETA", () => {
  it("estimates time to the analysis limit from observed spend and elapsed time", () => {
    expect(spendEstimate(0.25, 1, 20_000)).toBe(60_000);
    expect(spendEstimate(0.5, 1, 20_000)).toBe(20_000);
    expect(spendEstimate(1, 1, 20_000)).toBe(0);
    expect(spendEstimate(1.1, 1, 20_000)).toBe(0);
  });
  it.each([
    [undefined, 1, 20_000],
    [0, 1, 20_000],
    [-1, 1, 20_000],
    [NaN, 1, 20_000],
    [Infinity, 1, 20_000],
    [0.25, 0, 20_000],
    [0.25, Infinity, 20_000],
    [0.25, 1, 0],
    [0.25, 1, -1],
    [0.25, 1, NaN],
    [Number.MIN_VALUE, Number.MAX_VALUE, Number.MAX_VALUE],
  ])(
    "does not invent a spend estimate from cost %s, budget %s, and elapsed %s",
    (cost, budget, elapsed) => {
      expect(spendEstimate(cost, budget, elapsed)).toBeNull();
    },
  );
  it("uses the median of completed reports of the same type", () => {
    expect(
      reportEstimate(
        [completed(10), completed(90), completed(20), completed(200, "custom")],
        "cost",
      ),
    ).toEqual({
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
  it("does not use excerpt report timings for the investigation engine", () => {
    expect(reportEstimate([completed(22)], "cost", 1)).toBeNull();
    expect(
      reportEstimate(
        [completed(22), { ...completed(240), analysis_version: 1 }],
        "cost",
        1,
      ),
    ).toEqual({ duration: 240_000, samples: 1 });
  });
  it("only falls back to other templates from the same analysis version", () => {
    expect(
      reportEstimate(
        [completed(22), { ...completed(180, "custom"), analysis_version: 1 }],
        "cost",
        1,
      ),
    ).toEqual({ duration: 180_000, samples: 1 });
  });
  it.each([
    [undefined, 10_000, "Estimating time remaining…"],
    [60_000, 16_000, "About 45s remaining"],
    [90_000, 10_000, "About 2 min remaining"],
    [20_000, 25_000, null],
  ])(
    "shows an honest estimate for %s duration and %s elapsed",
    (duration, elapsed, label) => {
      expect(remainingTime(duration, elapsed)).toBe(label);
    },
  );
});

describe("current report work", () => {
  it("keeps completed task names and their roles after they leave active work", () => {
    const tasks = [
      {
        id: "delegate:done",
        label: "Check repeated setup",
        role: "subagent",
        status: "completed",
        operations: [],
        started_at: "2026-12-01T00:01:00Z",
      },
      {
        id: "report:analysis",
        label: "How can we be more cost-efficient?",
        role: "main",
        status: "running",
        operations: ["model"],
        started_at: "2026-12-01T00:00:00Z",
      },
    ] satisfies NonNullable<ReportAnalysisProgress["tasks"]>;
    expect(
      reportTasks({
        tasks,
        active_tasks: [],
      } as unknown as ReportAnalysisProgress),
    ).toEqual([tasks[1], tasks[0]]);
  });
  it.each([undefined, []])(
    "supports older active task records with tasks=%s without inventing completed task names",
    (tasks) => {
      expect(
        reportTasks({
          tasks,
          active_tasks: [
            { id: "report:analysis", label: "Question", operations: [] },
            {
              id: "delegate:setup",
              label: "Inspect setup and counterexamples",
              operations: ["read"],
            },
          ],
          subagents_completed: 2,
        } as ReportAnalysisProgress),
      ).toEqual([
        {
          id: "report:analysis",
          label: "Question",
          operations: [],
          role: "main",
          status: "running",
        },
        {
          id: "delegate:setup",
          label: "Inspect setup and counterexamples",
          operations: ["read"],
          role: "subagent",
          status: "running",
        },
      ]);
    },
  );
  it("formats returned query and evidence bytes independently of trace counts", () => {
    const progress = {
      fetched_bytes: 1_250_000,
      fetched_spans: 180,
      fetched_sessions: 12,
    } as ReportAnalysisProgress;
    expect(evidenceLoaded(progress)).toBe("1.3 MB");
  });
  it("supports saved progress before evidence counters were available", () => {
    expect(evidenceLoaded({} as ReportAnalysisProgress)).toBe("0 bytes");
  });
  it("names actual operations and ignores unknown diagnostics", () => {
    expect(activeOperation(["model", "history"])).toBe(
      "Reviewing evidence · Checking earlier findings",
    );
    expect(
      activeOperation(["read", "python", "read", "internal_future_op"]),
    ).toBe("Reading evidence · Analyzing");
  });
});
