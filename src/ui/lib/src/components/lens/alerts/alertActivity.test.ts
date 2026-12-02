import { describe, expect, it } from "vitest";
import type { SignalOverview } from "../model/types";
import { alertActivity, alertAnswer, HOUR_MS } from "./alertActivity";

const since = new Date("2026-01-01T00:00:00Z").getTime();
const timeout = { signal_id: "timeout", name: "Timeout", score: 0.9 };
const refusal = { signal_id: "refusal", name: "Refusal", score: 0.8 };
const overview = (matches: SignalOverview["matches"]): SignalOverview => ({
  since: new Date(since).toISOString(),
  evaluated: 10,
  failed: 0,
  partial: 0,
  limit: 500,
  truncated: false,
  matches,
});

describe("alert activity", () => {
  it("renders typed alert answers instead of their confidence percentages", () => {
    expect(
      alertAnswer({
        ...timeout,
        answer: { type: "choice", choice: "wrong tool", confidence: 0.9 },
      }),
    ).toBe("wrong tool");
    const levels = ["nothing usable", "started", "partly done", "mostly done", "fully done"];
    const flag = {
      signal_id: "completion",
      name: "Completeness",
      score: 0.8,
      answer: {
        type: "score" as const,
        score: 3.2,
        confidence: 0.8,
        probabilities: [0, 0, 0, 0.8, 0.2],
      },
    };
    expect(
      alertAnswer(flag, {
        signals: [
          {
            id: flag.signal_id,
            name: flag.name,
            question: "How complete?",
            answer: { type: "score", levels },
          },
        ],
      }),
    ).toBe("3.2 / 4 · mostly done");
    expect(alertAnswer(flag)).toBe("3.2 / 4");
    expect(alertAnswer(timeout)).toBeUndefined();
  });
  it("keeps separate rules of the same kind distinct in filters and counts", () => {
    const rule = {
      kind: "run_duration" as const,
      trace_id: "same-run",
      trace_ref: "scope",
      span_id: "latest",
      detected_at: new Date(since + 1_000).toISOString(),
      duration_ms: 1_300_000,
    };
    const activity = alertActivity(overview([]), {
      since: new Date(since).toISOString(),
      limit: 500,
      truncated: false,
      matches: [
        { ...rule, rule_id: "short", threshold_minutes: 5 },
        { ...rule, rule_id: "long", threshold_minutes: 20 },
      ],
    });
    expect(activity.signals.map(({ id, name, count }) => ({ id, name, count }))).toEqual([
      { id: "rule:short", name: "Run exceeds 5 min", count: 1 },
      { id: "rule:long", name: "Run exceeds 20 min", count: 1 },
    ]);
    expect(activity.traces).toBe(1);
  });
  it("plots new rule alerts when the signal overview was fetched earlier", () => {
    const activity = alertActivity(overview([]), {
      since: new Date(since + 60_000).toISOString(),
      limit: 500,
      truncated: false,
      matches: [
        {
          rule_id: "errors",
          kind: "model_error",
          trace_id: "new-run",
          span_id: "failed-call",
          detected_at: new Date(since + 24 * HOUR_MS + 30_000).toISOString(),
        },
      ],
    });
    expect(activity.buckets.at(-1)?.count).toBe(1);
    expect(activity.unplotted).toBe(0);
  });
  it("combines rules and model signals chronologically without merging tenant identities", () => {
    const activity = alertActivity(
      overview([
        {
          trace_id: "same",
          trace_ref: "a",
          status: "classified",
          classified_at: new Date(since + 1000).toISOString(),
          flags: [timeout],
        },
      ]),
      {
        since: new Date(since).toISOString(),
        limit: 500,
        truncated: false,
        matches: [
          {
            rule_id: "duration",
            kind: "run_duration",
            trace_id: "same",
            trace_ref: "b",
            span_id: "latest",
            detected_at: new Date(since + 2000).toISOString(),
            duration_ms: 420_000,
            threshold_minutes: 5,
          },
        ],
      },
    );
    expect(activity.hits.map(({ flag }) => flag.name)).toEqual(["Run exceeds 5 min", "Timeout"]);
    expect(activity.hits[0].rule?.duration_ms).toBe(420_000);
    expect(activity.hits[0].flag.evidence?.span_id).toBe("latest");
    expect(activity.traces).toBe(2);
    expect(activity.buckets[0].count).toBe(2);
  });
  it("counts alerts separately from traces and assigns hourly boundaries without double counting", () => {
    const activity = alertActivity(
      overview([
        {
          trace_id: "a",
          status: "classified",
          classified_at: new Date(since + HOUR_MS - 1).toISOString(),
          flags: [timeout, refusal],
        },
        {
          trace_id: "b",
          status: "classified",
          classified_at: new Date(since + HOUR_MS).toISOString(),
          flags: [timeout],
        },
        { trace_id: "missing", status: "classified", flags: [refusal] },
        {
          trace_id: "before",
          status: "classified",
          classified_at: new Date(since - 1).toISOString(),
          flags: [timeout],
        },
        {
          trace_id: "after",
          status: "classified",
          classified_at: new Date(since + 24 * HOUR_MS).toISOString(),
          flags: [timeout],
        },
      ]),
    );
    expect(activity.hits).toHaveLength(6);
    expect(activity.traces).toBe(5);
    expect(activity.signals.map(({ id, count }) => ({ id, count }))).toEqual([
      { id: "timeout", count: 4 },
      { id: "refusal", count: 2 },
    ]);
    expect(activity.buckets[0].count).toBe(2);
    expect(activity.buckets[1].count).toBe(1);
    expect(activity.buckets.slice(2).every((bucket) => bucket.count === 0)).toBe(true);
    expect(activity.unplotted).toBe(3);
    expect(activity.buckets.reduce((total, bucket) => total + bucket.count, activity.unplotted)).toBe(
      activity.hits.length,
    );
    expect(
      activity.buckets.every(
        (bucket) => bucket.signals.reduce((total, signal) => total + signal.count, 0) === bucket.count,
      ),
    ).toBe(true);
  });

  it("keeps traces with the same ID in different projects separate and ignores unflagged traces", () => {
    const activity = alertActivity(
      overview([
        {
          trace_id: "same",
          trace_ref: "one",
          status: "classified",
          flags: [timeout, refusal],
        },
        {
          trace_id: "same",
          trace_ref: "two",
          status: "classified",
          flags: [timeout],
        },
        { trace_id: "no-alert", status: "classified", flags: [] },
      ]),
    );
    expect(activity.traces).toBe(2);
    expect(activity.hits).toHaveLength(3);
    const empty = alertActivity(overview([]));
    expect(empty.signals).toEqual([]);
    expect(empty.unplotted).toBe(0);
    expect(empty.buckets.every((bucket) => bucket.count === 0)).toBe(true);
  });
});
