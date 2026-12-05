import type { Config, Models } from "./types";

export const modelRoles = [
  {
    key: "embedding_model",
    label: "Embedding model",
    purpose: "Groups similar traces",
    catalog: "embedding",
  },
  {
    key: "model",
    label: "Decision model",
    purpose: "Classifies work and detects signals",
    catalog: "decision",
  },
  {
    key: "efficient_model",
    label: "Efficient model",
    purpose: "Finds repeated instructions",
    catalog: "chat",
  },
  {
    key: "smart_model",
    label: "Smart model",
    purpose: "Writes potential skills",
    catalog: "chat",
  },
] as const;

export type ModelRole = (typeof modelRoles)[number]["key"];
export type ModelSelection = Record<ModelRole, string>;
export const noModels: Models = { decision: [], chat: [], embedding: [] };
export const setupHint = "Set up your models to start using Lens";
export function requiresModels(tab: string) {
  return tab === "work" || tab === "opportunities" || tab === "signals";
}

export function missingModels(config: Config, models?: Models) {
  const verified = models?.status === "loading" || models?.status === "failed" ? undefined : models;
  return modelRoles.filter(
    ({ key, catalog }) =>
      !config[key] || (verified && !verified[catalog]?.includes(config[key]!)),
  );
}

const preferred: Record<ModelRole, readonly RegExp[]> = {
  embedding_model: [
    /^text-embedding-[\d.]+-large$/,
    /^text-embedding-/,
    /^voyage-/,
    /^gemini-embedding-/,
  ],
  model: [
    /^gpt-[\d.]+-(?:luna-)?decisions\b/,
    /^gpt-[\d.]+-luna(?:-\d{4}-\d{2}-\d{2})?$/,
    /^gemini-decision-/,
    /^jev-latest$/,
    /^jev-[\d.]+$/,
  ],
  efficient_model: [
    /^gpt-[\d.]+-luna(?:-\d{4}-\d{2}-\d{2})?$/,
    /^gpt-[\d.]+-(mini|nano)(?:-\d{4}-\d{2}-\d{2})?$/,
    /^claude-haiku-/,
    /^gemini-[\d.]+-flash$/,
  ],
  smart_model: [
    /^gpt-[\d.]+-astra(?:-\d{4}-\d{2}-\d{2})?$/,
    /^gpt-[\d.]+(-pro)?$/,
    /^claude-(opus|fable)-/,
    /^gemini-[\d.]+-pro$/,
  ],
};
const versionOrder = new Intl.Collator("en", {
  numeric: true,
  sensitivity: "base",
});
export function recommendedModel(role: ModelRole, choices: readonly string[]) {
  const ordered = [...choices].sort((a, b) =>
    versionOrder.compare(b.split("/").pop()!, a.split("/").pop()!),
  );
  for (const pattern of preferred[role]) {
    const match = ordered.find((name) =>
      pattern.test(name.split("/").pop()!.toLowerCase()),
    );
    if (match) return match;
  }
  return (role === "embedding_model" || role === "model") &&
    choices.length === 1
    ? choices[0]
    : "";
}
