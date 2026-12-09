export type PromptMessage = { role: "system" | "user" | "assistant"; content: string };
export type PromptBody = { type: "text"; text: string } | { type: "chat"; messages: PromptMessage[] };
export interface PromptVersion {
  version: number;
  body: PromptBody;
  config: string;
  labels: string[];
  message: string;
  author: string;
  created: number;
  traces: number;
}
export interface Prompt {
  name: string;
  tags: string[];
  versions: PromptVersion[];
}

export const PRODUCTION = "production";
export const LATEST = "latest";

export const bodyText = (body: PromptBody) =>
  body.type === "text" ? body.text : body.messages.map(({ role, content }) => `${role}:\n${content}`).join("\n\n");

export const variables = (body: PromptBody) => [
  ...new Set([...bodyText(body).matchAll(/\{\{\s*([A-Za-z_][\w.]*)\s*\}\}/g)].map((match) => match[1])),
];

export const latest = (prompt: Prompt) => prompt.versions[prompt.versions.length - 1];

export function withLabel(prompt: Prompt, version: number, label: string, on: boolean): Prompt {
  return {
    ...prompt,
    versions: prompt.versions.map((item) => ({
      ...item,
      labels:
        item.version === version
          ? on
            ? [...new Set([...item.labels, label])]
            : item.labels.filter((name) => name !== label)
          : item.labels.filter((name) => name !== label),
    })),
  };
}

export interface PromptDraft {
  body: PromptBody;
  config: string;
  message: string;
  production: boolean;
}

export function withVersion(prompt: Prompt, draft: PromptDraft, author: string, now: number): Prompt {
  const version = (latest(prompt)?.version ?? 0) + 1;
  const next: Prompt = {
    ...prompt,
    versions: [
      ...prompt.versions,
      { version, body: draft.body, config: draft.config, labels: [], message: draft.message, author, created: now, traces: 0 },
    ],
  };
  const labelled = withLabel(next, version, LATEST, true);
  return draft.production ? withLabel(labelled, version, PRODUCTION, true) : labelled;
}

export type DiffLine = { kind: "same" | "added" | "removed"; text: string };

export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push({ kind: "same", text: a[i] });
      i++;
      j++;
    } else if (j < b.length && (i === a.length || lcs[i][j + 1] > lcs[i + 1][j])) lines.push({ kind: "added", text: b[j++] });
    else lines.push({ kind: "removed", text: a[i++] });
  }
  return lines;
}

export function configError(config: string): string | null {
  if (!config.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(config);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? null : "Config must be a JSON object";
  } catch {
    return "Config must be valid JSON";
  }
}
