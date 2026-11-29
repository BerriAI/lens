import { describe, expect, it } from "vitest";
import {
  FREQUENCY_WINDOW_DAYS,
  findingFrequency,
  findingHistoryFrequency,
  findingTraceFrequency,
  percentLabel,
  recordedHistory,
} from "./frequency";
import type { Finding, FindingHistory, Job, Sample } from "./types";

const run = (id: string, start_time: string): Sample["executions"][number] => ({
  id,
  start_time,
  name: id,
  metadata: [],
  root_seen: true,
  service: "agent",
  source: "traces",
  span_count: 1,
  team_id: "",
  trace_id: id,
  trace_ref: "",
});

describe("findingTraceFrequency", () => {
  const importedId = `agent-${"a".repeat(64)}`;
  const sampled = Array.from({ length: 10 }, (_, index) => run(String(index), "2026-10-01T09:00:00Z"));
  const finding = {
    id: importedId,
    investigation_runs: [],
    merged_finding_ids: [],
    occurrences: ["0", "outside"],
  };

  it("retains cited counts without borrowing unrelated samples for an imported or consolidated finding", () => {
    for (const identity of [
      { id: importedId },
      { id: importedId, investigation_runs: ["analysis"] },
      { id: "canonical", existing_finding_id: importedId },
      { id: "canonical", merged_finding_ids: [importedId] },
    ]) {
      expect(findingTraceFrequency({ ...finding, ...identity }, sampled)).toEqual({
        affected: 2,
        total: null,
        days: [],
      });
    }
  });

  it("preserves legacy prevalence and unaffected sampled traces", () => {
    const frequency = findingTraceFrequency({ ...finding, id: "legacy" }, sampled);
    expect(frequency.affected).toBe(1);
    expect(frequency.total).toBe(10);
    expect(frequency.days.at(-1)).toEqual({ day: "2026-10-01", affected: 1, unaffected: 9 });
  });
});

describe("findingFrequency", () => {
  it("counts affected sampled traces per day and keeps empty days between them", () => {
    const runs = [
      run("a", "2026-10-01T09:00:00Z"),
      run("b", "2026-10-01T23:59:00Z"),
      run("c", "2026-10-03T00:01:00Z"),
      run("c", "2026-10-03T00:01:00Z"),
    ];
    const frequency = findingFrequency(["b", "c", "not-sampled"], runs);
    expect(frequency.affected).toBe(2);
    expect(frequency.total).toBe(3);
    expect(frequency.days.slice(-3)).toEqual([
      { day: "2026-10-01", affected: 1, unaffected: 1 },
      { day: "2026-10-02", affected: 0, unaffected: 0 },
      { day: "2026-10-03", affected: 1, unaffected: 0 },
    ]);
  });

  it("pads a short sample back to a two-week axis ending on the latest sampled day", () => {
    const { days } = findingFrequency(["a"], [run("a", "2026-10-04T12:00:00Z")]);
    expect(days).toHaveLength(FREQUENCY_WINDOW_DAYS);
    expect(days[0]).toEqual({ day: "2026-09-21", affected: 0, unaffected: 0 });
    expect(days.at(-1)).toEqual({
      day: "2026-10-04",
      affected: 1,
      unaffected: 0,
    });
  });

  it("keeps every sampled day when the sample spans longer than two weeks", () => {
    const { days } = findingFrequency([], [run("a", "2026-09-01T00:00:00Z"), run("b", "2026-10-01T00:00:00Z")]);
    expect(days[0].day).toBe("2026-09-01");
    expect(days).toHaveLength(31);
  });

  it("returns no days when nothing was sampled", () => {
    expect(findingFrequency(["a"], [])).toEqual({
      affected: 0,
      total: 0,
      days: [],
    });
  });
});

describe("percentLabel", () => {
  it("does not invent a rate without a denominator", () => {
    expect(percentLabel(2, null)).toBeNull();
  });
  it("rounds to one decimal and drops a trailing zero", () => {
    expect(percentLabel(5, 54)).toBe("9.3%");
    expect(percentLabel(1, 2)).toBe("50%");
  });

  it("has no percentage without a denominator", () => {
    expect(percentLabel(0, 0)).toBeNull();
  });
});

describe("findingHistoryFrequency", () => {
  const source = (lensId: string, id: string, occurrences: string[], merged: string[] = []) => ({
    lensId,
    finding: { id, occurrences, merged_finding_ids: merged },
  });
  const support: FindingHistory = {
    investigated: [
      { day: "", traces: 1 },
      { day: "2026-10-01", traces: 4 },
      { day: "2026-10-03", traces: 5 },
    ],
    affected: [
      { finding_ids: ["early"], day: "2026-10-01", traces: 2 },
      { finding_ids: ["late"], day: "", traces: 1 },
      { finding_ids: ["late"], day: "2026-10-03", traces: 3 },
    ],
  };
  const billing: FindingHistory = {
    investigated: [{ day: "2026-10-03", traces: 10 }],
    affected: [{ finding_ids: ["early"], day: "2026-10-03", traces: 1 }],
  };
  const histories = new Map([
    ["support", support],
    ["billing", billing],
  ]);
  const day = (frequency: ReturnType<typeof findingHistoryFrequency>, key: string) =>
    frequency.days.find((entry) => entry.day === key);

  it("keeps an earlier finding's share after later runs that did not hit it", () => {
    const frequency = findingHistoryFrequency([source("support", "early", ["a", "b"])], histories);
    expect(frequency).toMatchObject({ affected: 2, total: 10 });
    expect(day(frequency, "2026-10-01")).toEqual({ day: "2026-10-01", affected: 2, unaffected: 2 });
    expect(day(frequency, "2026-10-03")).toEqual({ day: "2026-10-03", affected: 0, unaffected: 5 });
    expect(frequency.days).toHaveLength(FREQUENCY_WINDOW_DAYS);
  });

  it("counts undated traces in the totals while leaving them off the chart", () => {
    const frequency = findingHistoryFrequency([source("support", "late", ["a", "b", "c", "d"])], histories);
    expect(frequency).toMatchObject({ affected: 4, total: 10 });
    expect(frequency.days.reduce((sum, entry) => sum + entry.affected, 0)).toBe(3);
  });

  it("adds affected and investigated traces across the investigations of a consolidated finding", () => {
    const sources = [source("support", "early", ["a", "b"]), source("billing", "early", ["c"])];
    const frequency = findingHistoryFrequency(sources, histories);
    expect(frequency).toMatchObject({ affected: 3, total: 20 });
    expect(day(frequency, "2026-10-03")).toEqual({ day: "2026-10-03", affected: 1, unaffected: 14 });
  });

  it("counts an investigation once when several of its findings are grouped", () => {
    const sources = [source("support", "early", ["a", "b"]), source("support", "late", ["c", "d", "e", "f"])];
    expect(findingHistoryFrequency(sources, histories)).toMatchObject({ affected: 6, total: 10 });
  });

  it("counts a trace once when several grouped findings of an investigation cite it", () => {
    const shared: FindingHistory = {
      investigated: [{ day: "2026-10-01", traces: 4 }],
      affected: [
        { finding_ids: ["early"], day: "2026-10-01", traces: 1 },
        { finding_ids: ["early", "late"], day: "2026-10-01", traces: 2 },
        { finding_ids: ["late", "other"], day: "2026-10-01", traces: 1 },
      ],
    };
    const sources = [source("support", "early", ["a", "b", "c"]), source("support", "late", ["b", "c", "d"])];
    const frequency = findingHistoryFrequency(sources, new Map([["support", shared]]));
    expect(frequency).toMatchObject({ affected: 4, total: 4 });
    expect(day(frequency, "2026-10-01")).toEqual({ day: "2026-10-01", affected: 4, unaffected: 0 });
  });

  it("reports no rate until every investigation's history is known", () => {
    const sources = [source("support", "early", ["a", "b"]), source("unloaded", "early", ["c"])];
    expect(findingHistoryFrequency(sources, histories)).toEqual({ affected: 3, total: null, days: [] });
  });

  it("reports no rate for imported evidence or when none of the cited traces were investigated", () => {
    const imported = source("support", "early", ["a", "outside"], [`agent-${"a".repeat(64)}`]);
    expect(findingHistoryFrequency([imported], histories)).toEqual({ affected: 2, total: null, days: [] });
    expect(findingHistoryFrequency([source("support", "unseen", ["x"])], histories)).toEqual({
      affected: 1,
      total: null,
      days: [],
    });
    expect(
      findingHistoryFrequency(
        [source("empty", "early", ["x"])],
        new Map([["empty", recordedHistory({ jobs: [], findings: [] })]]),
      ),
    ).toEqual({ affected: 1, total: null, days: [] });
  });
});

describe("recordedHistory", () => {
  it("counts each trace of the completed runs once and only the cited traces that were investigated", () => {
    const job = (status: Job["status"], executions: Sample["executions"]) =>
      ({ status, sample: { eligible: executions.length, selected: executions.length, executions } }) as Job;
    const jobs = [
      job("completed", [run("a", "2026-10-01T09:00:00Z"), run("b", "2026-10-01T23:00:00Z"), run("c", "bad")]),
      job("completed", [run("a", "2026-10-01T09:00:00Z"), run("d", "2026-10-02T00:00:00Z")]),
      job("failed", [run("e", "2026-10-02T00:00:00Z")]),
    ];
    const findings = [
      { id: "early", occurrences: ["a", "a", "c", "e", "outside"] },
      { id: "late", occurrences: ["a", "d"] },
      { id: "unseen", occurrences: ["outside"] },
    ] as Finding[];
    expect(recordedHistory({ jobs, findings })).toEqual({
      investigated: [
        { day: "", traces: 1 },
        { day: "2026-10-01", traces: 2 },
        { day: "2026-10-02", traces: 1 },
      ],
      affected: [
        { finding_ids: ["early"], day: "", traces: 1 },
        { finding_ids: ["early", "late"], day: "2026-10-01", traces: 1 },
        { finding_ids: ["late"], day: "2026-10-02", traces: 1 },
      ],
    });
  });
});
