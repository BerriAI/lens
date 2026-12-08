import type { Metrics } from "./types";

export const tiers = ["SIMPLE", "MEDIUM", "COMPLEX", "REASONING"] as const;
export type Tier = (typeof tiers)[number];
export const tierLabels: Record<Tier, string> = { SIMPLE: "Low", MEDIUM: "Medium", COMPLEX: "High", REASONING: "Very high" };
// LiteLLM's "latest" aliases: the gateway resolves each one to the newest model of that family.
// One model per difficulty level, all in one family, so a conversation changes model rarely.
export const families: Record<string, { label: string; models: Record<Tier, string> }> = {
  anthropic: {
    label: "Anthropic",
    models: { SIMPLE: "anthropic/claude-haiku-latest", MEDIUM: "anthropic/claude-sonnet-latest", COMPLEX: "anthropic/claude-opus-latest", REASONING: "anthropic/claude-fable-latest" },
  },
  openai: {
    label: "OpenAI",
    models: { SIMPLE: "openai/gpt-luna-latest", MEDIUM: "openai/gpt-terra-latest", COMPLEX: "openai/gpt-sol-latest", REASONING: "openai/gpt-astra-latest" },
  },
  gemini: {
    label: "Gemini",
    models: { SIMPLE: "gemini/gemini-flash-lite-latest", MEDIUM: "gemini/gemini-flash-latest", COMPLEX: "gemini/gemini-pro-latest", REASONING: "gemini/gemini-pro-latest" },
  },
};

export const averageDifficulty = (m: Pick<Metrics, "difficulty" | "rated">) => (m.rated ? (m.difficulty ?? 0) / m.rated : null);
export const difficultyTier = (average: number): Tier =>
  average < 2 ? "SIMPLE" : average < 3 ? "MEDIUM" : average < 4 ? "COMPLEX" : "REASONING";
export const difficultyText = (average: number | null) =>
  average === null ? "—" : `${average.toFixed(1)} · ${tierLabels[difficultyTier(average)]}`;

export interface RouteRow {
  work: string;
  average: number;
  sessions: number;
  spend: number;
  input: number;
  output: number;
  cached: number;
}
// Dollars per million tokens as [input, output, cached input], from LiteLLM's model cost map. The live export reads them from the gateway.
const prices: Record<string, [number, number, number]> = {
  "anthropic/claude-haiku-latest": [0.1, 0.5, 0.01],
  "anthropic/claude-sonnet-latest": [2, 10, 0.1],
  "anthropic/claude-opus-latest": [4, 20, 0.2],
  "anthropic/claude-fable-latest": [8, 40, 0.2],
  "openai/gpt-luna-latest": [0.1, 0.5, 0.01],
  "openai/gpt-terra-latest": [1, 5, 0.05],
  "openai/gpt-sol-latest": [2, 10, 0.1],
  "openai/gpt-astra-latest": [8, 40, 0.4],
  "gemini/gemini-flash-lite-latest": [0.3, 2.5, 0.03],
  "gemini/gemini-flash-latest": [0.75, 3.75, 0.075],
  "gemini/gemini-pro-latest": [2, 12, 0.2],
};
// Share of the rows' actual spend saved had each work type run on its routed model; null without spend.
export function expectedSavings(rows: RouteRow[], model: (row: RouteRow) => string) {
  const spend = rows.reduce((sum, row) => sum + row.spend, 0);
  const routed = rows.reduce((sum, row) => {
    const [input, output, cached] = prices[model(row)];
    return sum + ((row.input - row.cached) * input + row.output * output + row.cached * cached) / 1e6;
  }, 0);
  return spend > 0 ? 1 - routed / spend : null;
}
const tierName = (work: string) => work.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

export function autorouterModel(name: string, rows: RouteRow[], family: string, overrides: Record<string, string>, decisionModel: string, scope: string) {
  const models = families[family].models;
  const pick = (row: RouteRow) => overrides[row.work] ?? models[difficultyTier(row.average)];
  const weighted = rows.reduce((sum, row) => sum + row.average * row.sessions, 0) / Math.max(1, rows.reduce((sum, row) => sum + row.sessions, 0));
  const fallback = models[difficultyTier(weighted)];
  return {
    model_name: name,
    litellm_params: {
      model: "auto_router/complexity_router",
      complexity_router_default_model: fallback,
      complexity_router_config: {
        classifier_type: "oss_classifier",
        opensource_classifier_config: { deployment_name: decisionModel },
        classification_mode: "user_turn",
        classification_prompt: "Choose the work type that best describes the request.",
        tier_definitions: [
          ...rows.map((row) => ({
            name: tierName(row.work),
            description: `${row.work}. Average difficulty ${row.average.toFixed(1)} of 5 across ${row.sessions} sessions.`,
          })),
          { name: "other", description: "Work that fits none of the listed types." },
        ],
        tiers: { ...Object.fromEntries(rows.map((row) => [tierName(row.work), pick(row)])), other: fallback },
        fallback_tier: "other",
      },
    },
    model_info: scope.startsWith("team:") ? { team_id: scope.slice(5) } : {},
  };
}
