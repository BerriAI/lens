import { z } from "zod";

export const agentConfigLabel = "Config";

const variable = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("str") }),
  z.strictObject({ type: z.literal("int") }),
  z.strictObject({ type: z.literal("float") }),
  z.strictObject({ type: z.literal("bool") }),
  z.strictObject({ type: z.literal("enum"), values: z.array(z.string()).min(1) }),
]);

const object = z.record(z.string(), z.unknown());
const params = z.strictObject({
  temperature: z.number().min(0).max(2).nullish(),
  max_tokens: z.number().int().positive().nullish(),
  top_p: z.number().min(0).max(1).nullish(),
  tools: z.array(object).nullish(),
});
const prompt = z.strictObject({
  template: z.string().min(1),
  variables: z.record(z.string(), variable).default({}),
  output_schema: object.nullish(),
});

export const configSchema = z.strictObject({
  model: z.string().trim().min(1),
  params: params.default({}),
  prompts: z.record(z.string(), prompt),
});
const revisionInfo = z.object({
  version: z.number().int().positive(),
  author: z.string(),
  created_at: z.string(),
  message: z.string(),
});
export const revisionSchema = revisionInfo.extend({ id: z.string(), agent: z.string(), config: configSchema });
export const historySchema = z.object({
  versions: z.array(revisionInfo),
  labels: z.object({ production: z.number().optional(), staging: z.number().optional() }),
});
export const detectedSchema = z.object({ trace_id: z.string(), config: configSchema });
export const proposalSchema = z.object({
  config: configSchema,
  rationale: z.string(),
  recent_traces: z.number().int().nonnegative(),
  recent_findings: z.number().int().nonnegative(),
});
export const modelsSchema = z.object({ data: z.array(z.object({ model_group: z.string() })) });
export const teamsSchema = z.array(z.string()).min(1);

export const labels = ["staging", "production"] as const;
export type Label = (typeof labels)[number];
export type Config = z.infer<typeof configSchema>;
export type History = z.infer<typeof historySchema>;
export type Revision = z.infer<typeof revisionSchema>;
export type Proposal = z.infer<typeof proposalSchema>;
export type Detected = z.infer<typeof detectedSchema>;
export type SaveConfig = { config: Config; message: string };
export type ImproveConfig = { config: Config; model: string; instruction: string };
export type Promotion = { label: Label; version: number };

export const formatConfig = (v: unknown) => JSON.stringify(v, null, 2);

export function readConfig(model: string, parameters: string, prompts: string): Config {
  return configSchema.parse({ model, params: JSON.parse(parameters), prompts: JSON.parse(prompts) });
}

type Diff = { field: string; before?: string; after?: string };

function fields(value: unknown, path: string, output: Map<string, string>) {
  if (value === undefined || value === null) return;
  if (typeof value === "object" && !Array.isArray(value)) {
    for (const [name, child] of Object.entries(value)) fields(child, path ? `${path}.${name}` : name, output);
  } else {
    output.set(path, typeof value === "string" ? value : formatConfig(value));
  }
}

export function diffConfig(before: Config, after: Config): Diff[] {
  const left = new Map<string, string>();
  const right = new Map<string, string>();
  fields(before, "", left);
  fields(after, "", right);
  return [...new Set([...left.keys(), ...right.keys()])].sort()
    .filter((field) => left.get(field) !== right.get(field))
    .map((field) => ({ field, before: left.get(field), after: right.get(field) }));
}
