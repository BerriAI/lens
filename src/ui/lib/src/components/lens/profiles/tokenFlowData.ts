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

const pathKey: Record<FlowNodeKind, (path: ProfilesFlow["paths"][number]) => string> = {
  outcome: (path) => path.outcome,
  model: (path) => path.column_key,
  profile: (path) => path.profile_id,
};
const STAGES = ["outcome", "model", "profile"] as const;

/** Two stages of links, outcome to model and model to work type, sized by input plus output tokens, each stage largest first. */
export function flowGraph(flow: ProfilesFlow): FlowGraph {
  const paths = flow.paths.filter((path) => tokens(path) > 0);
  const names: Record<FlowNodeKind, (id: string) => string> = {
    outcome: (id) => OUTCOME_LABELS[id as FlowOutcome],
    model: (id) => modelLabel(id, flow.models).name,
    profile: (id) => flow.profiles.find((profile) => profile.profile_id === id)?.name ?? id,
  };
  const nodes: FlowNode[] = [];
  const index = new Map<string, number>();
  for (const kind of STAGES) {
    const totals = new Map<string, number>();
    for (const path of paths) totals.set(pathKey[kind](path), (totals.get(pathKey[kind](path)) ?? 0) + tokens(path));
    for (const [id, value] of [...totals].sort((a, b) => b[1] - a[1]))
      index.set(`${kind}:${id}`, nodes.push({ id, kind, name: names[kind](id), tokens: value }) - 1);
  }
  const links = new Map<string, FlowLink>();
  const link = (source: number, target: number, value: number) => {
    const key = `${source}:${target}`;
    const existing = links.get(key);
    if (existing) existing.value += value;
    else links.set(key, { source, target, value });
  };
  for (const path of paths) {
    const [outcome, model, profile] = STAGES.map((kind) => index.get(`${kind}:${pathKey[kind](path)}`)!);
    link(outcome, model, tokens(path));
    link(model, profile, tokens(path));
  }
  return { nodes, links: [...links.values()], total: paths.reduce((sum, path) => sum + tokens(path), 0) };
}

export type FlowHover = { type: "node"; index: number } | { type: "link"; index: number };

/** The nodes and links on every path that runs through the hovered node or link. */
export function flowHighlight(flow: ProfilesFlow, graph: FlowGraph, hover: FlowHover): { nodes: Set<number>; links: Set<number> } {
  const ends = hover.type === "node" ? [graph.nodes[hover.index]] : [graph.links[hover.index]?.source, graph.links[hover.index]?.target].map((at) => graph.nodes[at ?? -1]);
  const nodes = new Set<number>();
  const links = new Set<number>();
  if (ends.some((node) => !node)) return { nodes, links };
  const at = (kind: FlowNodeKind, path: ProfilesFlow["paths"][number]) =>
    graph.nodes.findIndex((node) => node.kind === kind && node.id === pathKey[kind](path));
  for (const path of flow.paths) {
    if (tokens(path) <= 0 || !ends.every((node) => pathKey[node.kind](path) === node.id)) continue;
    const [outcome, model, profile] = STAGES.map((kind) => at(kind, path));
    for (const node of [outcome, model, profile]) nodes.add(node);
    for (const [source, target] of [[outcome, model], [model, profile]])
      links.add(graph.links.findIndex((link) => link.source === source && link.target === target));
  }
  return { nodes, links };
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
