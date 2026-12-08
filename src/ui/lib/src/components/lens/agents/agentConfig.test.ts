import { describe, expect, it } from "vitest";
import { diffConfig, readConfig } from "./agentConfig";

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
});
