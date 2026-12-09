import { configSchema, draftConfigSchema, formatConfig, type Config } from "./agentConfig";

export const numericParams = [
  { key: "temperature", label: "Temperature", min: 0, max: 2, step: "any" },
  { key: "max_tokens", label: "Max tokens", min: 1, max: 4_294_967_295, step: 1 },
  { key: "top_p", label: "Top p", min: 0, max: 1, step: "any" },
] as const;

export const variableTypes = ["str", "int", "float", "bool", "enum"] as const;
export type VariableDraft = { name: string; type: typeof variableTypes[number]; values: string; required?: boolean };
export type PromptDraft = { name: string; template: string; variables: VariableDraft[]; schema: string };
export type Draft = {
  model: string;
  params: Record<typeof numericParams[number]["key"], string>;
  advanced: string;
  prompts: PromptDraft[];
};

export const emptyPrompt = (name = ""): PromptDraft => ({ name, template: "", variables: [], schema: "" });
export const initialDraft: Draft = {
  model: "",
  params: { temperature: "", max_tokens: "", top_p: "" },
  advanced: "{}",
  prompts: [emptyPrompt("system")],
};

export function toDraft(config: Config): Draft {
  const { temperature, max_tokens, top_p, ...advanced } = config.params;
  return {
    model: config.model,
    params: { temperature: String(temperature ?? ""), max_tokens: String(max_tokens ?? ""), top_p: String(top_p ?? "") },
    advanced: formatConfig(Object.fromEntries(Object.entries(advanced).filter(([, value]) => value != null))),
    prompts: Object.entries(config.prompts).map(([name, prompt]) => ({
      name,
      template: prompt.template,
      variables: Object.entries(prompt.variables).map(([name, variable]) => ({
        name,
        type: variable.type,
        values: variable.type === "enum" ? variable.values.join("\n") : "",
        ...(variable.required === false ? { required: false } : {}),
      })),
      schema: prompt.output_schema == null ? "" : formatConfig(prompt.output_schema),
    })),
  };
}

const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const promptIdentifier = /^[A-Za-z_][A-Za-z0-9_-]*$/;
export const templateToken = /(\{\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}\})/g;
const enumValues = (row: VariableDraft) => row.values.split(/\r?\n/);

function nameWarnings(names: string[], kind: string, maxLength = Infinity): string[] {
  const format = kind === "prompt" ? promptIdentifier : identifier;
  const warnings = names.filter((name) => !format.test(name) || name.length > maxLength)
    .map((name) => `Invalid ${kind} name: ${name || "(blank)"}`);
  if (new Set(names).size !== names.length) warnings.push(`Duplicate ${kind} names`);
  return warnings;
}

export function promptWarnings(prompt: PromptDraft): string[] {
  const names = prompt.variables.map(({ name }) => name);
  const used = new Set((prompt.template.match(templateToken) ?? []).map((match) => match.slice(2, -2).trim()));
  const warnings = nameWarnings(names, "variable");
  const punctuation = prompt.template.replace(templateToken, "");
  if (/\{\{|\}\}/.test(punctuation)) warnings.push("Invalid template placeholder");
  for (const name of used) if (!names.includes(name)) warnings.push(`Undeclared variable: ${name}`);
  for (const row of prompt.variables) {
    if (row.name && !used.has(row.name)) warnings.push(`Unused variable: ${row.name}`);
    if (row.type === "enum") {
      const values = enumValues(row);
      if (values.some((value) => !value.length) || new Set(values).size !== values.length) {
        warnings.push(`Enum values must be nonempty and unique: ${row.name || "(blank)"}`);
      }
    }
  }
  return warnings;
}

export function parseDraft(draft: Draft, forChat = false): Config {
  const names = nameWarnings(draft.prompts.map(({ name }) => name), "prompt", 64);
  if (names.length) throw new Error(names[0]);
  const advanced: unknown = JSON.parse(draft.advanced);
  if (!advanced || typeof advanced !== "object" || Array.isArray(advanced)) throw new Error("Advanced parameters must be a JSON object.");
  if (numericParams.some(({ key }) => Object.hasOwn(advanced, key))) throw new Error("Edit temperature, max tokens, and top p in the fields above.");
  const params = Object.fromEntries(numericParams.flatMap(({ key }) =>
    draft.params[key] === "" ? [] : [[key, Number(draft.params[key])]],
  ));
  const prompts = Object.fromEntries(draft.prompts.map((prompt) => {
    if (!forChat) {
      const [warning] = promptWarnings(prompt);
      if (warning) throw new Error(`${prompt.name}: ${warning}`);
      if (!prompt.template.trim()) throw new Error(`${prompt.name}: template is empty`);
    }
    const variables = Object.fromEntries(prompt.variables.map((row) =>
      [row.name, { type: row.type, ...(row.type === "enum" ? { values: enumValues(row) } : {}), ...(row.required === false ? { required: false } : {}) }],
    ));
    return [prompt.name, { template: prompt.template, variables, output_schema: prompt.schema ? JSON.parse(prompt.schema) : undefined }];
  }));
  const config = { model: draft.model, params: { ...advanced, ...params }, prompts };
  return (forChat ? draftConfigSchema : configSchema).parse(config);
}
