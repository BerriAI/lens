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

export type FlowNodeKind = "total" | "profile" | "model" | "outcome";
export type FlowMetric = "tokens" | "cost";

export interface FlowNode {
  id: string;
  kind: FlowNodeKind;
  name: string;
  value: number;
}

export interface FlowLink {
  source: number;
  target: number;
  value: number;
  profileId: string;
}

export interface FlowGraph {
  nodes: FlowNode[];
  links: FlowLink[];
  total: number;
  metric: FlowMetric;
}

const tokens = (path: ProfilesFlow["paths"][number]) => path.input_tokens + path.output_tokens;

const pathKey: Record<FlowNodeKind, (path: ProfilesFlow["paths"][number]) => string> = {
  total: () => "total",
  outcome: (path) => path.outcome,
  model: (path) => path.column_key,
  profile: (path) => path.profile_id,
};
const STAGES = ["total", "profile", "model", "outcome"] as const;

export function flowChartHeight(nodes: readonly FlowNode[]): number {
  const counts = new Map<FlowNodeKind, number>();
  for (const { kind } of nodes) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return Math.max(280, ...Array.from(counts.values(), (count) => count * 35));
}

const weight = (path: ProfilesFlow["paths"][number], metric: FlowMetric) =>
  metric === "tokens" ? tokens(path) : Math.max(0, path.spend_usd ?? 0);

export function flowGraph(flow: ProfilesFlow, metric: FlowMetric = "tokens"): FlowGraph {
  const paths = flow.paths.filter((path) => weight(path, metric) > 0);
  const names: Record<FlowNodeKind, (id: string) => string> = {
    total: () => metric === "tokens" ? "Total tokens" : "Total cost",
    outcome: (id) => OUTCOME_LABELS[id as FlowOutcome],
    model: (id) => modelLabel(id, flow.models).name,
    profile: (id) => flow.profiles.find((profile) => profile.profile_id === id)?.name ?? id,
  };
  const nodes: FlowNode[] = [];
  const index = new Map<string, number>();
  for (const kind of STAGES) {
    const totals = new Map<string, number>();
    for (const path of paths) totals.set(pathKey[kind](path), (totals.get(pathKey[kind](path)) ?? 0) + weight(path, metric));
    for (const [id, value] of [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])))
      index.set(`${kind}:${id}`, nodes.push({ id, kind, name: names[kind](id), value }) - 1);
  }
  const links = new Map<string, FlowLink>();
  const link = (source: number, target: number, value: number, profileId: string) => {
    const key = JSON.stringify([source, target, profileId]);
    const existing = links.get(key);
    if (existing) existing.value += value;
    else links.set(key, { source, target, value, profileId });
  };
  for (const path of paths) {
    const [total, profile, model, outcome] = STAGES.map((kind) => index.get(`${kind}:${pathKey[kind](path)}`)!);
    link(total, profile, weight(path, metric), path.profile_id);
    link(profile, model, weight(path, metric), path.profile_id);
    link(model, outcome, weight(path, metric), path.profile_id);
  }
  return { nodes, links: [...links.values()].sort((a, b) => a.source - b.source || a.target - b.target), total: nodes[0]?.value ?? 0, metric };
}

export type FlowHover = { type: "node"; index: number } | { type: "link"; index: number };

/** The nodes and links on every path that runs through the hovered node or link. */
export function flowHighlight(flow: ProfilesFlow, graph: FlowGraph, hover: FlowHover): { nodes: Set<number>; links: Set<number> } {
  const ends = hover.type === "node" ? [graph.nodes[hover.index]] : [graph.links[hover.index]?.source, graph.links[hover.index]?.target].map((at) => graph.nodes[at ?? -1]);
  const nodes = new Set<number>();
  const links = new Set<number>();
  const profileId = hover.type === "link" ? graph.links[hover.index]?.profileId : undefined;
  if (ends.some((node) => !node)) return { nodes, links };
  const at = (kind: FlowNodeKind, path: ProfilesFlow["paths"][number]) =>
    graph.nodes.findIndex((node) => node.kind === kind && node.id === pathKey[kind](path));
  for (const path of flow.paths) {
    if (weight(path, graph.metric) <= 0 || (profileId && path.profile_id !== profileId) || !ends.every((node) => pathKey[node.kind](path) === node.id)) continue;
    const [total, profile, model, outcome] = STAGES.map((kind) => at(kind, path));
    for (const node of [total, profile, model, outcome]) nodes.add(node);
    for (const [source, target] of [[total, profile], [profile, model], [model, outcome]])
      links.add(graph.links.findIndex((link) => link.source === source && link.target === target && link.profileId === path.profile_id));
  }
  return { nodes, links };
}

export function selectableWorkType(graph: FlowGraph, hover: FlowHover) {
  if (hover.type === "node") {
    const node = graph.nodes[hover.index];
    return node?.kind === "profile" ? { id: node.id } : null;
  }
  const link = graph.links[hover.index];
  if (!link) return null;
  const [source, target] = [graph.nodes[link.source], graph.nodes[link.target]];
  if (target.kind === "profile") return { id: target.id };
  if (source.kind === "profile") return { id: source.id, model: target.id };
  return null;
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
