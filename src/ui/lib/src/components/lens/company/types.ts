import type { Signal } from "../model/types";
export type Mode = "company" | "developer" | "both" | "unconfigured";
export interface Experience {
  mode: Mode;
  revision: number;
  can_manage: boolean;
  can_scope: boolean;
  user_id: string;
  name: string;
}
export interface Models {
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
  rows: { kind: "work" | "model"; name: string; traces: number; responses: number; priced: number; spend: number }[];
}
export interface Dashboard {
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
export interface MatchPage {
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
    {
      id: "tool-errors",
      name: "Repeated step errors",
      kind: "metadata",
      field: "tool_errors",
      minimum: 2,
    },
    {
      id: "large-context",
      name: "Large input context",
      kind: "metadata",
      field: "input_tokens",
      minimum: 100000,
    },
  ],
};
