export type Source = "grok_bot_native" | "xai_api" | "openai_dots_native" | "openai_api";
type Provenance = "real" | "simulated";

export type UsageRow = {
  source: Source;
  usage_kind: "native_subscription" | "api";
  bucket: string;
  team: string | null;
  member: string | null;
  spend_usd: number | null;
  subscription_usage_units: number | null;
  task_category: string | null;
  provenance: Provenance;
  source_row_id: string;
};

export type UsageSnapshot = {
  period_start: string | null;
  period_end: string | null;
  rows: UsageRow[];
  alerts: Array<{
    id: string;
    source: Source;
    threshold_usd: number | null;
    spend_usd: number | null;
    routine_outcome: string | null;
    provenance: Provenance;
    status: "pending" | "claimed" | "delivered" | "unconfirmed";
    period_start: string;
    period_end: string;
  }>;
  xai_status: string | null;
  openai_status: string | null;
  grok_live: boolean;
  grok_requests: Array<{
    row: UsageRow;
    kind: "request" | "request_error";
    usage_event_id: string | null;
    bot_id: string | null;
    turn_id: string | null;
  }>;
};
