import { describe, expect, it } from "vitest";
import { diffConfig, readConfig } from "./agentConfig";
import { initialDraft, parseDraft, promptWarnings, toDraft } from "./agentConfigDraft";

describe("agent configuration", () => {
  it("diffs model, params, prompt contents and variable schemas", () => {
    const before = readConfig("small", '{"temperature":0.2}', '{"system":{"template":"Hello {{name}}","variables":{"name":{"type":"str"}}}}');
    const after = readConfig("large", '{"temperature":0.5}', '{"system":{"template":"Greet {{name}}","variables":{"name":{"type":"enum","values":["Pat"]}}}}');
    expect(diffConfig(before, after)).toEqual([
      { field: "model", before: "small", after: "large" },
      { field: "params.temperature", before: "0.2", after: "0.5" },
      { field: "prompts.system.template", before: "Hello {{name}}", after: "Greet {{name}}" },
      { field: "prompts.system.variables.name.type", before: "str", after: "enum" },
      { field: "prompts.system.variables.name.values", before: undefined, after: '[\n  "Pat"\n]' },
    ]);
  });

  it("rejects a parameter that is not typed correctly", () => {
    expect(() => readConfig("model", '{"temperature":"0.2"}', "{}")).toThrow(/expected number/i);
  });

  it("round-trips structured parameters, enum values and the output schema", () => {
    const config = readConfig("model", '{"temperature":0,"tools":[{"type":"function"}]}',
      '{"system":{"template":"Offer {{ tier }}","variables":{"tier":{"type":"enum","values":["gold","standard"]}},"output_schema":{"type":"object"}}}');
    expect(parseDraft(toDraft(config))).toEqual(config);
  });

  it("identifies undeclared and unused variables before save", () => {
    const prompt = { ...initialDraft.prompts[0], template: "{{first}} {{first}}", variables: [{ name: "second", type: "str" as const, values: "" }] };
    expect(promptWarnings(prompt)).toEqual(["Undeclared variable: first", "Unused variable: second"]);
    expect(() => parseDraft({ ...initialDraft, prompts: [prompt] })).toThrow("system: Undeclared variable: first");
  });
});
