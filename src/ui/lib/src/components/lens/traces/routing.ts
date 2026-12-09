import { parseAsBoolean, parseAsInteger, parseAsString, parseAsStringLiteral, useQueryStates } from "nuqs";
import { useCallback, useState } from "react";

import { TIME_RANGE_PARSERS } from "../../shared/timeRange/routing";
import type { SignalFlag, TraceSort, TraceSummary } from "./types";

export const TRACE_VIEWS = ["thread", "steps"] as const;
export type TraceView = (typeof TRACE_VIEWS)[number];

export const SPAN_TABS = ["content", "request", "attributes"] as const;
export type SpanTab = (typeof SPAN_TABS)[number];

export interface TraceRef {
  traceId: string;
  traceRef?: string;
}

export const traceRefOf = (run: TraceSummary): TraceRef => ({
  traceId: run.trace_id,
  traceRef: run.trace_ref,
});
export const traceKey = (ref: TraceRef): string => ref.traceRef || ref.traceId;

/** A shareable link that opens just this run on the current page, dropping list filters and step selection. */
export const traceShareUrl = (ref: TraceRef, location: Pick<Location, "origin" | "pathname" | "search">): string => {
  const demo = new URLSearchParams(location.search).get("demo") === "true";
  const params = new URLSearchParams({
    ...(demo ? { demo: "true" } : {}),
    trace: ref.traceId,
    ...(ref.traceRef ? { trace_ref: ref.traceRef } : {}),
  });
  const current = new URLSearchParams(location.search);
  if (
    current.get("experience") === "company" ||
    (demo &&
      (current.get("demo_mode") === "company" ||
        current.get("demo_view") === "company"))
  ) {
    params.set("experience", "company");
    if (demo) params.set("demo_mode", "company");
    const scope = current.get("company_scope");
    if (scope) params.set("company_scope", scope);
  }
  return `${location.origin}${location.pathname}?${params}`;
};

/** Which step, view and detail section of an open run are showing. Owned by the URL in the drawer, locally in sheets. */
export interface RunSelection {
  spanId: string | null;
  view: TraceView;
  spanTab: SpanTab;
  stepQuery: string;
  errorsOnly: boolean;
  signalId: string | null;
  signalFocus: number;
  selectSpan: (id: string) => void;
  selectSignal: (signal: SignalFlag | null) => void;
  setView: (view: TraceView) => void;
  setSpanTab: (tab: SpanTab) => void;
  setStepQuery: (query: string) => void;
  setErrorsOnly: (errorsOnly: boolean) => void;
}

export const OPEN_TRACE_PARSERS = {
  trace: parseAsString,
  trace_ref: parseAsString,
  span: parseAsString,
  signal: parseAsString,
  view: parseAsStringLiteral(TRACE_VIEWS),
  span_tab: parseAsStringLiteral(SPAN_TABS).withDefault("content"),
  steps_q: parseAsString.withDefault(""),
  errors: parseAsBoolean.withDefault(false),
  fullscreen: parseAsBoolean.withDefault(false),
};

export const ALL_AGENTS = "*";

export const SPEND_GROUPS = ["work", "tool", "model", "team"] as const;
export const SPEND_TRACE_PARSERS = {
  spend_group: parseAsStringLiteral(SPEND_GROUPS),
  spend_label: parseAsString,
  spend_start: parseAsInteger,
  spend_end: parseAsInteger,
  spend_previous: parseAsBoolean,
};

export type SpendTraceFilter = {
  group: (typeof SPEND_GROUPS)[number];
  label: string;
  start_ms: number;
  end_ms: number;
  previous: boolean;
};

export const RUN_FILTER_PARSERS = {
  q: parseAsString.withDefault(""),
  agent: parseAsString.withDefault(""),
  status: parseAsStringLiteral(["all", "ok", "error"]).withDefault("all"),
  internal: parseAsBoolean,
  match: parseAsString,
  ...SPEND_TRACE_PARSERS,
  sort: parseAsStringLiteral(["start", "last_activity"]).withDefault("start"),
  ...TIME_RANGE_PARSERS,
};

export interface OpenTraceRouting {
  trace: TraceRef | null;
  openTrace: (ref: TraceRef | null, spanId?: string) => void;
  openSignal: (ref: TraceRef, signal: SignalFlag) => void;
  selection: RunSelection;
  fullScreen: boolean;
  setFullScreen: (fullScreen: boolean) => void;
}

const FRESH_STEPS = {
  span: null,
  signal: null,
  span_tab: null,
  steps_q: null,
  errors: null,
};
const FRESH_RUN = { ...FRESH_STEPS, view: null };

const signalSelection = (signal: SignalFlag | null) => ({
  ...FRESH_RUN,
  view: "steps" as const,
  signal: signal?.signal_id ?? null,
  span: signal?.evidence?.span_id ?? null,
});

/** The open run is a history entry; moving within it (step, view, section) replaces the current one. */
export function useOpenTraceRouting(): OpenTraceRouting {
  const [params, setParams] = useQueryStates(OPEN_TRACE_PARSERS, {
    history: "push",
  });
  const [signalFocus, setSignalFocus] = useState(0);
  const openTrace = useCallback(
    (ref: TraceRef | null, spanId?: string) => {
      const run = {
        trace: ref?.traceId ?? null,
        trace_ref: ref?.traceRef || null,
      };
      void setParams(
        ref === null
          ? { ...FRESH_RUN, ...run, fullscreen: null }
          : {
              ...FRESH_STEPS,
              ...run,
              ...(spanId ? { view: "steps" as const } : {}),
              span: spanId ?? null,
            },
      );
    },
    [setParams],
  );
  const openSignal = useCallback(
    (ref: TraceRef, signal: SignalFlag) => {
      setSignalFocus((value) => value + 1);
      void setParams({
        ...signalSelection(signal),
        trace: ref.traceId,
        trace_ref: ref.traceRef || null,
      });
    },
    [setParams],
  );
  const selectSignal = useCallback(
    (signal: SignalFlag | null) => {
      setSignalFocus((value) => value + 1);
      void setParams(signalSelection(signal), { history: "replace" });
    },
    [setParams],
  );
  const selectSpan = useCallback(
    (id: string) => void setParams({ span: id, span_tab: null, signal: null }, { history: "replace" }),
    [setParams],
  );
  const setView = useCallback((view: TraceView) => void setParams({ view }, { history: "replace" }), [setParams]);
  const setSpanTab = useCallback(
    (span_tab: SpanTab) => void setParams({ span_tab }, { history: "replace" }),
    [setParams],
  );
  const setStepQuery = useCallback(
    (steps_q: string) => void setParams({ steps_q, view: "steps" }, { history: "replace" }),
    [setParams],
  );
  const setErrorsOnly = useCallback(
    (errors: boolean) => void setParams({ errors, view: "steps" }, { history: "replace" }),
    [setParams],
  );
  const setFullScreen = useCallback(
    (fullscreen: boolean) => void setParams({ fullscreen }, { history: "replace" }),
    [setParams],
  );
  return {
    trace: params.trace === null ? null : { traceId: params.trace, traceRef: params.trace_ref ?? undefined },
    openTrace,
    openSignal,
    selection: {
      spanId: params.span,
      view: params.view ?? (params.span || params.signal || params.steps_q || params.errors ? "steps" : "thread"),
      spanTab: params.span_tab,
      stepQuery: params.steps_q,
      errorsOnly: params.errors,
      signalId: params.signal,
      signalFocus,
      selectSpan,
      selectSignal,
      setView,
      setSpanTab,
      setStepQuery,
      setErrorsOnly,
    },
    fullScreen: params.fullscreen,
    setFullScreen,
  };
}

/** Same shape as the routed selection, for run views opened inside another surface (a finding's evidence sheet). */
export function useLocalRunSelection(initialSpanId: string | null): RunSelection {
  const [spanId, setSpanId] = useState(initialSpanId);
  const [view, setView] = useState<TraceView>(initialSpanId ? "steps" : "thread");
  const [spanTab, setSpanTab] = useState<SpanTab>("content");
  const [stepQuery, setStepQuery] = useState("");
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [signalId, setSignalId] = useState<string | null>(null);
  const [signalFocus, setSignalFocus] = useState(0);
  const selectSpan = useCallback((id: string) => {
    setSpanId(id);
    setSpanTab("content");
    setSignalId(null);
  }, []);
  const selectSignal = useCallback((signal: SignalFlag | null) => {
    setSignalId(signal?.signal_id ?? null);
    setSpanId(signal?.evidence?.span_id ?? null);
    setSignalFocus((value) => value + 1);
    setView("steps");
    setSpanTab("content");
    setStepQuery("");
    setErrorsOnly(false);
  }, []);
  return {
    spanId,
    view,
    spanTab,
    stepQuery,
    errorsOnly,
    signalId,
    signalFocus,
    selectSpan,
    selectSignal,
    setView,
    setSpanTab,
    setStepQuery,
    setErrorsOnly,
  };
}

export function useRunFilterRouting() {
  const [{ q, agent, status, internal, match, sort, spend_group, spend_label, spend_start, spend_end, spend_previous }, setParams] = useQueryStates(RUN_FILTER_PARSERS);
  return {
    query: q,
    agent: agent === ALL_AGENTS ? "" : agent,
    status,
    includeInternal: internal ?? Boolean(match),
    sort,
    spend: spend_group && spend_label !== null && spend_start !== null && spend_end !== null
      ? { group: spend_group, label: spend_label, start_ms: spend_start, end_ms: spend_end, previous: spend_previous ?? false }
      : null,
    clearSpend: () => void setParams({ spend_group: null, spend_label: null, spend_start: null, spend_end: null, spend_previous: null }),
    setQuery: (query: string) => void setParams({ q: query }),
    setAgent: (agent: string) => void setParams({ agent }),
    setStatus: (status: "all" | "ok" | "error") => void setParams({ status }),
    setIncludeInternal: (include: boolean) => void setParams({ internal: include === Boolean(match) ? null : include }),
    setSort: (sort: TraceSort) => void setParams({ sort }),
  };
}
