import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../../../../lib/http/client";
import { evaluate, runTuning, type Definition, type Example } from "./tuning";

const signal: Definition = {
  id: "purchase_intent",
  name: "Purchase intent",
  model: "judge",
  question: "Does the user ask to buy?",
  answer: { type: "yes_no" },
  surface: "alerts",
};
const examples: Example[] = ["Yes", "No"].map((label, i) => ({
  label,
  trace_ref: String(i),
  trace_id: String(i),
}));
describe("signal tuning", () => {
  it("uses an inclusive legal cutoff when only the upper limit separates examples", () => {
    const result = evaluate(signal, examples, [{ score: 0.95 }, { score: 0.949 }], 0.8);
    expect(result.correct).toBe(2);
    expect(result.threshold).toBeGreaterThan(0.949);
    expect(result.threshold).toBeLessThanOrEqual(0.95);
  });
  it("keeps the best of three attempts, always rescoring previous successes", async () => {
    const write = vi
      .fn()
      .mockResolvedValueOnce({ question: "first" })
      .mockResolvedValueOnce({ question: "second" })
      .mockResolvedValueOnce({ question: "third" });
    const sample = [
      ...examples,
      { ...examples[0], trace_ref: "2", trace_id: "2" },
      { ...examples[1], trace_ref: "3", trace_id: "3" },
    ];
    const score = vi.fn(async (d: Definition, e: Example) => ({
      score: (d.question === "second" ? [0.9, 0.8, 0.7, 0.2] : [0.1, 0.99, 0.1, 0.99])[Number(e.trace_id)],
    }));
    const result = await runTuning(
      { write, score },
      signal,
      sample,
      0.8,
      new AbortController().signal,
      () => {},
    );
    expect(write).toHaveBeenCalledTimes(3);
    expect(score).toHaveBeenCalledTimes(12);
    expect(result.correct).toBe(3);
    expect(result.question).toBe("second");
    expect(write.mock.calls[1][2]).toEqual(
      expect.arrayContaining([expect.objectContaining({ correct: false })]),
    );
  });
  it("checks exact choices and unrounded alert bounds for ordered scores", () => {
    const labels = ["Low", "High"];
    const typed = examples.map((e, i) => ({ ...e, label: labels[i] }));
    expect(
      evaluate(
        { ...signal, answer: { type: "choice", options: labels, alert_on: ["High"] } },
        typed,
        [{ choice: "High" }, { choice: "High" }],
        0.8,
      ).correct,
    ).toBe(1);
    const scored = evaluate(
      { ...signal, answer: { type: "score", levels: labels, alert_on: { min: 1 } } },
      typed,
      [{ score: 0.1 }, { score: 0.9 }],
      0.8,
    );
    expect(scored.results[1]).toMatchObject({
      correct: false,
      prediction: expect.stringContaining("alert differs"),
    });
  });
  it("keeps a throttled judge retryable without rewriting the question", async () => {
    const limit = new ApiError("Decision model rate limit reached", 429, null);
    const api = {
      write: vi.fn().mockResolvedValue({ question: signal.question }),
      score: vi.fn().mockRejectedValue(limit),
    };
    await expect(runTuning(api, signal, examples, 0.8, new AbortController().signal, () => {})).rejects.toBe(limit);
    expect(api.write).toHaveBeenCalledOnce();
  });

  it("keeps labels for retry when the judge returns no usable scores", async () => {
    const api = {
      write: vi.fn().mockResolvedValue({ question: signal.question }),
      score: vi.fn().mockResolvedValue({ partial: true }),
    };
    await expect(runTuning(api, signal, examples, 0.8, new AbortController().signal, () => {})).rejects.toThrow(
      "Your labels are kept",
    );
    expect(api.write).toHaveBeenCalledOnce();
  });

  it("keeps the learned cutoff fixed on fresh traffic and never calls the writer", async () => {
    const api = {
      write: vi.fn(),
      score: vi.fn().mockResolvedValueOnce({ score: 0.6 }).mockResolvedValueOnce({ partial: true }),
    };
    const result = await runTuning(api, signal, examples, 0.8, new AbortController().signal, () => {}, true);
    expect(api.write).not.toHaveBeenCalled();
    expect(result.threshold).toBe(0.8);
    expect(result.correct).toBe(0);
    expect(result.results[1].verified).toBe(false);
  });
});
