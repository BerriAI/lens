import type { FlowOutcome } from "./schemas";

export interface EnrichedUsageEvent {
  schema_version: "1.0";
  event_id: string;
  occurred_at: string;
  session_id: string;
  user: { id: string | null; team: string | null };
  harness: string | null;
  model: string;
  work_type: { id: string; name: string };
  outcome: FlowOutcome;
  request_count: number;
  tokens: { input: number; output: number; cache_read_input: number | null };
  cost_usd: number | null;
  classification: {
    version: string;
    confidence: number | null;
    rationale: string | null;
    prompt_chars_used: number;
    tool_names: string[];
  };
}

export interface ClassifiedUsageSample {
  event: EnrichedUsageEvent;
  column: string;
  prompt: string;
}

export const boundPrompt = (text: string) => text.slice(0, 1024);
export const boundToolNames = (names: string[]) =>
  [...new Set(names.map((name) => name.slice(0, 80)))].slice(0, 12);

export const usageNdjson = (events: readonly EnrichedUsageEvent[]) =>
  events.length
    ? events.map((event) => JSON.stringify(event)).join("\n") + "\n"
    : "";

export const otlpUsage = (event: EnrichedUsageEvent) => ({
  resourceLogs: [
    {
      resource: {
        attributes: [
          { key: "service.name", value: { stringValue: "litellm-gateway" } },
        ],
      },
      scopeLogs: [
        {
          scope: { name: "litellm.usage" },
          logRecords: [
            {
              timeUnixNano: (
                BigInt(Date.parse(event.occurred_at)) * 1_000_000n
              ).toString(),
              eventName: "litellm.usage.enriched",
              body: { stringValue: JSON.stringify(event) },
            },
          ],
        },
      ],
    },
  ],
});
