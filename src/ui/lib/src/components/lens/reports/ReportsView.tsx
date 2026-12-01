"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, Copy, Download, Loader2, Plus } from "lucide-react";
import { useState } from "react";
import { fetchClient } from "../../../lib/http/api";
import { authHeaders } from "../../../lib/http/authHeaders";
import { Button } from "../../ui/button";
import { Skeleton } from "../../ui/skeleton";
import { useLensAccessToken } from "../data/LensServices";
import { useReportRoute } from "../route";
import type { TraceRef } from "../traces/routing";
import { LensPageHeader } from "../ui/LensPageHeader";
import { ReportDocument, downloadReport, reportScope } from "./ReportDocument";
import { ReportForm } from "./ReportForm";
import { ReportProgress } from "./ReportProgress";
import { CUSTOM_REPORT, REPORT_PRESETS } from "./templates";
import { type Report, type ReportListing, type ReportRequest, type ReportSummary } from "./types";

interface Props {
  agents: string[];
  initialAgent?: string;
  active?: boolean;
  demo: boolean;
  readOnly: boolean;
  onConfigure: () => void;
  onOpenTrace: (trace: TraceRef) => void;
}

function Problem({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div role="alert" className="space-y-3 text-sm">
      <p>{message}</p>
      {retry && (
        <Button variant="outline" onClick={retry}>
          Try again
        </Button>
      )}
    </div>
  );
}

function ReportList({
  reports,
  label,
  onOpen,
}: {
  reports: ReportSummary[];
  label: string;
  onOpen: (id: string) => void;
}) {
  if (reports.length === 0) return null;
  return (
    <section className="space-y-3">
      <h2 className="lens-section-label">
        {label} <span className="ml-1 text-muted-foreground">{reports.length}</span>
      </h2>
      <ul aria-label={label} className="divide-y border-y">
        {reports.map((report) => (
          <li key={report.id}>
            <button
              type="button"
              onClick={() => onOpen(report.id)}
              className="group flex w-full items-center justify-between gap-4 py-4 text-left hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span className="min-w-0 space-y-1">
                <span className="block text-sm font-medium leading-6">{report.question}</span>
                <span className="block text-xs text-muted-foreground">
                  {new Date(report.created_at).toLocaleString(undefined, {
                    month: "short",
                    day: "numeric",
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </span>
              </span>
              {report.status === "running" ? (
                <Loader2 aria-label="Generating" className="size-4 shrink-0 animate-spin text-muted-foreground" />
              ) : (
                <ArrowRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              )}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ReportsView({ agents, initialAgent, active = true, demo, readOnly, onConfigure, onOpenTrace }: Props) {
  const route = useReportRoute();
  const accessToken = useLensAccessToken();
  const headers = authHeaders(accessToken);
  const cache = useQueryClient();
  const key = ["reports", accessToken] as const;
  const preset =
    REPORT_PRESETS.find((item) => item.id === route.template) ?? (route.template === "custom" ? CUSTOM_REPORT : null);
  const [initial, setInitial] = useState<ReportRequest>();
  const [copyMessage, setCopyMessage] = useState("");
  const listing = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const { data } = await fetchClient.GET("/lens/admin/reports", {
        headers,
        signal,
      });
      if (!data) throw new Error("Reports could not be loaded. Try again.");
      return data;
    },
    enabled: !demo && active,
    staleTime: 0,
    refetchInterval: (query) =>
      query.state.status !== "error" && query.state.data?.reports.some((report) => report.status === "running")
        ? 2500
        : false,
  });
  const detail = useQuery({
    queryKey: [...key, route.report],
    queryFn: async ({ signal }) => {
      const { data } = await fetchClient.GET("/lens/admin/reports/{id}", {
        headers,
        signal,
        params: { path: { id: route.report ?? "" } },
      });
      if (!data) throw new Error("This report could not be loaded. Try again.");
      return data;
    },
    enabled: !demo && active && Boolean(route.report),
    staleTime: 0,
    refetchInterval: (query) =>
      query.state.status !== "error" && query.state.data?.status === "running" ? 1500 : false,
  });
  const run = useMutation({
    mutationFn: async (body: ReportRequest) => {
      const { data } = await fetchClient.POST("/lens/admin/reports", {
        headers,
        body,
      });
      if (!data) throw new Error("The report could not be started. Try again.");
      return data;
    },
    onSuccess: (created) => {
      setCopyMessage("");
      route.select(created.id);
      cache.setQueryData<ReportListing>(key, (prior) =>
        prior ? { ...prior, reports: [created, ...prior.reports] } : prior,
      );
      void cache.invalidateQueries({ queryKey: key });
      setInitial(undefined);
    },
  });
  const back = () => {
    route.select(null);
    setInitial(undefined);
    setCopyMessage("");
    run.reset();
  };
  const generate = () => {
    setCopyMessage("");
    setInitial(undefined);
    run.reset();
    route.generate();
  };
  const retry = (report: Report) => {
    setCopyMessage("");
    setInitial(report.request);
    const previous =
      REPORT_PRESETS.find((item) => item.instructions === report.request.instructions) ??
      REPORT_PRESETS.find((item) => item.template !== "custom" && item.template === report.template) ??
      CUSTOM_REPORT;
    run.reset();
    route.choose(previous.id);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopyMessage("Link copied. People with access to Reports can open it.");
    } catch {
      setCopyMessage("Could not copy the link. Copy it from the address bar.");
    }
  };
  const reports = demo ? [] : (listing.data?.reports ?? []);
  const isDetail = !demo && Boolean(route.report);
  const creating = !isDetail && (route.generating || reports.length === 0);
  const configured = Boolean(listing.data?.configured);
  const report = detail.data;
  const canRun = !readOnly && !demo;
  return (
    <>
      <LensPageHeader page="reports" title="Reports" />
      <div className="lens-page-body">
        <div className="mx-auto w-full max-w-5xl space-y-6 py-2">
          {isDetail ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <Button variant="ghost" size="sm" onClick={back}>
                  <ArrowLeft aria-hidden />
                  All reports
                </Button>
                {report?.status === "completed" && (
                  <div className="flex flex-wrap gap-2">
                    <Button variant="outline" size="sm" onClick={() => void copy()}>
                      <Copy aria-hidden />
                      Copy link
                    </Button>
                    <Button variant="outline" size="sm" onClick={() => downloadReport(report)}>
                      <Download aria-hidden />
                      Download Markdown
                    </Button>
                    {canRun && (
                      <Button variant="outline" size="sm" onClick={() => retry(report)}>
                        Run again
                      </Button>
                    )}
                  </div>
                )}
              </div>
              {copyMessage && (
                <p role="status" className="text-sm text-muted-foreground">
                  {copyMessage}
                </p>
              )}
              {detail.isError ? (
                <Problem message={detail.error.message} retry={() => void detail.refetch()} />
              ) : !report ? (
                <Skeleton aria-label="Loading report" className="h-60" />
              ) : report.status === "completed" ? (
                <ReportDocument report={report} onOpenTrace={onOpenTrace} />
              ) : (
                <div className="max-w-3xl space-y-6">
                  <div className="space-y-2">
                    <h2 className="text-xl font-semibold leading-8 tracking-tight">{report.question}</h2>
                    <p className="text-sm text-muted-foreground">{reportScope(report.request)}</p>
                  </div>
                  {report.status === "running" ? (
                    <ReportProgress report={report} reports={reports} active={active} />
                  ) : (
                    <div className="space-y-4 border-y py-6">
                      <h3 className="font-medium">This report could not finish</h3>
                      <Problem message={report.error ?? "Try again with the same question and scope."} />
                      {canRun && <Button onClick={() => retry(report)}>Edit and try again</Button>}
                    </div>
                  )}
                </div>
              )}
            </>
          ) : !demo && listing.isPending ? (
            <Skeleton aria-label="Loading reports" className="h-60" />
          ) : !demo && listing.isError ? (
            <Problem message={listing.error.message} retry={() => void listing.refetch()} />
          ) : creating ? (
            <>
              {(reports.length > 0 || preset) && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={
                    preset
                      ? () => {
                          route.generate();
                          setInitial(undefined);
                          run.reset();
                        }
                      : back
                  }
                >
                  <ArrowLeft aria-hidden />
                  {preset ? "All templates" : "All reports"}
                </Button>
              )}
              <div className="space-y-2">
                <h2 className="text-xl font-semibold tracking-tight">{preset ? preset.title : "Generate report"}</h2>
                <p className="text-sm text-muted-foreground">
                  {preset
                    ? `Run on ${preset.audience.toLowerCase()}. Edit the question and instructions to fit your team.`
                    : "Choose what you want to learn, then select the agents and sessions to review."}
                </p>
              </div>
              {!configured && !demo && (
                <div className="flex flex-wrap items-center justify-between gap-3 border-y py-3 text-sm">
                  <p>
                    {readOnly
                      ? "An administrator needs to connect an analysis model before generating reports."
                      : "Connect an analysis model to generate reports. You can choose a template first."}
                  </p>
                  {!readOnly && (
                    <Button variant="outline" size="sm" onClick={onConfigure}>
                      Set up analysis
                    </Button>
                  )}
                </div>
              )}
              {readOnly && !demo && configured && (
                <p className="text-sm text-muted-foreground">
                  An administrator can generate reports. Completed reports are available to read here.
                </p>
              )}
              {preset ? (
                <ReportForm
                  key={`${preset.id}:${initial?.start ?? "new"}`}
                  preset={preset}
                  initial={initial}
                  initialAgent={initialAgent}
                  agents={agents}
                  active={active}
                  configured={configured}
                  readOnly={readOnly}
                  demo={demo}
                  pending={run.isPending}
                  error={run.error}
                  onRun={(request) => run.mutate(request)}
                />
              ) : (
                <>
                  <div className="grid gap-3 md:grid-cols-2" aria-label="Report templates">
                    {REPORT_PRESETS.map((item) => (
                      <button
                        type="button"
                        key={item.id}
                        onClick={() => route.choose(item.id)}
                        className="lens-panel group flex items-start justify-between gap-4 p-5 text-left transition-colors hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring"
                      >
                        <span className="space-y-2">
                          <span className="block text-sm font-medium">{item.title}</span>
                          <span className="block text-sm leading-6 text-muted-foreground">{item.question}</span>
                          <span className="block text-xs text-muted-foreground">
                            Run on {item.audience.toLowerCase()}
                          </span>
                        </span>
                        <ArrowRight aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                      </button>
                    ))}
                  </div>
                  <Button
                    variant="outline"
                    className="h-auto w-full justify-start gap-3 px-5 py-4 text-left"
                    onClick={() => route.choose(CUSTOM_REPORT.id)}
                  >
                    <Plus aria-hidden />
                    <span>
                      <span className="block font-medium">Write your own question</span>
                      <span className="mt-1 block whitespace-normal text-sm font-normal text-muted-foreground">
                        Give Lens the question and instructions you want it to investigate.
                      </span>
                    </span>
                  </Button>
                </>
              )}
            </>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-muted-foreground">Answers and recommendations from your agent traces.</p>
                {canRun && (
                  <Button onClick={generate}>
                    <Plus aria-hidden />
                    Generate report
                  </Button>
                )}
              </div>
              <ReportList
                reports={reports.filter((item) => item.status === "running")}
                label="In progress"
                onOpen={route.select}
              />
              <ReportList
                reports={reports.filter((item) => item.status === "completed")}
                label="Completed reports"
                onOpen={route.select}
              />
              <ReportList
                reports={reports.filter((item) => item.status === "failed")}
                label="Needs attention"
                onOpen={route.select}
              />
            </>
          )}
        </div>
      </div>
    </>
  );
}
