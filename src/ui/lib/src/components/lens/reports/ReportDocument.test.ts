import { describe, expect, it } from "vitest";
import { count, money, reportMarkdown } from "./ReportDocument";
import type { Report } from "./types";

const report: Report = {
  id: "report-id",
  question: "How can we make our coding agents more cost-efficient?",
  template: "cost",
  status: "completed",
  created_at: "2026-12-01T00:00:00Z",
  request: {
    template: "cost",
    question: "How can we make our coding agents more cost-efficient?",
    start: "2026-11-30T00:00:00Z",
    end: "2026-12-01T00:00:00Z",
    instructions: "Inspect failed test commands.",
    agents: ["Code review"],
    filters: [{ key: "environment", value: "staging" }],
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
    workstreams: [
      {
        name: "Support",
        traces: 16,
        tokens: 135_297,
        spend: 0.39630000000000004,
      },
    ],
  },
  sampled_traces: 8,
  citations: [
    {
      name: "Review [settings] changes",
      trace_id: "trace-id",
      trace_ref: "trace-ref",
    },
  ],
  document: {
    summary: "Summary",
    sections: [
      {
        heading: "Use the workspace test command",
        observation: "The root test command failed.",
        recommendation: "Record the workspace command in repository guidance.",
        verification: "Replay the test task and preserve regression coverage.",
        citations: [0],
      },
    ],
  },
  error: null,
};

describe("report formatting", () => {
  it("formats currency to cents, or four decimals below one cent", () => {
    expect(money(2.5959645)).toBe("$2.60");
    expect(money(0.009)).toBe("$0.0090");
  });

  it("formats token counts and Markdown metrics", () => {
    expect(count(1_352_976)).toBe("1,352,976");
    const markdown = reportMarkdown(report, {
      origin: "https://lens.example",
      pathname: "/ui/",
      search: "",
    });
    expect(markdown).toContain("- Recorded spend: $2.60");
    expect(markdown).toContain("- Input tokens: 1,352,976");
    expect(markdown).toContain("| Support | 25% | 100% | 15.3% |");
  });
  it("exports the question, scope, instructions, verification and readable citation links", () => {
    const markdown = reportMarkdown(report, {
      origin: "https://lens.example",
      pathname: "/ui/",
      search: "?tab=reports&report=report-id",
    });
    expect(markdown).toContain("Agents: Code review");
    expect(markdown).toContain("Time window (UTC): 2026-11-30T00:00:00Z to 2026-12-01T00:00:00Z");
    expect(markdown).toContain("Filters: environment: staging");
    expect(markdown).toContain("Inspect failed test commands.");
    expect(markdown).toContain(
      "1. **Use the workspace test command** Record the workspace command in repository guidance.",
    );
    expect(markdown).toContain("**How to check:** Replay the test task");
    expect(markdown).toContain("Review \\[settings\\] changes");
    expect(markdown).toContain("https://lens.example/ui/?trace=trace-id&trace_ref=trace-ref");
    expect(markdown).not.toContain("report=report-id");
  });
});
