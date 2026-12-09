import { z } from "zod";

export const agentConfigLabel = "Prompt Management";

const variable = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("str"), required: z.boolean().optional() }),
  z.strictObject({ type: z.literal("int"), required: z.boolean().optional() }),
  z.strictObject({ type: z.literal("float"), required: z.boolean().optional() }),
  z.strictObject({ type: z.literal("bool"), required: z.boolean().optional() }),
  z.strictObject({ type: z.literal("enum"), values: z.array(z.string()), required: z.boolean().optional() }),
]);

const object = z.record(z.string(), z.unknown());
const params = z.strictObject({
  temperature: z.number().min(0).max(2).nullish(),
  max_tokens: z.number().int().positive().nullish(),
  top_p: z.number().min(0).max(1).nullish(),
  tools: z.array(object).nullish(),
  reasoning_effort: z.string().nullish(),
  stop: z.union([z.string(), z.array(z.string())]).nullish(),
  seed: z.number().int().nullish(),
  presence_penalty: z.number().min(-2).max(2).nullish(),
  frequency_penalty: z.number().min(-2).max(2).nullish(),
});
const prompt = z.strictObject({
  template: z.string().min(1),
  variables: z.record(z.string(), variable).default({}),
  output_schema: object.nullish(),
});

export const draftConfigSchema = z.strictObject({
  model: z.string(),
  params: params.default({}),
  prompts: z.record(z.string(), prompt.extend({ template: z.string() })),
});
export const configSchema = draftConfigSchema.extend({
  model: z.string().trim().min(1),
  prompts: z.record(z.string(), prompt),
});
const revisionInfo = z.object({
  version: z.number().int().positive(),
  author: z.string(),
  created_at: z.string(),
  message: z.string(),
});
export const revisionSchema = revisionInfo.extend({ id: z.string(), agent: z.string(), name: z.string().optional(), linked_agent: z.string().nullish(), config: configSchema });
const identity = z.object({ name: z.string(), agent: z.string().nullable() });
export const promptListSchema = z.array(identity.extend({
  team: z.string(),
  production: z.number().nullable(),
  model: z.string(),
  updated_at: z.string(),
  author: z.string(),
}));
export const labels = ["staging", "production"] as const;
export const historySchema = z.object({
  versions: z.array(revisionInfo),
  deployments: z.array(z.object({
    label: z.enum(labels),
    previous_version: z.number().nullable(),
    version: z.number(),
    author: z.string(),
    created_at: z.string(),
    reason: z.string().nullish(),
    requested_by: z.string().nullish(),
  })).default([]),
  prompt: identity.optional(),
  labels: z.object({ production: z.number().optional(), staging: z.number().optional() }),
  require_approval: z.boolean().default(false),
  pending_release: z.object({ label: z.enum(labels), version: z.number(), base_version: z.number(), requester: z.string(), reason: z.string().nullish() }).nullish(),
});
export const pickupSchema = z.array(z.object({ version: z.number(), last_seen_ms: z.number() }));
export const trialResultSchema = z.object({ production: z.string().nullable(), production_error: z.string().optional(), draft: z.string() });
export const detectedSchema = z.object({ trace_id: z.string(), config: configSchema });
export const chatReplySchema = z.object({
  config: draftConfigSchema,
  message: z.string(),
  steps: z.array(z.object({
    tool: z.string(),
    detail: z.string().nullish(),
    changes: z.array(z.object({ field: z.string(), before: z.unknown(), after: z.unknown() })),
  })),
});
export const modelsSchema = z.object({ data: z.array(z.object({
  model_group: z.string(),
  providers: z.array(z.string()).optional(),
  supported_openai_params: z.array(z.string()).nullish(),
  supports_sampling_params: z.boolean().nullish(),
})) });
export type GatewayModel = z.infer<typeof modelsSchema>["data"][number];

export function parameterRestriction(model: GatewayModel | undefined, key: string, value: string) {
  if (model?.supports_sampling_params === false && (key === "temperature" || key === "top_p")) {
    if (key === "temperature" && Number(value) === 1 && model.supported_openai_params?.includes(key)) return;
    return "Use the model default";
  }
  if (model?.supported_openai_params?.length && !model.supported_openai_params.includes(key)) {
    return "Not supported by this model";
  }
}
export const teamsSchema = z.array(z.string()).min(1);

export type Label = (typeof labels)[number];
export type Config = z.infer<typeof configSchema>;
export type History = z.infer<typeof historySchema>;
export type Revision = z.infer<typeof revisionSchema>;
export type PromptSummary = z.infer<typeof promptListSchema>[number];
export type ChatReply = z.infer<typeof chatReplySchema>;
export type ChatMessage = { role: "user" | "assistant"; content: string };
export type ChatRequest = { config: Config; model: string; messages: ChatMessage[] };
export type Detected = z.infer<typeof detectedSchema>;
export type SaveConfig = { config: Config; message: string; base_version: number };
export type Promotion = { label: Label; version: number; reason?: string; base_version?: number; approve?: boolean };
export type Trial = { config: Config; case: { input: string; variables: Record<string, unknown> } };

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

export function diffConfig(before: Config | undefined, after: Config): Diff[] {
  const left = new Map<string, string>();
  const right = new Map<string, string>();
  if (before) fields(before, "", left);
  fields(after, "", right);
  return [...new Set([...left.keys(), ...right.keys()])].sort()
    .filter((field) => left.get(field) !== right.get(field))
    .map((field) => ({ field, before: left.get(field), after: right.get(field) }));
}
