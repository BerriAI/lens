import { describe, expect, it } from "vitest";
import { configError, diffLines, variables, withLabel, withVersion, type Prompt } from "./prompts";

const prompt: Prompt = {
  name: "triage",
  tags: [],
  versions: [
    { version: 1, body: { type: "text", text: "Hi {{name}}" }, config: "", labels: ["production"], message: "", author: "a", created: 1, traces: 0 },
    { version: 2, body: { type: "text", text: "Hello {{name}}" }, config: "", labels: ["latest"], message: "", author: "a", created: 2, traces: 0 },
  ],
};

describe("prompts", () => {
  it("lists each variable once across chat messages", () => {
    expect(
      variables({
        type: "chat",
        messages: [
          { role: "system", content: "You help {{ customer }} in {{locale}}" },
          { role: "user", content: "{{question}} for {{customer}}" },
        ],
      }),
    ).toEqual(["customer", "locale", "question"]);
  });

  it("moves a label so only one version holds it", () => {
    const moved = withLabel(prompt, 2, "production", true);
    expect(moved.versions.map(({ labels }) => labels)).toEqual([[], ["latest", "production"]]);
  });

  it("appends a version that takes latest and, when asked, production", () => {
    const next = withVersion(prompt, { body: { type: "text", text: "Hey" }, config: "{}", message: "shorter", production: true }, "me", 9);
    expect(next.versions.map(({ version, labels }) => [version, labels])).toEqual([
      [1, []],
      [2, []],
      [3, ["latest", "production"]],
    ]);
  });

  it("marks changed lines and keeps shared ones", () => {
    expect(diffLines("a\nb\nc", "a\nx\nc")).toEqual([
      { kind: "same", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "added", text: "x" },
      { kind: "same", text: "c" },
    ]);
  });

  it("accepts only JSON objects as config", () => {
    expect([configError(""), configError('{"model":"m"}'), configError("[1]"), configError("{")]).toEqual([
      null,
      null,
      "Config must be a JSON object",
      "Config must be valid JSON",
    ]);
  });
});
