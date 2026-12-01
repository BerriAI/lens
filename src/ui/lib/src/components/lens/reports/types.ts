export const REPORT_TEMPLATES = {
  cost: "Cost efficiency",
  misuse: "Unexpected usage",
  questions: "Agent workflows",
  custom: "Custom report",
} as const;

export type ReportTemplate = keyof typeof REPORT_TEMPLATES;

export interface ReportRequest {
  template: ReportTemplate;
  question: string;
  instructions?: string;
  start: string;
  end: string;
  agents: string[];
  filters: { key: string; value: string }[];
  signal_id?: string;
  max_traces?: number;
  budget_usd: number;
}

export interface ReportMetrics {
  traces: number;
  traces_with_root: number;
  model_spans: number;
  model_spans_with_tokens: number;
  tool_calls: number;
  tool_failures: number;
  tool_retry_candidates: number;
  input_tokens: number;
  output_tokens: number;
  prompt_cache_input_tokens: number;
  prompt_cache_read_tokens: number;
  prompt_cache_write_tokens: number;
  recorded_spend_usd: number | null;
  traces_with_spend: number;
  workstreams: {
    name: string;
    traces: number;
    tokens: number;
    spend: number | null;
  }[];
}

export interface ReportPlan {
  metrics: ReportMetrics;
  sampled_traces: number;
  estimated_cost_usd: number | null;
  issue: string | null;
}

export interface ReportSummary {
  id: string;
  question: string;
  template: ReportTemplate;
  status: "running" | "completed" | "failed";
  created_at: string;
  completed_at?: string | null;
  analysis_version?: number;
}

export interface ReportCoverage {
  eligible: number;
  selected: number;
  screened: number;
  investigated: number;
  candidates: number;
  partial: number;
  unassessable: number;
  inconclusive: number;
  failed_tasks: number;
  grouping_batches: number;
  grouped_batches: number;
  reused: number;
  reusable: number;
}

export interface ReportAnalysisProgress {
  stage: string;
  coverage: ReportCoverage;
  model_calls: number;
  tool_calls: number;
  subagents_started?: number;
  subagents_completed?: number;
  content_requests?: number;
  fetched_sessions?: number;
  fetched_spans?: number;
  fetched_bytes?: number;
  tasks?: ReportTask[];
  active_tasks?: {
    id: string;
    label: string;
    operations: string[];
  }[];
  cost_usd: number;
  cost_is_estimate?: boolean;
  updated_at: string;
}

export interface ReportTask {
  id: string;
  label: string;
  role: "main" | "subagent";
  status: "running" | "completed" | "stopped";
  operations: string[];
  started_at?: string;
}

export interface ReportListing {
  configured: boolean;
  reports: ReportSummary[];
}

export interface Report extends ReportSummary {
  request: ReportRequest;
  metrics: ReportMetrics | null;
  sampled_traces: number;
  citations: { trace_id: string; trace_ref: string; name: string }[];
  document: {
    summary: string;
    incomplete_reason?: string | null;
    sections: {
      heading: string;
      observation: string;
      recommendation: string;
      verification?: string;
      citations: number[];
    }[];
  } | null;
  error: string | null;
  progress?: ReportAnalysisProgress | null;
}
