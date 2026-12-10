import { ApiError } from "../../../lib/http/client";
import { apiClient } from "../../../lib/http/requests";
import type { TracesApi } from "../traces/api";
import type { Trace, TracePage, TraceConversationPage, SpanErrorPage, SpanDetail } from "../traces/types";
import { demoAgent, demoRun, demoSummary, includesOwner, type DemoEntry, type DemoIndex } from "./demo";
import type { Config, MatchPage, TraceFlags } from "./types";
export interface CompanyTraceScope {
  scope: string;
  start: string;
  end: string;
  match: string | null;
  updated: number;
}
export function companyTraces(
  base: TracesApi,
  token: string,
  { scope, start, end, match, updated }: CompanyTraceScope,
  demo: { rows: DemoEntry[]; index: DemoIndex } | null,
  config: Config,
): TracesApi {
  const rows = demo?.rows;
  const selection = demo && match ? new Set(demo.index.matches[match] ?? []) : null;
  const window = { scope, start, end };
  const headers = { "x-lens-company-scope": encodeURIComponent(scope) };
  const request = <T>(
    path: string,
    query: Record<string, string | number | boolean | undefined>,
    signal?: AbortSignal,
  ) =>
    apiClient.get<T>(path, {
      accessToken: token,
      headers,
      query: path.startsWith("/lens/company/") ? query : { ...query, company_scope: scope },
      signal,
      timeoutMs: 30_000,
    });
  const scoped = rows?.filter((e) => includesOwner(e, scope));
  const byId = new Map(scoped?.map((e) => [e.id, e]));
  const lookup = (id: string) => {
    const e = byId.get(id);
    if (!e) throw new Error("This trace is outside the selected scope.");
    return demoRun(e);
  };
  const path = (id: string) => "/v1/traces/" + encodeURIComponent(id);
  const summary = async (r: MatchPage["data"][number], abort?: AbortSignal) => {
    try {
      return (await request<Trace>(path(r.trace_id), { trace_ref: r.trace_ref, page_size: 1 }, abort)).summary;
    } catch (error) {
      if (!abort?.aborted && error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  };
  return {
    ...base,
    live: !rows,
    list: async (w, f, abort) => {
      if (scoped) {
        const start = Number(w.cursor ?? 0);
        const matches = scoped.filter(
          (e) =>
            e.time >= w.startMs && e.time < w.endMs &&
            (!selection || selection.has(e.id)) &&
            (f.includeInternal || e.metrics.calls > 0 || e.tools > 0) &&
            (!f.agent || demoAgent(e) === f.agent),
        );
        if (f.sort === "last_activity") {
          matches.sort((a, b) => (b.time + b.metrics.calls * 6000) - (a.time + a.metrics.calls * 6000) || b.id.localeCompare(a.id));
        }
        return {
          data: matches.slice(start, start + 50).map(demoSummary),
          next_cursor: start + 50 < matches.length ? String(start + 50) : null,
        };
      }
      if (match) {
        const page = await request<MatchPage>(
          "/lens/company/matches",
          {
            ...window,
            match,
            summaries: true,
            cursor: w.cursor ?? undefined,
            agent: f.agent || undefined,
            include_internal: f.includeInternal,
            chats_only: f.chatsOnly || undefined,
            sort: f.sort === "last_activity" ? f.sort : undefined,
          },
          abort,
        );
        const next = page.next_cursor;
        if (next !== null && (!/^\d+$/.test(next) || BigInt(next) <= BigInt(w.cursor ?? "0"))) {
          throw new Error("Lens returned an invalid trace cursor.");
        }
        if (page.summaries) return { data: page.summaries, next_cursor: next };
        const data = [];
        for (let i = 0; i < page.data.length; i += 4) {
          const batch = await Promise.all(page.data.slice(i, i + 4).map((r) => summary(r, abort)));
          data.push(...batch.filter((s) => s !== null));
        }
        return { data, next_cursor: next };
      }
      return request<TracePage>(
        f.chatsOnly ? "/lens/traces/chats" : "/v1/traces",
        {
          start_ms: w.startMs,
          end_ms: w.endMs,
          cursor: w.cursor ?? undefined,
          agent: f.agent || undefined,
          sort: f.sort,
          include_internal: f.includeInternal,
        },
        abort,
      );
    },
    agents: async () => [],
    findings: async () => [],
    anyRecorded: async () => {
      if (scoped) return scoped.length > 0;
      const history = await request<TracePage>("/v1/traces", { start_ms: 0, include_internal: true });
      return history.data.length > 0;
    },
    signals: async (refs) => {
      const known = config.signals.length ? refs.map((r) => r.trace_ref).filter((r): r is string => !!r) : [];
      const pages = demo
        ? [demo.index.scores]
        : await Promise.all(
            Array.from({ length: Math.ceil(known.length / 100) }, (_, i) =>
              request<TraceFlags>("/lens/company/flags", {
                ...window,
                refs: known.slice(i * 100, i * 100 + 100).join(","),
              }),
            ),
          );
      const scores: TraceFlags = Object.assign({}, ...pages);
      return refs.map((r) => ({
        ...r,
        status: "classified",
        flags: config.signals.flatMap((s) => {
          const score = scores[r.trace_ref || r.trace_id]?.[s.id];
          return score === undefined ? [] : [{ signal_id: s.id, name: s.name, score }];
        }),
        model: config.model,
        classified_at: updated ? new Date(updated).toISOString() : null,
      }));
    },
    trace: async (id, ref, cursor) => {
      if (!scoped)
        return request<Trace>(path(id), {
          trace_ref: ref,
          cursor: cursor ?? undefined,
          page_size: 200,
        });
      const run = lookup(id).trace;
      const offset = Number(cursor ?? 0);
      return {
        ...run,
        spans: run.spans.slice(offset, offset + 200),
        next_cursor: offset + 200 < run.spans.length ? String(offset + 200) : null,
      };
    },
    span: async (id, span, ref, abort) => {
      if (!scoped)
        return request<SpanDetail>(
          path(id) + "/spans/" + encodeURIComponent(span),
          { trace_ref: ref },
          abort,
        );
      const item = lookup(id).details.find((d) => d.span_id === span);
      if (!item) throw new Error("Step not found.");
      return item;
    },
    spanError: async (id, span, opt) => {
      if (!scoped)
        return request<SpanErrorPage>(path(id) + "/spans/" + encodeURIComponent(span) + "/error", {
          trace_ref: opt.traceRef,
          cursor: opt.cursor ?? undefined,
        });
      const message = lookup(id).trace.spans.find((s) => s.span_id === span)?.error ?? "";
      return {
        span_id: span,
        message,
        total_chars: message.length,
        next_cursor: null,
      };
    },
    conversation: async (id, ref, cursor) =>
      scoped
        ? { turns: [], next_cursor: null }
        : request<TraceConversationPage>("/lens/traces/" + encodeURIComponent(id) + "/conversation", {
            trace_ref: ref,
            cursor: cursor ?? undefined,
          }),
    feedbackSummary: scoped
      ? async (refs) => refs.map((r) => ({ ...r, count: 0, average: null, lowest: null }))
      : base.feedbackSummary,
    feedback: scoped
      ? async (id, ref) => ({
          trace_id: id,
          trace_ref: ref ?? "",
          feedback: [],
        })
      : base.feedback,
    handoff: scoped
      ? (id) => ({
          text: JSON.stringify(lookup(id).trace),
          copied: "Trace copied",
        })
      : base.handoff,
  };
}
