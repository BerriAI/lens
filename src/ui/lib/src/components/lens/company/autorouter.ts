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
export type ModelPrice = { input: number; output: number; cached: number };
// Dollars per million tokens as [input, output, cached input] for the demo workspace. A live export reads prices from the gateway.
const demoPrices: Record<string, [number, number, number]> = {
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
export const demoModels: ReadonlyMap<string, ModelPrice> = new Map(
  Object.entries(demoPrices).map(([model, [input, output, cached]]) => [model, { input: input / 1e6, output: output / 1e6, cached: cached / 1e6 }]),
);
// The model group this gateway serves a family alias under: the alias itself, or its name without the provider prefix.
export const servedModel = (alias: string, served: ReadonlyMap<string, unknown>) =>
  [alias, alias.slice(alias.indexOf("/") + 1)].find((name) => served.has(name));
// Share of the rows' actual spend saved had each work type run on its routed model; null without spend or a price for every routed model.
export function expectedSavings(rows: RouteRow[], model: (row: RouteRow) => string | undefined, prices: ReadonlyMap<string, ModelPrice | null>) {
  const spend = rows.reduce((sum, row) => sum + row.spend, 0);
  const costs = rows.map((row) => {
    const price = prices.get(model(row) ?? "");
    return price ? (row.input - row.cached) * price.input + row.output * price.output + row.cached * price.cached : null;
  });
  if (spend <= 0 || costs.some((routed) => routed === null)) return null;
  return 1 - costs.reduce<number>((sum, routed) => sum + (routed ?? 0), 0) / spend;
}
// One distinct option name per work type; "other" is taken by the fallback option.
const tierNames = (works: string[]) => {
  const taken = new Set(["other"]);
  return works.map((work) => {
    const base = work.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "work";
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
    taken.add(name);
    return name;
  });
};
const weightedAverage = (rows: RouteRow[]) =>
  rows.reduce((sum, row) => sum + row.average * row.sessions, 0) / Math.max(1, rows.reduce((sum, row) => sum + row.sessions, 0));
// Work types that get their own option when the gateway allows `limit` of them: the most used ones. The rest route as "other".
export const routedRows = (rows: RouteRow[], limit?: number) =>
  limit === undefined || rows.length <= limit ? rows : [...rows].sort((a, b) => b.sessions - a.sessions).slice(0, limit);

export function autorouterModel({ name, rows, pick, decisionModel, team }: {
  name: string;
  rows: RouteRow[];
  pick: (average: number, work?: string) => string;
  decisionModel: string;
  team?: string;
}) {
  // Work outside the listed types runs on the model for the average difficulty, or on the most used type's model when the gateway lacks that one.
  const top = routedRows(rows, 1)[0];
  const fallback = pick(weightedAverage(rows)) || (top ? pick(top.average, top.work) : "");
  const names = tierNames(rows.map((row) => row.work));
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
          ...rows.map((row, i) => ({
            name: names[i],
            description: `${row.work}. Average difficulty ${row.average.toFixed(1)} of 5.`,
          })),
          { name: "other", description: "Work that fits none of the listed types." },
        ],
        tiers: { ...Object.fromEntries(rows.map((row, i) => [names[i], pick(row.average, row.work)])), other: fallback },
        fallback_tier: "other",
      },
    },
    model_info: team ? { team_id: team } : {},
  };
}
