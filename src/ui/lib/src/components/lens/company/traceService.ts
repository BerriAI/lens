import { apiClient } from "../../../lib/http/requests";
import type { TracesApi } from "../traces/api";
import type { Trace, TracePage, TraceConversationPage, SpanErrorPage, SpanDetail } from "../traces/types";
import { demoRun, demoSummary, includesOwner, type DemoEntry } from "./demo";
import type { Config, Dashboard } from "./types";
export function companyTraces(
  base: TracesApi,
  token: string,
  scope: string,
  rows: DemoEntry[] | null,
  data: Dashboard,
  config: Config,
  selection: Set<string> | null,
): TracesApi {
  const headers = { "x-lens-company-scope": encodeURIComponent(scope) };
  const request = <T>(
    path: string,
    query: Record<string, string | number | boolean | undefined>,
    signal?: AbortSignal,
  ) => apiClient.get<T>(path, { accessToken: token, headers, query, signal });
  const scoped = rows?.filter((e) => includesOwner(e, scope));
  const byId = new Map(scoped?.map((e) => [e.id, e]));
  const lookup = (id: string) => {
    const e = byId.get(id);
    if (!e) throw new Error("This trace is outside the selected scope.");
    return demoRun(e);
  };
  const path = (id: string) => "/v1/traces/" + encodeURIComponent(id);
  const allowed = (r: { trace_ref?: string | null; trace_id: string }) =>
    !selection || selection.has(r.trace_ref || r.trace_id);
  return {
    ...base,
    live: !rows,
    list: async (w, f, abort) => {
      if (scoped) {
        const start = Number(w.cursor ?? 0);
        const matches = scoped.filter(
          (e) => e.time >= w.startMs && e.time < w.endMs && (!selection || selection.has(e.id)),
        );
        return {
          data: matches.slice(start, start + 50).map(demoSummary),
          next_cursor: start + 50 < matches.length ? String(start + 50) : null,
        };
      }
      let cursor = w.cursor ?? undefined;
      do {
        const page: TracePage = await request(
          "/v1/traces",
          {
            start_ms: w.startMs,
            end_ms: w.endMs,
            cursor,
            sort: f.sort,
            include_internal: false,
          },
          abort,
        );
        const items = page.data.filter(allowed);
        if (items.length || !page.next_cursor) return { ...page, data: items };
        cursor = page.next_cursor;
      } while (cursor);
      return { data: [], next_cursor: null };
    },
    agents: async () => [],
    findings: async () => [],
    anyRecorded: async () =>
      scoped ? scoped.length > 0 : (await request<TracePage>("/v1/traces", { start_ms: 0 })).data.length > 0,
    signals: async (refs) =>
      refs.map((r) => ({
        ...r,
        status: "classified",
        flags: config.signals
          .filter((s) => data.signals[s.id]?.includes(r.trace_ref || r.trace_id))
          .map((s) => ({
            signal_id: s.id,
            name: s.name,
            score: s.kind === "metadata" ? 1 : data.scores[r.trace_ref || r.trace_id][s.id],
          })),
        model: config.model,
        classified_at: data.updated ? new Date(data.updated).toISOString() : null,
      })),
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
