import type { TraceSummary } from "../traces/types";
import type { Signal } from "../model/types";
import { DEFAULT_SIGNAL_THRESHOLD, SIGNAL_LIBRARY } from "../model/signals";
export type Mode = "company" | "developer" | "both" | "unconfigured";
export type StorageCapacity =
  | { status: "healthy" | "warning"; memory: { tracked_bytes: number; resident_bytes: number; merge_bytes: number; limit_bytes: number } }
  | { status: "starting" | "unavailable" | "memory_limited" };
export interface Experience {
  storage_capacity?: StorageCapacity;
  mode: Mode;
  revision: number;
  can_manage: boolean;
  can_scope: boolean;
  user_id: string;
  name: string;
}
export interface Models {
  status?: "loading" | "failed" | "ready";
  embedding: string[];
  decision: string[];
  chat: string[];
}
export type Field = "tool_errors" | "tool_calls" | "input_tokens" | "output_tokens";
export type CompanySignal = { id: string; name: string } & (
  | { kind: "decision"; question: string; threshold?: number; answer?: Signal["answer"] }
  | { kind: "metadata"; field: Field; minimum: number }
);
export interface Config {
  categories: string[];
  disabled_categories?: string[];
  embedding_model?: string;
  efficient_model?: string;
  smart_model?: string;
  signals: CompanySignal[];
  model: string;
}
export interface Configuration {
  analysis_pause?: { reason: "rate_limited" | "unavailable"; retry_at: string } | null;
  recent_sample?: { size: number; processed: number } | null;
  sample_limit?: number;
  revision: number;
  config: Config;
}
export interface Metrics {
  spend: number;
  sessions: number;
  calls: number;
  priced: number;
  input: number;
  output: number;
  cached: number;
}
export interface Opportunity {
  dollars: number;
  traces: number;
  users: number;
  teams: Record<string, number>;
}
export type Dimension = "days" | "users" | "teams" | "models" | "work";
export interface TopSession {
  id: string;
  ref: string;
  title: string;
  model: string;
  work: string;
  metrics: Metrics;
}
export interface Breakdown {
  billing?: { responses: number; priced: number; spend: number; tokens: number } | null;
  sample_size?: number;
  rows: { kind: "work" | "model"; name: string; traces: number; responses: number; priced: number; spend: number; tokens?: number; latest?: [string, string] }[];
}
export type DashboardResponse = Dashboard | {
  exact: { ready: false; progress?: { processed: number; total: number } | null };
  totals?: null;
};

export function preparationStatus(response?: DashboardResponse) {
  if (response?.exact?.ready !== false) return undefined;
  const progress = response.exact.progress;
  if (!progress) return "Preparing totals for this date range. They will appear here automatically.";
  if (progress.processed === progress.total) return "Combining daily totals for this date range…";
  return `Preparing usage totals. ${progress.processed} of ${progress.total} ${progress.total === 1 ? "day" : "days"} processed.`;
}

export function completedDashboard(response?: DashboardResponse): Dashboard | undefined {
  if (response?.exact?.ready === false) return undefined;
  return response?.totals ? response : undefined;
}

export interface Dashboard {
  exact?: { ready: true; as_of?: string | null; covered_from?: string | null };
  top_sessions: TopSession[];
  user_teams: Record<string, string[]>;
  totals: Metrics;
  groups: Partial<Record<Dimension, Record<string, Metrics & { traces?: number }>>>;
  work_top_models: Record<string, string>;
  opportunities: Record<string, Opportunity>;
  signals: Record<string, number>;
  updated: number;
  savings: number;
  metadata_savings: number;
}
export function isWorkCategory(name: string) {
  return name !== "Gateway only" && name !== "Awaiting analysis" && name !== "Not classified";
}
export function hasModelBreakdown(data: Dashboard) {
  return data.totals.sessions > 0 && Object.keys(data.groups.models ?? {}).length > 0
    && !Object.keys(data.groups.work ?? {}).some(isWorkCategory);
}
export interface MatchPage {
  summaries?: TraceSummary[];
  data: { trace_id: string; trace_ref: string }[];
  next_cursor: string | null;
}
export type TraceFlags = Record<string, Record<string, number>>;
export const emptyMetrics = (): Metrics => ({
  spend: 0,
  sessions: 0,
  calls: 0,
  priced: 0,
  input: 0,
  output: 0,
  cached: 0,
});
export const defaultConfig: Config = {
  categories: [
    "Implementation",
    "Debugging",
    "Code review",
    "Testing & evaluation",
    "Research",
    "Product design",
    "Product strategy",
    "Writing & editing",
    "Technical documentation",
    "Customer support",
    "Summarization",
    "Classification & tagging",
    "Data analysis",
    "Spreadsheets",
    "Data extraction",
    "Planning",
    "Operations",
    "Translation",
  ],
  model: "",
  signals: [
    ...SIGNAL_LIBRARY.filter(({ id }) => ["user_frustration", "missing_capability", "repeated_request"].includes(id))
      .map(({ id, name, question }) => ({ id, name, question, kind: "decision" as const, threshold: DEFAULT_SIGNAL_THRESHOLD })),
    { id: "tool-errors", name: "Multiple step errors", kind: "metadata", field: "tool_errors", minimum: 2 },
    { id: "tool-heavy", name: "Tool-heavy run", kind: "metadata", field: "tool_calls", minimum: 100 },
  ],
};

export interface DailySkills {
  date: string;
  status: "unconfigured" | "unavailable" | "pending" | "running" | "failed" | "ready";
  window: { start: string; end: string };
  retrying?: boolean;
  eligible_trace_count: number;
  cluster_count: number;
  reason: string | null;
  skill: {
    title: string;
    text: string;
    evidence: {
      trace_count: number;
      user_count: number;
      team_count: number;
      input_tokens: number;
      examples: { trace_ref: string; trace_id: string; instruction: string; input_tokens: number }[];
    };
    token_estimate: { tokens_per_30_days: number; net_tokens_per_30_days?: number; skill_tokens: number; method: string };
  } | null;
}
