"use client";

import { useState } from "react";
import { parseAsString, useQueryState } from "nuqs";
import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import type { TimeWindow } from "../../shared/timeRange/timeRange";
import { Button } from "../../ui/button";
import { Tabs, TabsList, TabsTrigger } from "../../ui/tabs";
import { useProfilesApi } from "../data/LensServices";
import { otlpUsage, usageNdjson } from "./enrichedUsage";

const destinations = {
  otlp: { label: "OTLP logs", format: "POST /v1/logs · application/json" },
  webhook: {
    label: "Webhook",
    format: "POST to your endpoint · application/json",
  },
  s3: { label: "S3", format: "Write to your bucket · JSON Lines" },
} as const;

export function UsageExport({
  agent,
  window,
  generation,
}: {
  agent: string;
  window: TimeWindow;
  generation: number | undefined;
}) {
  const api = useProfilesApi();
  const [harness] = useQueryState("flow_harness", parseAsString);
  const [destination, setDestination] =
    useState<keyof typeof destinations>("otlp");
  const query = useQuery({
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
  const events =
    query.data
      ?.map(({ event }) => event)
      .filter(
        (event) => harness === null || (event.harness ?? "") === harness,
      ) ?? [];
  const sample = events[0];
  const payload = !sample
    ? ""
    : destination === "s3"
      ? usageNdjson(events.slice(0, 2))
      : JSON.stringify(
          destination === "otlp" ? otlpUsage(sample) : sample,
          null,
          2,
        );
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([usageNdjson(events)], { type: "application/x-ndjson" }),
    );
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "enriched-usage-events.ndjson";
    anchor.click();
    globalThis.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <section
      className="lens-panel space-y-3 p-4"
      aria-label="Enriched event export"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="font-semibold">Export enriched events</h3>
          <p className="text-xs text-muted-foreground">
            Use the same work types, outcomes, tokens and cost in an external
            dashboard
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={!events.length}
          onClick={download}
        >
          <Download aria-hidden /> Download {events.length || "sample"} events
          (.ndjson)
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {api.flowSamples
          ? "Synthetic events for the selected agent, time range and harness. Preview only; no destination is configured"
          : "Live enriched-event delivery and download are not configured. Switch to demo data to preview the payloads"}
      </p>
      {api.flowSamples && query.isPending && (
        <p role="status">Loading sample events…</p>
      )}
      {query.error && (
        <p role="alert">Could not load sample events. {query.error.message}</p>
      )}
      {sample && (
        <Tabs
          value={destination}
          onValueChange={(value) => {
            if (value === "otlp" || value === "webhook" || value === "s3")
              setDestination(value);
          }}
        >
          <TabsList aria-label="Export destination">
            {Object.entries(destinations).map(([id, item]) => (
              <TabsTrigger key={id} value={id}>
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
          <div className="min-w-0 rounded-md border">
            <p className="border-b bg-muted px-3 py-2 font-mono text-xs">
              {destinations[destination].format}
            </p>
            <pre
              aria-label="Sample event payload"
              className="max-h-96 overflow-auto whitespace-pre-wrap break-all p-3 font-mono text-xs"
            >
              {payload}
            </pre>
          </div>
        </Tabs>
      )}
    </section>
  );
}
