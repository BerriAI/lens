"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight } from "lucide-react";
import type { TimeWindow } from "../../shared/timeRange/timeRange";
import { Button } from "../../ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "../../ui/sheet";
import { useLensAccessToken, useProfilesApi } from "../data/LensServices";
import { useOpenSourceTrace } from "../route";
import { useTracesApi } from "../traces/api";
import { boundPrompt, boundToolNames } from "./enrichedUsage";
import { formatCount, formatUsd, modelLabel } from "./profilesData";
import type { ProfilesFlow } from "./schemas";

export interface WorkTypeSelection {
  id: string;
  model?: string;
}

export function ClassifiedFlowRuns({
  agent,
  window,
  signalId,
  harness,
  selection,
  flow,
  generation,
  onClose,
}: {
  agent: string;
  window: TimeWindow;
  signalId: string | null;
  harness: string | null;
  selection: WorkTypeSelection;
  flow: ProfilesFlow;
  generation: number | undefined;
  onClose: () => void;
}) {
  const api = useProfilesApi();
  const traces = useTracesApi(useLensAccessToken());
  const openTrace = useOpenSourceTrace();
  const [selected, setSelected] = useState<string | null>(null);
  const samples = useQuery({
    queryKey: [
      "lens",
      "profile-flow-samples",
      api.scope,
      window,
      agent,
      generation,
    ],
    queryFn: () => api.flowSamples!(window, agent),
    enabled: !!api.flowSamples,
  });
  const detail = useQuery({
    queryKey: [
      "lens",
      "profile-flow-runs",
      api.scope,
      window,
      agent,
      selection,
      harness,
      signalId,
    ],
    queryFn: ({ signal }) =>
      api.detail(window, agent, selection.id, signal, signalId, {
        model: selection.model,
        harness: harness ?? undefined,
      }),
    enabled: !api.flowSamples,
  });
  const matching = samples.data?.filter(
    ({ event, column }) =>
      event.work_type.id === selection.id &&
      (!selection.model || column === selection.model) &&
      (harness === null || (event.harness ?? "") === harness),
  );
  const demo = matching?.find(({ event }) => event.event_id === selected);
  const run = detail.data?.runs.find(
    (item) => (item.trace_ref || item.trace_id) === selected,
  );
  const trace = useQuery({
    queryKey: [
      "lens",
      "profile-flow-trace",
      api.scope,
      run?.trace_ref || run?.trace_id,
    ],
    queryFn: () => traces.trace(run!.trace_id, run!.trace_ref || undefined),
    enabled: !!run,
  });
  const name =
    flow.profiles.find(({ profile_id }) => profile_id === selection.id)?.name ??
    selection.id;
  const prompt = demo?.prompt ?? boundPrompt(run?.input_preview ?? "");
  const toolNames =
    demo?.event.classification.tool_names ??
    boundToolNames(
      trace.data?.spans
        .filter(({ type }) => type === "tool")
        .map(({ name }) => name) ?? [],
    );
  const target = demo
    ? { traceId: demo.event.session_id, traceRef: "" }
    : run
      ? { traceId: run.trace_id, traceRef: run.trace_ref }
      : null;
  const query = api.flowSamples ? samples : detail;
  const results =
    matching?.map(({ event }) => ({
      key: event.event_id,
      session: event.session_id,
      model: event.model,
      usage: `${formatCount(event.tokens.input + event.tokens.output)} tokens · ${formatUsd(event.cost_usd) ?? "Cost unavailable"}`,
    })) ??
    detail.data?.runs.map((item) => ({
      key: item.trace_ref || item.trace_id,
      session: item.trace_id,
      model: item.input_preview,
      usage: item.resolved
        ? `${formatCount(item.request_count)} requests · ${formatUsd(item.spend_usd) ?? "Cost unavailable"}`
        : "Usage unavailable",
    }));
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
        <SheetHeader>
          <SheetTitle>
            {selected ? "Classifier evidence" : "Classified runs"}
          </SheetTitle>
          <SheetDescription>
            {name}
            {selection.model &&
              ` · ${modelLabel(selection.model, flow.models).name}`}
            {api.flowSamples && " · Synthetic usage"}
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-3 px-4 pb-4">
          {selected && target ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setSelected(null)}
              >
                <ArrowLeft aria-hidden /> Back to runs
              </Button>
              <p className="break-all font-mono text-xs">{target.traceId}</p>
              <dl className="lens-panel space-y-3 p-3 text-sm">
                <div>
                  <dt className="text-xs text-muted-foreground">
                    Classifier confidence
                  </dt>
                  <dd>
                    {demo?.event.classification.confidence == null
                      ? "Not recorded"
                      : `${Math.round(demo.event.classification.confidence * 100)}%`}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Rationale</dt>
                  <dd>
                    {demo?.event.classification.rationale ?? "Not recorded"}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {demo
                      ? "First user prompt (bounded preview)"
                      : "Captured input preview"}
                  </dt>
                  <dd className="break-words whitespace-pre-wrap">
                    {prompt || "Not captured"}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {demo
                      ? "Tool names"
                      : "Captured tool names (first trace page)"}
                  </dt>
                  <dd>
                    {trace.isFetching
                      ? "Loading…"
                      : toolNames.join(", ") || "Not available"}
                  </dd>
                </div>
              </dl>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  onClose();
                  openTrace({ agent, ...target, spanId: "" });
                }}
              >
                {demo ? "Open sample trace" : "Open trace"}
              </Button>
            </>
          ) : (
            <>
              {query.isPending && (
                <p role="status" className="text-xs text-muted-foreground">
                  Loading matching runs…
                </p>
              )}
              {query.error && (
                <p role="alert" className="text-sm text-destructive">
                  Could not load matching runs. {query.error.message}
                </p>
              )}
              {results?.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  No matching runs in this selection
                </p>
              )}
              <ul className="divide-y">
                {results?.map((item) => (
                  <li key={item.key}>
                    <button
                      type="button"
                      className="flex w-full items-center justify-between gap-3 px-2 py-2 text-left hover:bg-muted"
                      onClick={() => setSelected(item.key)}
                    >
                      <span className="min-w-0">
                        <span className="block truncate font-mono text-xs">
                          {item.session}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {item.model} · {item.usage}
                        </span>
                      </span>
                      <ChevronRight
                        aria-hidden
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
