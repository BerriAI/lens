import type { Metrics } from "./types";

export const tiers = ["SIMPLE", "MEDIUM", "COMPLEX", "REASONING"] as const;
export type Tier = (typeof tiers)[number];
export const tierLabels: Record<Tier, string> = { SIMPLE: "Low", MEDIUM: "Medium", COMPLEX: "High", REASONING: "Very high" };
// Mirrors the Auto Router family templates the gateway ships.
export const families: Record<string, { label: string; models: Record<Tier, string> }> = {
  anthropic: {
    label: "Anthropic",
    models: { SIMPLE: "claude-haiku-4-5", MEDIUM: "claude-sonnet-5", COMPLEX: "claude-opus-5-5", REASONING: "claude-fable-5-1" },
  },
  openai: {
    label: "OpenAI",
    models: { SIMPLE: "gpt-6-luna", MEDIUM: "gpt-5.6-terra", COMPLEX: "gpt-6-sol", REASONING: "gpt-6-astra" },
  },
  gemini: {
    label: "Gemini",
    models: { SIMPLE: "gemini-3.5-flash-lite", MEDIUM: "gemini-3.8-flash", COMPLEX: "gemini-3.8-flash", REASONING: "gemini-3.1-pro-preview" },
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
