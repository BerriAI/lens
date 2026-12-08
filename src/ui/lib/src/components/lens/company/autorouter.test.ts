import { expect, it } from "vitest";
import { autorouterModel, averageDifficulty, difficultyText, difficultyTier, expectedSavings, families, routedRows, servedModel } from "./autorouter";

it.each([[1.4, "SIMPLE"], [2, "MEDIUM"], [3.9, "COMPLEX"], [4, "REASONING"]] as const)("maps difficulty %s to %s", (average, tier) => {
  expect(difficultyTier(average)).toBe(tier);
});

const usage = { spend: 10, input: 1_000_000, output: 100_000, cached: 0 };

it("averages only rated sessions", () => {
  expect(averageDifficulty({ difficulty: 9, rated: 2 })).toBe(4.5);
  expect(averageDifficulty({})).toBeNull();
  expect(difficultyText(4.5)).toBe("4.5 · Very high");
});

const anthropic = (average: number) => families.anthropic.models[difficultyTier(average)];

it("exports each work type as a classifier option with the model for its difficulty", () => {
  const rows = [{ work: "Debugging", average: 4.3, sessions: 10, ...usage }, { work: "Testing & evaluation", average: 1.5, sessions: 10, ...usage }];
  const model = autorouterModel({
    name: "lens-engineering",
    rows,
    pick: (average, work) => (work === "Testing & evaluation" ? "anthropic/claude-sonnet-latest" : anthropic(average)),
    decisionModel: "jev",
    team: "Engineering",
  });
  const config = model.litellm_params.complexity_router_config;
  expect(config.tiers).toEqual({ debugging: "anthropic/claude-fable-latest", testing_evaluation: "anthropic/claude-sonnet-latest", other: "anthropic/claude-sonnet-latest" });
  expect(config.tier_definitions.map((tier) => tier.name)).toEqual(["debugging", "testing_evaluation", "other"]);
  expect(config.classification_mode).toBe("user_turn");
  expect(config).not.toHaveProperty("session_affinity");
  expect(model.model_info).toEqual({ team_id: "Engineering" });
});

it("gives work types that slug alike, or to the fallback's name, distinct options", () => {
  const rows = ["Q&A", "Q & A", "Other!", "数据"].map((work) => ({ work, average: 2, sessions: 1, ...usage }));
  const config = autorouterModel({ name: "r", rows, pick: anthropic, decisionModel: "jev" }).litellm_params.complexity_router_config;
  expect(Object.keys(config.tiers)).toEqual(["q_a", "q_a_2", "other_2", "work", "other"]);
  expect(config.tier_definitions.map((tier) => tier.name)).toEqual(Object.keys(config.tiers));
});

it("falls back to the most used work type's model when the gateway lacks the average one", () => {
  const rows = [{ work: "Debugging", average: 4.3, sessions: 2, ...usage }, { work: "Summarization", average: 1.2, sessions: 9, ...usage }];
  const model = autorouterModel({ name: "r", rows, pick: (_, work) => (work ? `picked-${work}` : ""), decisionModel: "jev" });
  expect(model.litellm_params.complexity_router_default_model).toBe("picked-Summarization");
  expect(model.litellm_params.complexity_router_config.tiers.other).toBe("picked-Summarization");
});

it("creates an organization router without a team owner", () => {
  expect(autorouterModel({ name: "lens-org", rows: [], pick: anthropic, decisionModel: "jev" }).model_info).toEqual({});
});

it.each(Object.keys(families))("keeps every %s model inside the family", (family) => {
  expect(Object.values(families[family].models).every((model) => model.startsWith(`${family}/`))).toBe(true);
});

it.each([
  { served: ["anthropic/claude-haiku-latest", "claude-haiku-latest"], expected: "anthropic/claude-haiku-latest" },
  { served: ["claude-haiku-latest"], expected: "claude-haiku-latest" },
  { served: ["gpt-luna-latest"], expected: undefined },
])("routes a family alias to the group the gateway serves it under: $served", ({ served, expected }) => {
  expect(servedModel("anthropic/claude-haiku-latest", new Map(served.map((name) => [name, null])))).toBe(expected);
});

it("keeps the most used work types when the gateway caps the options", () => {
  const rows = [3, 9, 5].map((sessions) => ({ work: `w${sessions}`, average: 2, sessions, ...usage }));
  expect(routedRows(rows, 2).map((row) => row.work)).toEqual(["w9", "w5"]);
  expect(routedRows(rows, 3)).toBe(rows);
  expect(routedRows(rows)).toBe(rows);
});

it("reports the share of actual spend the routed models would have saved", () => {
  const rows = [{ work: "Summarization", average: 1.4, sessions: 10, ...usage }, { work: "Debugging", average: 4.4, sessions: 10, ...usage, cached: 500_000 }];
  const routed = (row: { work: string }) => (row.work === "Debugging" ? "strong" : "small");
  const prices = new Map([["small", { input: 0.1e-6, output: 0.5e-6, cached: 0.01e-6 }], ["strong", { input: 8e-6, output: 40e-6, cached: 0.2e-6 }]]);
  // Summarization: 1M x $0.1 + 0.1M x $0.5 = $0.15. Debugging: 0.5M x $8 + 0.1M x $40 + 0.5M x $0.2 = $8.10. $8.25 of $20.
  expect(expectedSavings(rows, routed, prices)).toBeCloseTo(1 - 8.25 / 20);
  expect(expectedSavings([], routed, prices)).toBeNull();
  expect(expectedSavings(rows, routed, new Map([["small", prices.get("small")!], ["strong", null]]))).toBeNull();
});
