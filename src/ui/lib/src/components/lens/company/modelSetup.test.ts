import { describe, expect, it } from "vitest";
import { defaultConfig } from "./types";
import { missingModels, recommendedModel, type ModelRole } from "./modelSetup";

describe("gateway model roles", () => {
  it.each<[ModelRole, string[], string]>([
    [
      "efficient_model",
      ["claude-haiku-5", "openai/gpt-7.2-luna", "openai/gpt-7.10-luna"],
      "openai/gpt-7.10-luna",
    ],
    [
      "smart_model",
      ["gpt-7-luna", "claude-opus-6", "gpt-7-astra"],
      "gpt-7-astra",
    ],
    ["smart_model", ["gpt-7.2-astra", "gpt-7.2-astra-law"], "gpt-7.2-astra"],
    ["efficient_model", ["claude-opus-6", "claude-haiku-6"], "claude-haiku-6"],
    [
      "model",
      ["typesafe/jev-1.12", "typesafe/jev-latest"],
      "typesafe/jev-latest",
    ],
    [
      "model",
      [
        "gemini/gemini-decision-2",
        "openai/gpt-7-luna-decisions",
        "typesafe/jev-latest",
      ],
      "openai/gpt-7-luna-decisions",
    ],
    [
      "embedding_model",
      ["text-embedding-3-small", "text-embedding-3-large"],
      "text-embedding-3-large",
    ],
    ["smart_model", ["arbitrary-alias", "another-alias"], ""],
    ["efficient_model", ["workspace-chat"], "workspace-chat"],
    ["smart_model", ["workspace-chat"], "workspace-chat"],
  ])("recommends an available %s", (role, available, expected) => {
    expect(recommendedModel(role, available)).toBe(expected);
  });

  it("keeps an existing decision selection and identifies only the missing or unavailable roles", () => {
    const config = {
      ...defaultConfig,
      model: "judge",
      efficient_model: "fast",
      smart_model: "removed",
    };
    expect(
      missingModels(config, {
        chat: ["fast"],
        decision: ["judge"],
        embedding: ["vector"],
      }).map((role) => role.key),
    ).toEqual(["embedding_model", "smart_model"]);
  });

  it.each(["loading", "failed"] as const)("keeps saved roles usable while discovery is %s", (status) => {
    const models = { status, decision: [], chat: [], embedding: [] };
    const saved = { ...defaultConfig, model: "judge", efficient_model: "fast", smart_model: "author", embedding_model: "vectors" };
    expect(missingModels(saved, models)).toEqual([]);
    expect(missingModels({ ...saved, embedding_model: "" }, models).map(role => role.key)).toEqual(["embedding_model"]);
  });
});
