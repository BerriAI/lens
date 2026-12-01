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
    sections: {
      heading: string;
      observation: string;
      recommendation: string;
      verification?: string;
      citations: number[];
    }[];
  } | null;
  error: string | null;
}
