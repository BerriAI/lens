import { Button } from "../../ui/button";
import { traceShareUrl, type TraceRef } from "../traces/routing";
import { REPORT_TEMPLATES, type Report, type ReportMetrics } from "./types";

export const count = (value: number) => value.toLocaleString();
export const money = (value: number) => new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: value !== 0 && Math.abs(value) < 0.01 ? 4 : 2,
  maximumFractionDigits: value !== 0 && Math.abs(value) < 0.01 ? 4 : 2,
}).format(value);

function share(value: number, total: number) {
  return total > 0 ? new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 }).format(value / total) : "Not available";
}

function figures(metrics: ReportMetrics, cost: boolean): [string, string][] {
  return [
    ["Matching traces", count(metrics.traces)],
    ["Recorded spend", metrics.recorded_spend_usd === null ? "Not available" : money(metrics.recorded_spend_usd)],
    ["Input tokens", count(metrics.input_tokens)],
    ["Output tokens", count(metrics.output_tokens)],
    ["Tool calls", count(metrics.tool_calls)],
    ["Failed tool calls", count(metrics.tool_failures)],
    ...(cost ? [
      ["Retry candidates (estimated)", count(metrics.tool_retry_candidates)],
      ["Prompt cache input tokens (where available)", count(metrics.prompt_cache_input_tokens)],
      ["Prompt cache read tokens (where available)", count(metrics.prompt_cache_read_tokens)],
      ["Prompt cache write tokens (where available)", count(metrics.prompt_cache_write_tokens)],
    ] as [string, string][] : []),
  ];
}

function coverage(report: Report, metrics: ReportMetrics) {
  return `Read excerpts from ${count(report.sampled_traces)} of ${count(metrics.traces)} matching traces. Root spans: ${count(metrics.traces_with_root)} of ${count(metrics.traces)} traces. Recorded spend: ${count(metrics.traces_with_spend)} of ${count(metrics.traces)} traces. Token data: ${count(metrics.model_spans_with_tokens)} of ${count(metrics.model_spans)} model spans.`;
}

function workstreams(metrics: ReportMetrics) {
  const totalTokens = metrics.workstreams.reduce((sum, { tokens }) => sum + tokens, 0);
  const totalSpend = metrics.recorded_spend_usd ?? 0;
  return metrics.workstreams.map(({ name, traces, tokens, spend }) => [
    name, share(traces, metrics.traces), share(tokens, totalTokens), spend === null ? "Not available" : share(spend, totalSpend),
  ]);
}

function ref(citation: Report["citations"][number]): TraceRef {
  return { traceId: citation.trace_id, traceRef: citation.trace_ref };
}

const WORKSTREAM_COLUMNS = ["Workstream", "Run share", "Token share", "Recorded spend share"];
const RETRY_NOTE = "Retry candidates are inferred from ordered tool calls after a failure. They are not confirmed retries or measured savings.";

export function ReportDocument({ report, onOpenTrace }: { report: Report; onOpenTrace: (trace: TraceRef) => void }) {
  const { metrics, document } = report;
  if (!metrics || !document) return <p role="alert">This report does not contain a completed document.</p>;
  const cost = report.template === "cost";
  return (
    <article className="lens-panel max-w-4xl space-y-6 p-4 sm:p-6">
      <section className="space-y-2">
        <h3 className="lens-section-label">TL;DR</h3>
        <p className="text-sm">{document.summary}</p>
      </section>
      <section className="space-y-2">
        <h3 className="lens-section-label">Key numbers across the full scope</h3>
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {figures(metrics, cost).map(([label, value]) => (
            <div key={label} className="rounded-md border p-3 text-sm">
              <dt className="text-muted-foreground">{label}</dt><dd className="mt-1 text-base font-semibold tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
        {cost && <p className="text-xs text-muted-foreground">{RETRY_NOTE}</p>}
      </section>
      {cost && metrics.workstreams.length > 0 && (
        <section className="space-y-2">
          <h3 className="lens-section-label">Workstreams</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead><tr>{WORKSTREAM_COLUMNS.map((column) => <th scope="col" key={column} className="border-b p-2 font-medium">{column}</th>)}</tr></thead>
              <tbody>
                {workstreams(metrics).map(([name, ...cells]) => (
                  <tr key={name}>
                    <th scope="row" className="border-b p-2 font-medium">{name}</th>
                    {cells.map((cell, index) => <td key={WORKSTREAM_COLUMNS[index + 1]} className="border-b p-2 tabular-nums">{cell}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {document.sections.map((section, index) => (
        <section className="space-y-2 border-t pt-4 text-sm" key={index}>
          <h3 className="font-semibold">{section.heading}</h3>
          <p><strong>Evidence from sampled traces:</strong> {section.observation}</p>
          <p><strong>Recommendation (estimated):</strong> {section.recommendation}</p>
          <ul aria-label="Cited traces" className="flex flex-wrap gap-2">
            {Array.from(new Set(section.citations)).map((id) => {
              const citation = report.citations[id];
              return citation && (
                <li key={id}>
                  <Button size="sm" variant="outline" onClick={() => onOpenTrace(ref(citation))} title={citation.trace_id}>
                    {citation.trace_id}
                  </Button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      <section className="space-y-2 border-t pt-4 text-sm">
        <h3 className="lens-section-label">Coverage</h3>
        <p className="text-muted-foreground">{coverage(report, metrics)}</p>
      </section>
    </article>
  );
}

const markdownText = (value: string) => value.replace(/[\r\n]+/g, " ").replace(/[\\`*_{}[\]<>()#+!|]/g, "\\$&");

export function reportMarkdown(report: Report, location: Pick<Location, "origin" | "pathname" | "search">) {
  const { metrics, document } = report;
  if (!metrics || !document) return "";
  const cost = report.template === "cost";
  const rows = (entries: string[][]) => entries.map((row) => `| ${row.map(markdownText).join(" | ")} |`);
  return [
    `# ${markdownText(report.question)}`, "",
    `Template: ${markdownText(REPORT_TEMPLATES[report.template])}`, "",
    `Scope: ${report.request.start} to ${report.request.end}`, "",
    "## TL;DR", "", markdownText(document.summary), "",
    "## Key numbers across the full scope", "",
    ...figures(metrics, cost).map(([label, value]) => `- ${label}: ${value}`), "",
    ...(cost ? [RETRY_NOTE, ""] : []),
    ...(cost && metrics.workstreams.length > 0 ? [
      "## Workstreams", "", ...rows([WORKSTREAM_COLUMNS, WORKSTREAM_COLUMNS.map(() => "---"), ...workstreams(metrics)]), "",
    ] : []),
    ...document.sections.flatMap(({ heading, observation, recommendation, citations }) => [
      `## ${markdownText(heading)}`, "",
      `**Evidence from sampled traces:** ${markdownText(observation)}`, "",
      `**Recommendation (estimated):** ${markdownText(recommendation)}`, "",
      ...Array.from(new Set(citations)).flatMap((id) => {
        const citation = report.citations[id];
        return citation ? [`- [${markdownText(citation.trace_id)}](<${traceShareUrl(ref(citation), location)}>)`] : [];
      }), "",
    ]),
    "## Coverage", "", coverage(report, metrics), "",
  ].join("\n");
}

export function downloadReport(report: Report) {
  const blob = new Blob([reportMarkdown(report, window.location)], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `lens-report-${report.id}.md`;
  link.click();
  URL.revokeObjectURL(url);
}
