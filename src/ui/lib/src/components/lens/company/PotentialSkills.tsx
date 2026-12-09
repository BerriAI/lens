"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { apiClient } from "../../../lib/http/requests";
import { copyToClipboard } from "../../../utils/dataUtils";
import { Button } from "../../ui/button";
import { dayMs, isoDay } from "./DateRange";
import type { DailySkills } from "./types";
import { includesOwner, type DemoEntry } from "./demo";

const number = (value: number) => value.toLocaleString();
const counted = (n: number, noun: string) =>
  number(n) +
  " " +
  (n === 1 ? noun : noun === "person" ? "people" : noun + "s");
function download(text: string) {
  const url = URL.createObjectURL(
    new Blob([text], { type: "text/markdown;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "SKILL.md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function demoSkills(
  entries: DemoEntry[],
  scope: string,
  date: string,
): DailySkills {
  const end = Date.parse(date);
  const start = end - 7 * dayMs;
  const rows = entries.filter(
    (row) => includesOwner(row, scope) && row.time >= start && row.time < end,
  );
  const repeats = new Map<string, DemoEntry[]>();
  for (const row of rows)
    repeats.set(row.title, [...(repeats.get(row.title) ?? []), row]);
  const clusters = [...repeats.values()]
    .filter((group) => group.length > 1)
    .sort((a, b) => b.length - a.length);
  const group = clusters.find((rows) => {
    if (scope === "all")
      return (
        new Set(rows.map((r) => r.team)).size > 1 &&
        new Set(rows.map((r) => r.person)).size > 1
      );
    if (scope.startsWith("team:"))
      return new Set(rows.map((r) => r.person)).size > 1;
    return true;
  });
  const title = group?.[0].title ?? "";
  const skill =
    title && group
      ? {
          title,
          text:
            "---\nname: repeated-work\ndescription: " +
            JSON.stringify("Use when the user asks to " + title.toLowerCase()) +
            "\n---\n\n# " +
            title +
            "\n\nConfirm the scope, run the requested workflow, and show the result alongside its supporting evidence.\n",
          evidence: {
            trace_count: group.length,
            user_count: new Set(group.map((r) => r.person)).size,
            team_count: new Set(group.map((r) => r.team)).size,
            input_tokens: Math.ceil(title.length / 4) * group.length,
            examples: group.slice(0, 3).map((r) => ({
              trace_id: r.id,
              trace_ref: r.id,
              instruction: r.title,
              input_tokens: Math.ceil(r.title.length / 4),
            })),
          },
          token_estimate: {
            tokens_per_30_days: 0,
            skill_tokens: 0,
            method: "Demo estimates are unavailable.",
          },
        }
      : null;
  return {
    date,
    status: "ready",
    window: { start: isoDay(start), end: isoDay(end - dayMs) },
    eligible_trace_count: rows.length,
    cluster_count: clusters.length,
    reason: skill
      ? null
      : clusters.length
        ? "no_audience_match"
        : "no_cohesive_cluster",
    skill,
  };
}

export function PotentialSkills({
  scope,
  token,
  today,
  date,
  setDate,
  sample,
  openTrace,
}: {
  scope: string;
  token: string;
  today: string;
  date: string;
  setDate: (date: string) => void;
  sample: DemoEntry[] | null;
  openTrace: (id: string, ref: string) => void;
}) {
  const query = useQuery({
    queryKey: ["company-skills", token, scope, date],
    queryFn: ({ signal }) =>
      apiClient.get<DailySkills>("/lens/company/skills", {
        accessToken: token,
        query: { scope, date },
        signal,
        timeoutMs: 15_000,
      }),
    enabled: !sample,
    staleTime: 15_000,
    retry: false,
    refetchInterval: (q) =>
      q.state.data?.status === "pending" || q.state.data?.status === "running"
        ? 15_000
        : date === today &&
            (q.state.data?.status === "paused" ||
              (q.state.data?.status === "failed" && q.state.data.retrying !== false))
          ? 60_000
          : false,
  });
  const report = sample ? demoSkills(sample, scope, date) : query.data;
  const [copyError, setCopyError] = useState(false);
  const organization = scope === "all";
  const team = scope.startsWith("team:");
  const audience = organization
    ? "the organization"
    : team
      ? "this team"
      : "this person";
  const audienceLabel = organization
    ? "Organization-wide"
    : scope === "self"
      ? "For you"
      : "For " + scope.replace(/^(team|user):/, "");
  const countsReady = report?.status === "ready";
  const skill = report?.skill;
  const examples = new Map<
    string,
    NonNullable<DailySkills["skill"]>["evidence"]["examples"]
  >();
  for (const example of skill?.evidence.examples ?? []) {
    const group = examples.get(example.instruction);
    if (group) group.push(example);
    else examples.set(example.instruction, [example]);
  }
  const netTokens = skill?.token_estimate.net_tokens_per_30_days;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-muted/25 px-4 py-2 text-sm">
        <span>
          {audienceLabel} ·{" "}
          {countsReady
            ? counted(report.cluster_count, "cluster") +
              " across " +
              counted(report.eligible_trace_count, "trace")
            : "Daily skill discovery"}
        </span>
        <input
          aria-label="Skill date (UTC)"
          type="date"
          max={today}
          value={date}
          className="bg-transparent text-xs"
          onChange={(e) => {
            if (e.target.value) void setDate(e.target.value);
          }}
        />
      </div>
      {!sample && query.isError ? (
        <p role="alert" className="text-sm">
          Could not load potential skills.{" "}
          <Button
            variant="outline"
            size="sm"
            onClick={() => void query.refetch()}
          >
            Retry
          </Button>
        </p>
      ) : !report ? (
        <p role="status" className="text-sm text-muted-foreground">
          Loading potential skills…
        </p>
      ) : report.status !== "ready" ? (
        <p role="status" className="text-sm text-muted-foreground">
          {
            {
              unavailable: "No skill discovery was recorded for this day.",
              pending: "Waiting for daily skill discovery.",
              running: "Looking for repeated instructions in your traces…",
              failed: report.retrying
                ? report.reason === "rate_limited"
                  ? "Model rate limit reached. Lens will retry automatically."
                  : "Skill discovery was interrupted. Lens will retry automatically."
                : "Skill discovery did not finish for this day.",
              unconfigured: "Set up your models to enable skill discovery.",
              paused: "Background analysis is paused.",
            }[report.status]
          }
        </p>
      ) : !skill ? (
        <section className="lens-panel space-y-1 p-5">
          <h2 className="font-semibold">No skill suggested for this day</h2>
          <p className="text-sm text-muted-foreground">
            {report.reason === "too_few_sessions"
              ? "There were too few traces with user input in the previous seven days."
              : report.reason === "evidence_removed"
                ? "The supporting traces are no longer available for this audience."
                : report.reason === "no_audience_match"
                  ? "The repeated instructions did not support a reusable skill for " +
                    audience +
                    "."
                  : "Lens looks for instructions that recur across separate traces."}
          </p>
        </section>
      ) : (
        <section className="lens-panel space-y-5 p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold">{skill.title}</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Repeated in {counted(skill.evidence.trace_count, "trace")}{" "}
                {organization && skill.evidence.team_count > 1
                  ? "across " + counted(skill.evidence.team_count, "team")
                  : team || organization
                    ? "from " + counted(skill.evidence.user_count, "person")
                    : "from this person"}
                .
              </p>
            </div>
            <Button size="sm" onClick={() => download(skill.text)}>
              Download SKILL.md
            </Button>
          </div>
          <div className="flex flex-wrap gap-x-10 gap-y-2 border-y py-4">
            <div>
              <strong className="block">
                {number(skill.evidence.input_tokens)}
              </strong>
              <span className="text-sm text-muted-foreground">
                Estimated repeated instruction tokens
              </span>
            </div>
            {!sample && netTokens !== undefined && (
              <div>
                <strong className="block">{number(Math.abs(netTokens))}</strong>
                <span className="text-sm text-muted-foreground">
                  {netTokens < 0
                    ? "Additional tokens per 30 days with skill"
                    : "Estimated tokens saved per 30 days"}
                </span>
              </div>
            )}
          </div>
          {!sample && (
            <p className="text-xs text-muted-foreground">
              {counted(skill.token_estimate.skill_tokens, "token")} to load this
              skill. {skill.token_estimate.method}
            </p>
          )}
          <div className="space-y-2">
            <h3 className="text-sm font-semibold">Supporting traces</h3>
            {Array.from(examples, ([instruction, [first, ...others]]) => (
              <div key={instruction} className="border-b py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="min-w-0 flex-[1_1_20rem] whitespace-pre-wrap break-words text-sm">
                    {instruction}
                  </p>
                  <Button
                    size="sm"
                    variant="link"
                    onClick={() => openTrace(first.trace_id, first.trace_ref)}
                  >
                    View trace
                  </Button>
                </div>
                {others.length > 0 && (
                  <details className="mt-1 text-xs text-muted-foreground">
                    <summary className="cursor-pointer">
                      Also seen in {counted(others.length, "other trace")}
                    </summary>
                    {others.map((example) => (
                      <Button
                        key={example.trace_ref}
                        size="sm"
                        variant="link"
                        onClick={() =>
                          openTrace(example.trace_id, example.trace_ref)
                        }
                      >
                        Trace {example.trace_id}
                      </Button>
                    ))}
                  </details>
                )}
              </div>
            ))}
          </div>
          <details>
            <summary className="cursor-pointer text-sm font-medium">
              Preview SKILL.md
            </summary>
            <pre className="my-3 max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 text-xs">
              {skill.text}
            </pre>
            <Button
              variant="outline"
              size="sm"
              onClick={async () =>
                setCopyError(
                  !(await copyToClipboard(skill.text, "Skill copied")),
                )
              }
            >
              Copy SKILL.md
            </Button>
            {copyError && (
              <p role="alert" className="text-sm">
                Could not copy. Use Download SKILL.md.
              </p>
            )}
          </details>
        </section>
      )}
    </>
  );
}
