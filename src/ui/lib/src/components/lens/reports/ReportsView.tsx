"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Copy, Download, Plus } from "lucide-react";
import { useState } from "react";
import { fetchClient } from "../../../lib/http/api";
import { authHeaders } from "../../../lib/http/authHeaders";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { Input } from "../../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { Skeleton } from "../../ui/skeleton";
import { Textarea } from "../../ui/textarea";
import { useLensAccessToken, useLensApi } from "../data/LensServices";
import { lensQueries } from "../data/queries";
import { configuredSignals } from "../model/signals";
import { useReportRoute } from "../route";
import type { TraceRef } from "../traces/routing";
import { LensPageHeader } from "../ui/LensPageHeader";
import { ReportDocument, downloadReport, money } from "./ReportDocument";
import { REPORT_TEMPLATES, type ReportPlan, type ReportRequest, type ReportTemplate } from "./types";

interface Props {
  agents: string[];
  demo: boolean;
  readOnly: boolean;
  onConfigure: () => void;
  onOpenTrace: (trace: TraceRef) => void;
}

const LABELS = { running: "Running", completed: "Completed", failed: "Failed" } as const;
const PERIODS = { "1": "Last 24 hours", "7": "Last 7 days", "30": "Last 30 days" } as const;
const EMPTY = { configured: false, reports: [] } as const;

function FieldSelect<T extends string>({
  label, value, options, onChange,
}: { label: string; value: T; options: Record<T, string>; onChange: (value: T) => void }) {
  return (
    <Select value={value} items={options} onValueChange={(next: T | null) => next && onChange(next)}>
      <SelectTrigger aria-label={label} className="w-full"><SelectValue /></SelectTrigger>
      <SelectContent>
        {(Object.keys(options) as T[]).map((key) => <SelectItem key={key} value={key}>{options[key]}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

function Problem({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-sm">
      <span>{message}</span>
      {retry && <Button variant="outline" size="sm" onClick={retry}>Retry</Button>}
    </div>
  );
}

function ReportForm({
  agents, onPlan, onRun, pending, error,
}: {
  agents: string[];
  onPlan: (request: ReportRequest) => Promise<ReportPlan | undefined>;
  onRun: (request: ReportRequest) => void;
  pending: boolean;
  error: Error | null;
}) {
  const api = useLensApi();
  const signals = useQuery(lensQueries.signalConfig(api));
  const [template, setTemplate] = useState<ReportTemplate>("cost");
  const [question, setQuestion] = useState("");
  const [period, setPeriod] = useState<keyof typeof PERIODS>("7");
  const [selected, setSelected] = useState<string[]>([]);
  const [signal, setSignal] = useState("");
  const [tagKey, setTagKey] = useState("");
  const [tagValue, setTagValue] = useState("");
  const [budget, setBudget] = useState("0.25");
  const [review, setReview] = useState<{ plan: ReportPlan; request: ReportRequest } | null>(null);
  const configured = configuredSignals(signals.data);
  const incomplete = (template === "custom" && !question.trim()) || Boolean(tagKey.trim()) !== Boolean(tagValue.trim());
  const validBudget = Number(budget) >= 0.000001 && Number(budget) <= 10;
  return (
    <form className="lens-panel max-w-2xl space-y-4 p-4" onSubmit={async (event) => {
      event.preventDefault();
      if (incomplete || !validBudget || pending) return;
      const end = Date.now();
      const request: ReportRequest = {
        template,
        question: question.trim(),
        start: new Date(end - Number(period) * 86_400_000).toISOString(),
        end: new Date(end).toISOString(),
        agents: selected,
        filters: tagKey.trim() ? [{ key: tagKey.trim(), value: tagValue.trim() }] : [],
        ...(signal ? { signal_id: signal } : {}),
        budget_usd: Number(budget),
      };
      const plan = await onPlan(request);
      if (plan) setReview({ plan, request });
    }}>
      <fieldset disabled={pending} className="space-y-4" onChange={() => setReview(null)}>
        <div className="space-y-1.5">
          <p className="lens-section-label">Question</p>
          <FieldSelect label="Report template" value={template} options={REPORT_TEMPLATES} onChange={(value) => { setTemplate(value); setReview(null); }} />
          {template === "custom" && (
            <Textarea aria-label="Custom question" placeholder="What do you want to learn from these traces?" value={question} maxLength={2000} onChange={(event) => setQuestion(event.target.value)} />
          )}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <p className="lens-section-label">Time range</p>
            <FieldSelect label="Time range" value={period} options={PERIODS} onChange={(value) => { setPeriod(value); setReview(null); }} />
          </div>
          <label className="grid gap-1.5 text-sm font-medium">
            Analysis budget (USD)
            <Input type="number" min="0.000001" max="10" step="any" value={budget} onChange={(event) => setBudget(event.target.value)} />
          </label>
        </div>
        {agents.length > 0 && (
          <fieldset className="space-y-2">
            <legend className="lens-section-label">Agents</legend>
            <p className="text-xs text-muted-foreground">Leave all unchecked to include every agent</p>
            <div className="grid max-h-36 gap-2 overflow-y-auto py-1 sm:grid-cols-2">
              {agents.map((agent) => (
                <label className="flex min-w-0 items-center gap-2 text-sm" key={agent}>
                  <Checkbox checked={selected.includes(agent)} onCheckedChange={(checked) => {
                    setSelected((prior) => checked ? [...prior, agent] : prior.filter((entry) => entry !== agent));
                    setReview(null);
                  }} />
                  <span className="truncate">{agent}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="grid gap-1.5 text-sm font-medium">
            Trace metadata key
            <Input placeholder="environment" maxLength={256} value={tagKey} onChange={(event) => setTagKey(event.target.value)} />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Trace metadata value
            <Input placeholder="production" maxLength={1024} value={tagValue} onChange={(event) => setTagValue(event.target.value)} />
          </label>
        </div>
        <div className="space-y-1.5">
          <p className="lens-section-label">Saved signal</p>
          <FieldSelect label="Saved signal" value={signal} options={{ "": "All traces", ...Object.fromEntries(configured.map(({ id, name }) => [id, name])) }} onChange={(value) => { setSignal(value); setReview(null); }} />
          {signals.isError && <Problem message="Could not load saved signals" retry={() => void signals.refetch()} />}
        </div>
      </fieldset>
      {error && <Problem message={error.message} />}
      {review && (
        <div className="space-y-2 rounded-md border p-3 text-sm" aria-label="Report plan">
          <h3 className="lens-section-label">Report plan</h3>
          <p>Measure {review.plan.metrics.traces.toLocaleString()} matching traces and read excerpts from {review.plan.sampled_traces.toLocaleString()} for the written analysis.</p>
          {review.request.template === "cost" && <p>Compare workstream spend and tokens, failed tools, retry candidates, and prompt cache usage.</p>}
          {review.plan.estimated_cost_usd !== null && <p>Estimated analysis cost: {money(review.plan.estimated_cost_usd)}</p>}
          {review.plan.issue && <Problem message={review.plan.issue} />}
        </div>
      )}
      {!review || review.plan.issue ? (
        <Button type="submit" disabled={incomplete || !validBudget || pending}>{pending ? "Preparing…" : "Preview plan"}</Button>
      ) : (
        <Button type="button" disabled={pending} onClick={() => onRun(review.request)}>{pending ? "Starting…" : "Run report"}</Button>
      )}
    </form>
  );
}

export function ReportsView({ agents, demo, readOnly, onConfigure, onOpenTrace }: Props) {
  const route = useReportRoute();
  const accessToken = useLensAccessToken();
  const headers = authHeaders(accessToken);
  const cache = useQueryClient();
  const key = ["reports", accessToken] as const;
  const [creating, setCreating] = useState(false);
  const [copyMessage, setCopyMessage] = useState("");
  const listing = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => (await fetchClient.GET("/lens/admin/reports", { headers, signal })).data ?? EMPTY,
    enabled: !demo,
    refetchInterval: (query) => query.state.data?.reports.some((report) => report.status === "running") ? 2500 : false,
  });
  const detail = useQuery({
    queryKey: [...key, route.report],
    queryFn: async ({ signal }) => (await fetchClient.GET("/lens/admin/reports/{id}", {
      headers, signal, params: { path: { id: route.report ?? "" } },
    })).data ?? null,
    enabled: !demo && Boolean(route.report),
    refetchInterval: (query) => query.state.data?.status === "running" ? 1500 : false,
  });
  const preview = useMutation({
    mutationFn: async (body: ReportRequest) => (await fetchClient.POST("/lens/admin/reports/plan", { headers, body })).data,
  });
  const run = useMutation({
    mutationFn: async (body: ReportRequest) => (await fetchClient.POST("/lens/admin/reports", { headers, body })).data,
    onSuccess: (created) => {
      if (!created) return;
      setCreating(false);
      route.select(created.id);
      void cache.invalidateQueries({ queryKey: key });
    },
  });
  const back = () => { route.select(null); setCreating(false); setCopyMessage(""); };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopyMessage("Link copied");
    } catch {
      setCopyMessage("Could not copy the link. Copy it from the address bar.");
    }
  };
  const report = detail.data;
  const isDetail = !demo && Boolean(route.report);
  return (
    <>
      <LensPageHeader
        page={isDetail ? undefined : "reports"}
        aria-label={isDetail ? "Report details" : undefined}
        title={isDetail ? report?.question ?? "Report" : "Reports"}
        description={isDetail ? undefined : "Ask a question about your traces and share the answer."}
        navigation={isDetail ? (
          <Button variant="ghost" size="sm" onClick={back}><ArrowLeft aria-hidden /> Reports</Button>
        ) : undefined}
        actions={isDetail ? report?.status === "completed" && (
          <>
            <Button variant="outline" size="sm" onClick={() => void copy()}><Copy aria-hidden /> Copy link</Button>
            <Button variant="outline" size="sm" onClick={() => downloadReport(report)}><Download aria-hidden /> Markdown</Button>
          </>
        ) : listing.data?.configured && !readOnly && !creating ? (
          <Button size="sm" onClick={() => { preview.reset(); run.reset(); setCreating(true); }}><Plus aria-hidden /> New report</Button>
        ) : undefined}
      />
      <div className="lens-page-body space-y-4">
        {copyMessage && <p role="status" className="text-sm">{copyMessage}</p>}
        {demo ? (
          <p className="text-sm text-muted-foreground">Switch off demo data to run a report on your traces.</p>
        ) : isDetail ? (
          detail.isError ? <Problem message={detail.error.message} retry={() => void detail.refetch()} /> :
            !report ? <Skeleton aria-label="Loading report" className="h-32" /> :
              report.status === "running" ? <p role="status" className="text-sm">Running report…</p> :
                report.status === "failed" ? <Problem message={report.error ?? "The report failed."} /> :
                  <ReportDocument report={report} onOpenTrace={onOpenTrace} />
        ) : listing.isError ? (
          <Problem message={listing.error.message} retry={() => void listing.refetch()} />
        ) : listing.isPending ? (
          <Skeleton aria-label="Loading reports" className="h-32" />
        ) : (
          <>
            {!listing.data?.configured && (
              <div className="lens-panel space-y-2 p-4 text-sm">
                <h3 className="lens-section-label">Not configured</h3>
                <p className="text-muted-foreground">Connect an analysis model in Settings to run reports.</p>
                {!readOnly && <Button variant="outline" size="sm" onClick={onConfigure}>Open settings</Button>}
              </div>
            )}
            {creating && (
              <>
                <Button variant="ghost" size="sm" onClick={back}><ArrowLeft aria-hidden /> All reports</Button>
                <ReportForm
                  agents={agents}
                  onPlan={async (request) => {
                    try { return await preview.mutateAsync(request); }
                    catch { return undefined; }
                  }}
                  onRun={(request) => run.mutate(request)}
                  pending={preview.isPending || run.isPending}
                  error={run.error ?? preview.error}
                />
              </>
            )}
            {!creating && listing.data?.reports.length ? (
              <ul aria-label="Reports" className="lens-panel divide-y overflow-hidden">
                {listing.data.reports.map((item) => (
                  <li key={item.id}>
                    <button type="button" onClick={() => route.select(item.id)} className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring">
                      <span className="font-medium">{item.question}</span>
                      <span className="text-xs text-muted-foreground">{LABELS[item.status]} · {new Date(item.created_at).toLocaleString()}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : !creating && listing.data?.configured ? (
              <p className="text-sm text-muted-foreground">No reports yet. {readOnly ? "Reports will appear here after an administrator runs one." : "Create one to answer a question about your traces."}</p>
            ) : null}
          </>
        )}
      </div>
    </>
  );
}
