import { expect, it } from "vitest";
import { autorouterModel, averageDifficulty, difficultyText, difficultyTier } from "./autorouter";

it.each([[1.4, "SIMPLE"], [2, "MEDIUM"], [3.9, "COMPLEX"], [4, "REASONING"]] as const)("maps difficulty %s to %s", (average, tier) => {
  expect(difficultyTier(average)).toBe(tier);
});

it("averages only rated sessions", () => {
  expect(averageDifficulty({ difficulty: 9, rated: 2 })).toBe(4.5);
  expect(averageDifficulty({})).toBeNull();
  expect(difficultyText(4.5)).toBe("4.5 · Very high");
});

it("exports each work type as a classifier option with the model for its difficulty", () => {
  const rows = [{ work: "Debugging", average: 4.3, sessions: 10 }, { work: "Testing & evaluation", average: 1.5, sessions: 10 }];
  const model = autorouterModel("lens-engineering", rows, "anthropic", { "Testing & evaluation": "anthropic/claude-sonnet-latest" }, "jev", "team:Engineering");
  const config = model.litellm_params.complexity_router_config;
  expect(config.tiers).toEqual({ debugging: "anthropic/claude-fable-latest", testing_evaluation: "anthropic/claude-sonnet-latest", other: "anthropic/claude-sonnet-latest" });
  expect(config.tier_definitions.map((tier) => tier.name)).toEqual(["debugging", "testing_evaluation", "other"]);
  expect(model.model_info).toEqual({ team_id: "Engineering" });
});
