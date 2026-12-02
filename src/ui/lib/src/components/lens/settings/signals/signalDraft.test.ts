import { describe, expect, it } from "vitest";

import { SIGNAL_LIBRARY } from "../../model/signals";
import { configFrom, draftFrom, draftProblems, newRow, signalIds, type DraftAnswer } from "./signalDraft";

const saved = {
  model: "jev",
  threshold: 0.5,
  signals: [
    {
      id: "user_frustration",
      name: "User frustration",
      question: "Is the user frustrated?",
    },
  ],
};

describe("signal drafts", () => {
  it("trims choice labels and keeps alert selections on the edited labels", () => {
    const draft = draftFrom(saved);
    const row = {
      ...draft.rows[0],
      thresholdPercent: 80,
      answer: {
        type: "choice" as const,
        options: [
          { label: " A ", alert: true },
          { label: "B", alert: false },
        ],
      },
    };
    const next = { ...draft, rows: [row] };
    expect(draftProblems(next).any).toBe(false);
    expect(configFrom(next).signals).toEqual([
      {
        ...saved.signals[0],
        answer: { type: "choice", options: ["A", "B"], alert_on: ["A"] },
      },
    ]);
  });

  it.each<[DraftAnswer, string]>([
    [{ type: "choice", options: [] }, "Use 2 to 20 options"],
    [
      {
        type: "choice",
        options: Array.from({ length: 21 }, (_, index) => ({
          label: String(index),
          alert: false,
        })),
      },
      "Use 2 to 20 options",
    ],
    [
      {
        type: "score",
        levels: Array.from({ length: 11 }, (_, index) => String(index)),
      },
      "Use 2 to 10 levels",
    ],
    [{ type: "score", levels: ["A", " A "] }, "Use unique labels of 1 to 80 characters"],
    [{ type: "score", levels: ["A", " "] }, "Use unique labels of 1 to 80 characters"],
    [{ type: "score", levels: ["A", "界".repeat(81)] }, "Use unique labels of 1 to 80 characters"],
    [{ type: "score", levels: ["A", "B"], min: 1, max: 0 }, "Use an ordered range from 0 to 1"],
    [{ type: "score", levels: ["A", "B"], max: 1.5 }, "Use an ordered range from 0 to 1"],
  ])("rejects invalid typed answers: %j", (answer, message) => {
    const draft = draftFrom(saved);
    expect(
      draftProblems({
        ...draft,
        rows: [{ ...draft.rows[0], answer }],
      }).rows.get("user_frustration")?.answer,
    ).toBe(message);
  });
  it("preserves signal counts and text beyond the former limits", () => {
    const config = {
      model: "jev",
      threshold: 0.5,
      signals: Array.from({ length: 21 }, (_, index) => ({
        id: `signal_${index}`,
        name: `${index}${"n".repeat(61)}`,
        question: "q".repeat(501),
      })),
    };
    const draft = draftFrom(config);
    expect(draftProblems(draft).any).toBe(false);
    expect(configFrom(draft)).toEqual(config);
  });

  it("round-trips a saved config unchanged", () => {
    expect(configFrom(draftFrom(saved))).toEqual(saved);
  });

  it("round-trips an override and validates its threshold independently of the default", () => {
    const customized = {
      ...saved,
      signals: [{ ...saved.signals[0], model: "judge", threshold: 0.645 }],
    };
    const draft = draftFrom(customized);
    expect(configFrom(draft)).toEqual(customized);
    expect(draftProblems(draft).any).toBe(false);
    const invalid = draftProblems({
      ...draft,
      rows: [{ ...draft.rows[0], thresholdPercent: 96 }],
    });
    expect(invalid.threshold).toBeUndefined();
    expect(invalid.any).toBe(true);
    expect(invalid.rows.get("user_frustration")?.threshold).toBe("Use a number from 5 to 95");
  });

  it("preserves off signals and defaults legacy and new signals to applied", () => {
    const config = {
      ...saved,
      signals: [
        ...saved.signals,
        { id: "custom", name: "Custom", question: "Does it match?", enabled: false },
      ],
    };
    const draft = draftFrom(config);

    expect(draft.rows.map((row) => row.enabled)).toEqual([true, false]);
    expect(newRow("new").enabled).toBe(true);
    expect(configFrom(draft)).toEqual(config);
  });

  it("uses the default threshold when the config has no saved value", () => {
    expect(configFrom(draftFrom({ model: "", signals: [] })).threshold).toBe(0.95);
  });

  it("keeps saved IDs on rename and derives unique IDs for new signals", () => {
    const rows = [
      { ...draftFrom(saved).rows[0], name: "Annoyed user" },
      { ...newRow("a"), name: "Repeat request!" },
      { ...newRow("b"), name: "Repeat request?" },
      { ...newRow("c"), name: "2nd try" },
    ];
    expect(signalIds(rows)).toEqual(["user_frustration", "repeat_request", "repeat_request_2", "signal_2nd_try"]);
  });

  it("does not assign a library ID to a new custom question", () => {
    const rows = [{ ...newRow("custom"), name: "Tool failure", question: "Does this custom signal apply?" }];

    expect(signalIds(rows)[0]).not.toBe("tool_failure");
  });

  it("keeps custom and library signals distinct when their names match", () => {
    const toolFailure = SIGNAL_LIBRARY.find((signal) => signal.id === "tool_failure");
    if (!toolFailure) throw new Error("Tool failure is missing from the signal library");
    const customQuestion = "Does this custom signal apply?";
    const draft = {
      model: "jev",
      thresholdPercent: 50,
      rows: [
        { ...newRow("library"), name: toolFailure.name, question: toolFailure.question },
        { ...newRow("custom"), id: toolFailure.id, name: toolFailure.name, question: customQuestion },
      ],
    };

    expect(configFrom(draft).signals).toEqual([
      { id: "tool_failure_2", name: "Tool failure", question: toolFailure.question },
      { id: "tool_failure", name: "Tool failure", question: customQuestion },
    ]);
  });

  it("reports blank, duplicate and out of range fields", () => {
    const draft = {
      model: "",
      thresholdPercent: 99,
      rows: [
        { ...newRow("a"), name: "Loop", question: "Does the agent loop?" },
        { ...newRow("b"), name: " loop ", question: "?" },
        newRow("c"),
      ],
    };
    const problems = draftProblems(draft);
    expect(problems.any).toBe(true);
    expect(problems.threshold).toBe("Use a whole number from 5 to 95");
    expect(problems.rows.get("a")).toBeUndefined();
    expect(problems.rows.get("b")).toEqual({
      name: "Another signal has this name",
      question: "Ask a yes or no question about the run",
    });
    expect(problems.rows.get("c")?.name).toBe("Name the signal");
  });
});
