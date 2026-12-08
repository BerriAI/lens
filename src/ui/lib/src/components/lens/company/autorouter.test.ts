import { expect, it } from "vitest";
import { autorouterModel, averageDifficulty, difficultyText, difficultyTier, expectedSavings, families } from "./autorouter";

it.each([[1.4, "SIMPLE"], [2, "MEDIUM"], [3.9, "COMPLEX"], [4, "REASONING"]] as const)("maps difficulty %s to %s", (average, tier) => {
  expect(difficultyTier(average)).toBe(tier);
});

const usage = { spend: 10, input: 1_000_000, output: 100_000, cached: 0 };

it("averages only rated sessions", () => {
  expect(averageDifficulty({ difficulty: 9, rated: 2 })).toBe(4.5);
  expect(averageDifficulty({})).toBeNull();
  expect(difficultyText(4.5)).toBe("4.5 · Very high");
});

it("exports each work type as a classifier option with the model for its difficulty", () => {
  const rows = [{ work: "Debugging", average: 4.3, sessions: 10, ...usage }, { work: "Testing & evaluation", average: 1.5, sessions: 10, ...usage }];
  const model = autorouterModel("lens-engineering", rows, "anthropic", { "Testing & evaluation": "anthropic/claude-sonnet-latest" }, "jev", "team:Engineering");
  const config = model.litellm_params.complexity_router_config;
  expect(config.tiers).toEqual({ debugging: "anthropic/claude-fable-latest", testing_evaluation: "anthropic/claude-sonnet-latest", other: "anthropic/claude-sonnet-latest" });
  expect(config.tier_definitions.map((tier) => tier.name)).toEqual(["debugging", "testing_evaluation", "other"]);
  expect(config.classification_mode).toBe("user_turn");
  expect(config).not.toHaveProperty("session_affinity");
  expect(model.model_info).toEqual({ team_id: "Engineering" });
});

it.each(Object.keys(families))("keeps every %s model inside the family", (family) => {
  expect(Object.values(families[family].models).every((model) => model.startsWith(`${family}/`))).toBe(true);
});

it("reports the share of actual spend the routed models would have saved", () => {
  const rows = [{ work: "Summarization", average: 1.4, sessions: 10, ...usage }, { work: "Debugging", average: 4.4, sessions: 10, ...usage, cached: 500_000 }];
  const routed = (row: { work: string }) => (row.work === "Debugging" ? "anthropic/claude-fable-latest" : "anthropic/claude-haiku-latest");
  // Summarization: 1M x $0.1 + 0.1M x $0.5 = $0.15. Debugging: 0.5M x $8 + 0.1M x $40 + 0.5M x $0.2 = $8.10. $8.25 of $20.
  expect(expectedSavings(rows, routed)).toBeCloseTo(1 - 8.25 / 20);
  expect(expectedSavings([], routed)).toBeNull();
});
