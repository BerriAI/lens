import { ArrowUpRight } from "lucide-react";
import { Button } from "../../ui/button";
import { traceShareUrl, type TraceRef } from "../traces/routing";
import type { Report, ReportMetrics, ReportRequest } from "./types";

export const count = (value: number) => value.toLocaleString();
export const money = (value: number) =>
  new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: value !== 0 && Math.abs(value) < 0.01 ? 4 : 2,
    maximumFractionDigits: value !== 0 && Math.abs(value) < 0.01 ? 4 : 2,
  }).format(value);

const date = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });

export function reportScope(request: ReportRequest) {
  return `${request.agents.length ? request.agents.join(", ") : "All agents"} · ${date(request.start)} – ${date(request.end)}`;
}

function filters(request: ReportRequest) {
  return [
    ...request.filters.map(({ key, value }) => `${key}: ${value}`),
    ...(request.signal_id ? [`Signal: ${request.signal_id}`] : []),
  ].join(" · ");
}

function share(value: number, total: number) {
  return total > 0
    ? new Intl.NumberFormat(undefined, {
        style: "percent",
        maximumFractionDigits: 1,
      }).format(value / total)
    : "Not available";
}

function figures(metrics: ReportMetrics): [string, string][] {
  return [
    ["Matching traces", count(metrics.traces)],
    [
      "Recorded spend",
      metrics.recorded_spend_usd === null
        ? "Not available"
        : money(metrics.recorded_spend_usd),
    ],
    ["Input tokens", count(metrics.input_tokens)],
    ["Output tokens", count(metrics.output_tokens)],
    ["Tool calls", count(metrics.tool_calls)],
    ["Failed tool calls", count(metrics.tool_failures)],
    ["Retry candidates (estimated)", count(metrics.tool_retry_candidates)],
    [
      "Prompt cache input tokens (where available)",
      count(metrics.prompt_cache_input_tokens),
    ],
    [
      "Prompt cache read tokens (where available)",
      count(metrics.prompt_cache_read_tokens),
    ],
    [
      "Prompt cache write tokens (where available)",
      count(metrics.prompt_cache_write_tokens),
    ],
  ];
}

export function reportCoverage(report: Report, metrics: ReportMetrics) {
  if ((report.analysis_version ?? 0) > 0) {
    const reviewed = report.progress?.coverage.screened ?? 0;
    return `Full evidence from ${count(report.sampled_traces)} of ${count(metrics.traces)} matching traces was available to the analysis agent.${reviewed > 0 ? ` The agent completed reviews of ${count(reviewed)} traces.` : ""} Measured totals cover the full selection; findings may not represent every trace.`;
  }
  return `Findings are based on excerpts from ${count(report.sampled_traces)} of ${count(metrics.traces)} matching traces. Measured totals cover the full selection; findings may not represent every trace.`;
}

function availability(metrics: ReportMetrics) {
  return `Root spans: ${count(metrics.traces_with_root)} of ${count(metrics.traces)} traces. Recorded spend: ${count(metrics.traces_with_spend)} of ${count(metrics.traces)} traces. Token data: ${count(metrics.model_spans_with_tokens)} of ${count(metrics.model_spans)} model spans.`;
}

function workstreams(metrics: ReportMetrics) {
  if (
    !metrics.workstreams.some(
      ({ name }) => name.trim() && name.trim().toLowerCase() !== "unclassified",
    )
  )
    return [];
  const totalTokens = metrics.workstreams.reduce(
    (sum, { tokens }) => sum + tokens,
    0,
  );
  const totalSpend = metrics.recorded_spend_usd ?? 0;
  return metrics.workstreams.map(({ name, traces, tokens, spend }) => [
    name,
    share(traces, metrics.traces),
    share(tokens, totalTokens),
    spend === null ? "Not available" : share(spend, totalSpend),
  ]);
}

function ref(citation: Report["citations"][number]): TraceRef {
  return { traceId: citation.trace_id, traceRef: citation.trace_ref };
}

const WORKSTREAM_COLUMNS = [
  "Workstream",
  "Trace share",
  "Token share",
  "Spend share",
];
const RETRY_NOTE =
  "Retry candidates are inferred from ordered tool calls after a failure. They are not confirmed retries or measured savings.";

export function ReportDocument({
  report,
  onOpenTrace,
}: {
  report: Report;
  onOpenTrace: (trace: TraceRef) => void;
}) {
  const { metrics, document } = report;
  if (!metrics || !document)
    return (
      <p role="alert">This report does not contain a completed document.</p>
    );
  const cost = report.template === "cost";
  const workstreamRows = cost ? workstreams(metrics) : [];
  const changes = document.sections
    .map((section, index) => ({ section, index }))
    .filter(({ section }) => section.recommendation.trim());
  const highlights = [
    ["Matching traces", count(metrics.traces)],
    ...(cost
      ? [
          [
            "Recorded spend",
            metrics.recorded_spend_usd === null
              ? "Not available"
              : money(metrics.recorded_spend_usd),
          ],
          ["Input tokens", count(metrics.input_tokens)],
        ]
      : [["Tool calls", count(metrics.tool_calls)]]),
    ["Failed tool calls", count(metrics.tool_failures)],
  ];
  return (
    <article className="max-w-4xl space-y-7 pb-8">
      <header className="space-y-3">
        <h2 className="max-w-3xl text-2xl font-semibold leading-snug tracking-tight sm:text-3xl">
          {report.question}
        </h2>
        <p className="text-sm leading-6 text-muted-foreground">
          {reportScope(report.request)}
        </p>
        {filters(report.request) && (
          <p className="break-words text-sm text-muted-foreground">
            {filters(report.request)}
          </p>
        )}
      </header>
      {document.incomplete_reason && (
        <aside
          aria-label="Review limits"
          className="space-y-1 border-l-2 border-amber-500/60 py-1 pl-4 text-sm leading-6"
        >
          <h3 className="font-medium">Review limits</h3>
          <p className="max-w-3xl text-muted-foreground">
            {document.incomplete_reason}
          </p>
        </aside>
      )}
      {changes.length > 0 ? (
        <section
          aria-label="Recommended changes"
          className="rounded-lg border bg-muted/15 px-5"
        >
          <h3 className="pt-5 text-base font-semibold">Recommended changes</h3>
          <ol className="divide-y">
            {changes.map(({ section, index }, position) => (
              <li key={index} className="flex gap-4 py-4">
                <span
                  aria-hidden
                  className="pt-0.5 text-sm text-muted-foreground tabular-nums"
                >
                  {position + 1}.
                </span>
                <div className="min-w-0 space-y-1">
                  <h4 className="text-sm font-semibold leading-6">
                    <a
                      href={`#report-finding-${index}`}
                      className="inline-flex items-center gap-2 hover:text-primary focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      {section.heading}
                      <ArrowUpRight
                        aria-hidden
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                    </a>
                  </h4>
                  <p className="max-w-3xl text-sm leading-6 text-muted-foreground">
                    {section.recommendation}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        </section>
      ) : (
        <p className="max-w-3xl text-base leading-7">{document.summary}</p>
      )}
      <section aria-label="Report measurements" className="space-y-4">
        <dl className="grid grid-cols-2 gap-x-6 gap-y-4 border-y py-5 sm:flex sm:flex-wrap sm:gap-x-10">
          {highlights.map(([label, value]) => (
            <div key={label}>
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="mt-1 text-xl font-semibold tracking-tight tabular-nums">
                {value}
              </dd>
            </div>
          ))}
        </dl>
        <p className="max-w-3xl text-sm leading-6 text-muted-foreground">
          {reportCoverage(report, metrics)}
          {cost &&
            ` Spend is recorded for ${count(metrics.traces_with_spend)} of ${count(metrics.traces)} traces.`}
        </p>
      </section>
      <div className="max-w-3xl space-y-8">
        {document.sections.map((section, index) => (
          <section
            id={`report-finding-${index}`}
            className="scroll-mt-6 space-y-3"
            key={index}
          >
            <h3 className="text-lg font-semibold tracking-tight">
              {section.heading}
            </h3>
            <p className="text-sm leading-7">{section.observation}</p>
            {section.verification && (
              <div className="border-l-2 border-primary/30 pl-4 text-sm leading-7">
                <p className="text-muted-foreground">
                  <span className="font-medium text-foreground">
                    Check the result:{" "}
                  </span>
                  {section.verification}
                </p>
              </div>
            )}
            <ul
              aria-label={`Evidence for ${section.heading}`}
              className="space-y-1 pt-1"
            >
              {Array.from(new Set(section.citations)).map((id) => {
                const citation = report.citations[id];
                return (
                  citation && (
                    <li key={id}>
                      <Button
                        size="sm"
                        variant="link"
                        className="h-auto max-w-full justify-start gap-2 px-0 py-1 text-left font-normal whitespace-normal"
                        onClick={() => onOpenTrace(ref(citation))}
                      >
                        <ArrowUpRight
                          aria-hidden
                          className="size-3.5 shrink-0"
                        />
                        <span className="break-words">
                          {citation.name.trim() || `Trace ${id + 1}`}
                        </span>
                      </Button>
                    </li>
                  )
                );
              })}
            </ul>
          </section>
        ))}
      </div>
      {workstreamRows.length > 0 && (
        <section className="space-y-3 border-t pt-6">
          <h3 className="font-semibold">Where the work and spend go</h3>
          <p className="text-sm text-muted-foreground">
            Shares of measured activity across the selected traces. Spend shares
            use recorded cost only.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr>
                  {WORKSTREAM_COLUMNS.map((column, index) => (
                    <th
                      scope="col"
                      key={column}
                      className={`border-b py-3 pr-4 font-medium text-muted-foreground ${index ? "text-right" : ""}`}
                    >
                      {column}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {workstreamRows.map(([name, ...cells]) => (
                  <tr key={name}>
                    <th scope="row" className="border-b py-3 pr-4 font-medium">
                      {name}
                    </th>
                    {cells.map((cell, index) => (
                      <td
                        key={WORKSTREAM_COLUMNS[index + 1]}
                        className="border-b py-3 pr-4 text-right tabular-nums"
                      >
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      <details className="space-y-4 border-t pt-5 text-sm">
        <summary className="cursor-pointer font-medium">
          Scope, instructions, and measurement details
        </summary>
        <div className="space-y-5 pt-4 text-muted-foreground">
          {changes.length > 0 && (
            <p className="leading-6">{document.summary}</p>
          )}
          <p>
            Generated {date(report.created_at)}. {availability(metrics)}
          </p>
          {report.request.instructions && (
            <div className="space-y-2">
              <h3 className="font-medium text-foreground">
                What this report looked for
              </h3>
              <p className="whitespace-pre-line leading-6">
                {report.request.instructions}
              </p>
            </div>
          )}
          <dl className="grid gap-x-8 gap-y-2 sm:grid-cols-2">
            {figures(metrics).map(([label, value]) => (
              <div className="flex justify-between gap-4" key={label}>
                <dt>{label}</dt>
                <dd className="text-right text-foreground tabular-nums">
                  {value}
                </dd>
              </div>
            ))}
          </dl>
          <p className="leading-6">{RETRY_NOTE}</p>
        </div>
      </details>
    </article>
  );
}

const markdownText = (value: string) =>
  value.replace(/[\r\n]+/g, " ").replace(/[\\`*_{}[\]<>()#+!|]/g, "\\$&");

export function reportMarkdown(
  report: Report,
  location: Pick<Location, "origin" | "pathname" | "search">,
) {
  const { metrics, document } = report;
  if (!metrics || !document) return "";
  const changes = document.sections.filter((section) =>
    section.recommendation.trim(),
  );
  const workstreamRows = report.template === "cost" ? workstreams(metrics) : [];
  const rows = (entries: string[][]) =>
    entries.map((row) => `| ${row.map(markdownText).join(" | ")} |`);
  return [
    `# ${markdownText(report.question)}`,
    "",
    `Agents: ${markdownText(report.request.agents.join(", ") || "All agents")}`,
    "",
    `Time window (UTC): ${report.request.start} to ${report.request.end}`,
    "",
    ...(filters(report.request)
      ? [`Filters: ${markdownText(filters(report.request))}`, ""]
      : []),
    ...(document.incomplete_reason
      ? [`> Review limits: ${markdownText(document.incomplete_reason)}`, ""]
      : []),
    ...(changes.length
      ? [
          "## Recommended changes",
          "",
          ...changes.flatMap((section, index) => [
            `${index + 1}. **${markdownText(section.heading)}** ${markdownText(section.recommendation)}`,
            "",
          ]),
        ]
      : [markdownText(document.summary), ""]),
    reportCoverage(report, metrics),
    "",
    ...document.sections.flatMap(
      ({ heading, observation, verification, citations }) => [
        `## ${markdownText(heading)}`,
        "",
        markdownText(observation),
        "",
        ...(verification
          ? [`**How to check:** ${markdownText(verification)}`, ""]
          : []),
        ...Array.from(new Set(citations)).flatMap((id) => {
          const citation = report.citations[id];
          return citation
            ? [
                `- [${markdownText(citation.name.trim() || `Trace ${id + 1}`)}](<${traceShareUrl(ref(citation), location)}>)`,
              ]
            : [];
        }),
        "",
      ],
    ),
    ...(workstreamRows.length > 0
      ? [
          "## Where the work and spend go",
          "",
          "Shares of measured activity. Spend shares use recorded cost only.",
          "",
          ...rows([
            WORKSTREAM_COLUMNS,
            WORKSTREAM_COLUMNS.map(() => "---"),
            ...workstreamRows,
          ]),
          "",
        ]
      : []),
    "## Measurement details",
    "",
    `Generated: ${report.created_at}`,
    "",
    availability(metrics),
    "",
    ...figures(metrics).map(([label, value]) => `- ${label}: ${value}`),
    "",
    RETRY_NOTE,
    "",
    ...(report.request.instructions
      ? [
          "## Report instructions",
          "",
          markdownText(report.request.instructions),
          "",
        ]
      : []),
  ].join("\n");
}

export function downloadReport(report: Report) {
  const blob = new Blob([reportMarkdown(report, window.location)], {
    type: "text/markdown;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `lens-report-${report.id}.md`;
  link.click();
  URL.revokeObjectURL(url);
}
