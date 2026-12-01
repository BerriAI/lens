import { describe, expect, it } from "vitest";
import { count, money, reportMarkdown } from "./ReportDocument";
import type { Report } from "./types";

const report: Report = {
  id: "report-id",
  question: "Where can I save money?",
  template: "cost",
  status: "completed",
  created_at: "2026-12-01T00:00:00Z",
  request: {
    template: "cost",
    question: "Where can I save money?",
    start: "2026-11-30T00:00:00Z",
    end: "2026-12-01T00:00:00Z",
    agents: [],
    filters: [],
    budget_usd: 0.25,
  },
  metrics: {
    traces: 64,
    traces_with_root: 64,
    model_spans: 148,
    model_spans_with_tokens: 148,
    tool_calls: 56,
    tool_failures: 16,
    tool_retry_candidates: 16,
    input_tokens: 1_352_976,
    output_tokens: 37_286,
    prompt_cache_input_tokens: 1_057_836,
    prompt_cache_read_tokens: 523_800,
    prompt_cache_write_tokens: 135_000,
    recorded_spend_usd: 2.5959645,
    traces_with_spend: 55,
    workstreams: [{ name: "Support", traces: 16, tokens: 135_297, spend: 0.39630000000000004 }],
  },
  sampled_traces: 8,
  citations: [],
  document: { summary: "Summary", sections: [] },
  error: null,
};

describe("report formatting", () => {
  it("formats currency to cents, or four decimals below one cent", () => {
    expect(money(2.5959645)).toBe("$2.60");
    expect(money(0.009)).toBe("$0.0090");
  });

  it("formats token counts and Markdown metrics", () => {
    expect(count(1_352_976)).toBe("1,352,976");
    const markdown = reportMarkdown(report, { origin: "https://lens.example", pathname: "/ui/", search: "" });
    expect(markdown).toContain("- Recorded spend: $2.60");
    expect(markdown).toContain("- Input tokens: 1,352,976");
    expect(markdown).toContain("| Support | 25% | 100% | 15.3% |");
  });
});
