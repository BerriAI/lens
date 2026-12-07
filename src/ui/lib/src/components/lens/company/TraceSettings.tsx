"use client";

import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { paths } from "../../../lib/http/schema";
import { apiClient } from "../../../lib/http/requests";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../ui/button";
import { useLensAccessToken } from "../data/LensServices";
import { TracingKeyList } from "../onboarding/tracing/TracingKeysDialog";
import { DateRange, type Period } from "./DateRange";

const sourcesPath = "/lens/company/trace-sources";
type Sources =
  paths[typeof sourcesPath]["get"]["responses"][200]["content"]["application/json"];

export function TraceSettings({
  canScope,
  period,
  today,
  setPeriod,
  openTraces,
}: {
  canScope: boolean;
  period: Period;
  today: string;
  setPeriod: (next: Period) => void;
  openTraces: (agent?: string) => void;
}) {
  const token = useLensAccessToken();
  const scope = canScope ? "all" : "self";
  const sources = useQuery({
    queryKey: ["traceSources", token, scope, period.start, period.end],
    queryFn: ({ signal }) =>
      apiClient.get<Sources>(sourcesPath, {
        accessToken: token,
        signal,
        query: {
          scope,
          ...period,
        } satisfies paths[typeof sourcesPath]["get"]["parameters"]["query"],
        timeoutMs: 15_000,
      }),
    staleTime: 60_000,
    retry: false,
  });
  return (
    <>
      <section aria-label="Trace sources" className="space-y-3 py-5 first:pt-0">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h2 className="text-base font-semibold">Trace sources</h2>
          <div className="flex flex-wrap items-center gap-2">
            <DateRange period={period} today={today} apply={setPeriod} />
            <Button size="sm" variant="outline" onClick={() => openTraces()}>
              View all traces
            </Button>
          </div>
        </div>
        {sources.isPending ? (
          <p role="status" className="text-sm text-muted-foreground">
            Loading trace sources…
          </p>
        ) : sources.isError ? (
          <p role="alert" className="text-sm">
            Could not load trace sources.{" "}
            <Button
              variant="link"
              size="sm"
              onClick={() => void sources.refetch()}
            >
              Retry
            </Button>
          </p>
        ) : !sources.data.length ? (
          <p className="text-sm text-muted-foreground">
            No trace sources in this date range.
          </p>
        ) : (
          <SourceList sources={sources.data} open={openTraces} />
        )}
      </section>
      {canScope && (
        <section aria-label="Tracing keys" className="py-5">
          <TracingKeyList heading="Tracing keys" />
        </section>
      )}
    </>
  );
}

function SourceList({
  sources,
  open,
}: {
  sources: Sources;
  open: (agent: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? sources : sources.slice(0, 5);
  return (
    <>
      <ul>
        {visible.map((source) => (
          <li key={source.name}>
            <button
              type="button"
              onClick={() => open(source.name)}
              className="group flex min-h-9 w-full min-w-0 items-center justify-between gap-3 rounded-sm px-1 text-left text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span className="min-w-0 break-words group-hover:underline">
                {source.name}
              </span>
              <span className="flex shrink-0 items-center gap-2 text-muted-foreground">
                {source.runs.toLocaleString()}{" "}
                {source.runs === 1 ? "trace" : "traces"}
                <ChevronRight aria-hidden="true" className="size-3.5" />
              </span>
            </button>
          </li>
        ))}
      </ul>
      {sources.length > 5 && (
        <Button size="sm" variant="link" onClick={() => setExpanded(!expanded)}>
          {expanded
            ? "Show fewer sources"
            : "Show all " + sources.length + " sources"}
        </Button>
      )}
    </>
  );
}
