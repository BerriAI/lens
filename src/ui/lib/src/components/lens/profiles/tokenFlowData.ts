import type { WorkType } from "./api";
import { modelLabel } from "./profilesData";
import type { FlowOutcome, ProfilesFlow } from "./schemas";

export const DEFAULT_WORK_TYPES: readonly WorkType[] = [
  { name: "Coding and feature work", description: "Writing new code, building features, refactoring or adding tests" },
  { name: "Troubleshooting", description: "Investigating why something behaves unexpectedly, reading logs or reproducing a problem" },
  { name: "Bug fixes", description: "Changing code to fix a known defect" },
  { name: "Incident remediation", description: "Responding to an outage, page or production incident and restoring service" },
  { name: "Slack responses", description: "Answering a question or request that came from a chat thread" },
  { name: "Data analysis", description: "Querying, summarizing or charting data to answer a question" },
  { name: "Presentations and documentation", description: "Writing or editing documents, slides, reports or other prose" },
  { name: "Admin work", description: "Scheduling, ticket hygiene, access requests and other operational chores" },
];

export const MAX_HISTORY_MS = 336 * 3_600_000;

export const OUTCOME_LABELS: Record<FlowOutcome, string> = { completed: "Completed", errored: "Errored" };

export type FlowNodeKind = "profile" | "model" | "outcome";

export interface FlowNode {
  id: string;
  kind: FlowNodeKind;
  name: string;
  tokens: number;
}

export interface FlowLink {
  source: number;
  target: number;
  value: number;
}

export interface FlowGraph {
  nodes: FlowNode[];
  links: FlowLink[];
  total: number;
}

const tokens = (path: ProfilesFlow["paths"][number]) => path.input_tokens + path.output_tokens;

/** Two stages of links, work type to model and model to outcome, sized by input plus output tokens. */
export function flowGraph(flow: ProfilesFlow): FlowGraph {
  const paths = flow.paths.filter((path) => tokens(path) > 0);
  const nodes: FlowNode[] = [];
  const index = new Map<string, number>();
  const node = (kind: FlowNodeKind, id: string, name: string, value: number) => {
    const key = `${kind}:${id}`;
    const at = index.get(key) ?? nodes.push({ id, kind, name, tokens: 0 }) - 1;
    index.set(key, at);
    nodes[at].tokens += value;
    return at;
  };
  const links = new Map<string, FlowLink>();
  const link = (source: number, target: number, value: number) => {
    const key = `${source}:${target}`;
    const existing = links.get(key);
    if (existing) existing.value += value;
    else links.set(key, { source, target, value });
  };
  const order = new Map(flow.profiles.map((profile, position) => [profile.profile_id, position]));
  const ranked = paths.toSorted(
    (a, b) => (order.get(a.profile_id) ?? order.size) - (order.get(b.profile_id) ?? order.size),
  );
  for (const path of ranked) {
    const name = flow.profiles.find((profile) => profile.profile_id === path.profile_id)?.name ?? path.profile_id;
    node("profile", path.profile_id, name, tokens(path));
  }
  for (const path of ranked) node("model", path.column_key, modelLabel(path.column_key, flow.models).name, tokens(path));
  for (const outcome of ["completed", "errored"] as const)
    for (const path of ranked) if (path.outcome === outcome) node("outcome", outcome, OUTCOME_LABELS[outcome], tokens(path));
  for (const path of ranked) {
    const profile = index.get(`profile:${path.profile_id}`)!;
    const model = index.get(`model:${path.column_key}`)!;
    const outcome = index.get(`outcome:${path.outcome}`)!;
    link(profile, model, tokens(path));
    link(model, outcome, tokens(path));
  }
  return { nodes, links: [...links.values()], total: paths.reduce((sum, path) => sum + tokens(path), 0) };
}

export interface FlowRow {
  profileId: string;
  name: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  erroredTokens: number;
  share: number;
}

export function flowRows(flow: ProfilesFlow): FlowRow[] {
  const total = flow.paths.reduce((sum, path) => sum + tokens(path), 0);
  const rows = new Map<string, FlowRow>();
  for (const path of flow.paths) {
    const row = rows.get(path.profile_id) ?? {
      profileId: path.profile_id,
      name: flow.profiles.find((profile) => profile.profile_id === path.profile_id)?.name ?? path.profile_id,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      erroredTokens: 0,
      share: 0,
    };
    row.requests += path.request_count;
    row.inputTokens += path.input_tokens;
    row.outputTokens += path.output_tokens;
    if (path.outcome === "errored") row.erroredTokens += tokens(path);
    rows.set(path.profile_id, row);
  }
  return [...rows.values()]
    .map((row) => ({ ...row, share: total ? (row.inputTokens + row.outputTokens) / total : 0 }))
    .toSorted((a, b) => b.share - a.share || a.name.localeCompare(b.name));
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
export const formatTokens = (value: number) => (value < 10_000 ? value.toLocaleString("en-US") : compact.format(value));
export const formatShare = (value: number) => `${(value * 100).toFixed(value > 0 && value < 0.1 ? 1 : 0)}%`;

export function classifierChoice(options: readonly string[], preferred: string): string {
  return options.includes(preferred) ? preferred : (options[0] ?? "");
}

/** Blank rows are dropped; the rest must have a unique name and a description. */
export function workTypesError(workTypes: readonly WorkType[]): string | null {
  const filled = workTypes.filter((item) => item.name.trim() || item.description.trim());
  if (!filled.length) return "Add at least one work type";
  if (filled.some((item) => !item.name.trim() || !item.description.trim())) return "Give every work type a name and a description";
  const names = filled.map((item) => item.name.trim().toLowerCase());
  if (new Set(names).size !== names.length) return "Work type names must be unique";
  return null;
}

export const cleanWorkTypes = (workTypes: readonly WorkType[]): WorkType[] =>
  workTypes
    .filter((item) => item.name.trim() || item.description.trim())
    .map((item) => ({ name: item.name.trim(), description: item.description.trim() }));
