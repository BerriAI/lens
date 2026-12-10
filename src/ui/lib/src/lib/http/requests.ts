import { createApiClient } from "./client";
import type { paths } from "./schema";
import {
  getAuthHeaderName, getAuthToken, getRequestBaseUrl, getRequestCredentials, reportError, resolveRequestPath,
} from "./runtime";
import type {
  Trace,
  TracePage,
  SpanDetail,
  SpanErrorPage,
  TraceListQuery,
  TraceDetailQuery,
  SpanQuery,
  SpanErrorQuery,
  LogListRequest,
  OtelLogPage,
  OtelLogRecord,
} from "../../components/lens/traces/types";

export const getProxyBaseUrl = getRequestBaseUrl;
export const apiClient = createApiClient({
  getBaseUrl: getRequestBaseUrl,
  resolvePath: resolveRequestPath,
  getAuthHeaderName,
  getAuthToken,
  getCredentials: getRequestCredentials,
  onError: reportError,
});
type ModelProviders = paths["/lens/model-providers"]["get"]["responses"][200]["content"]["application/json"];

export const modelProviders = (): Promise<ModelProviders> => apiClient.get("/lens/model-providers");

export const agentTraceListCall = async ({
  accessToken,
  startMs,
  endMs,
  cursor,
  agent,
  includeInternal,
  chatsOnly,
  sort,
  signal,
}: {
  accessToken: string;
  startMs: number;
  endMs: number;
  cursor?: string | null;
  agent?: string;
  includeInternal?: boolean;
  chatsOnly?: boolean;
  sort?: TraceListQuery["sort"];
  signal?: AbortSignal;
}): Promise<TracePage> => {
  const query = {
    start_ms: startMs,
    end_ms: endMs,
    cursor: cursor ?? undefined,
    agent: agent || undefined,
    include_internal: includeInternal || undefined,
    sort: sort === "last_activity" ? sort : undefined,
  } satisfies TraceListQuery;
  return apiClient.get<TracePage>(chatsOnly ? "/lens/traces/chats" : "/v1/traces", { accessToken, query, signal });
};

export const agentTraceCall = async (
  accessToken: string,
  traceId: string,
  traceRef?: string,
  cursor?: string | null,
): Promise<Trace> =>
  apiClient.get<Trace>(`/v1/traces/${encodeURIComponent(traceId)}`, {
    accessToken,
    query: {
      trace_ref: traceRef || undefined,
      cursor: cursor ?? undefined,
      page_size: 200,
    } satisfies TraceDetailQuery,
  });

export const agentTraceSpanCall = async (
  accessToken: string,
  traceId: string,
  spanId: string,
  traceRef?: string,
  signal?: AbortSignal,
): Promise<SpanDetail> =>
  apiClient.get<SpanDetail>(
    `/v1/traces/${encodeURIComponent(traceId)}/spans/${encodeURIComponent(spanId)}`,
    {
      accessToken,
      query: { trace_ref: traceRef || undefined } satisfies SpanQuery,
      signal,
    },
  );

export const agentTraceSpanErrorCall = async (
  accessToken: string,
  traceId: string,
  spanId: string,
  options: { traceRef?: string; cursor?: string | null },
): Promise<SpanErrorPage> =>
  apiClient.get<SpanErrorPage>(
    `/v1/traces/${encodeURIComponent(traceId)}/spans/${encodeURIComponent(spanId)}/error`,
    {
      accessToken,
      query: {
        trace_ref: options.traceRef || undefined,
        cursor: options.cursor || undefined,
      } satisfies SpanErrorQuery,
    },
  );

export const logListCall = async ({
  accessToken,
  startMs,
  endMs,
  traceId,
  cursor,
  signal,
}: {
  accessToken: string;
  startMs: number;
  endMs: number;
  traceId?: string;
  cursor?: string | null;
  signal?: AbortSignal;
}): Promise<OtelLogPage> => {
  const query = {
    start_ms: startMs,
    end_ms: endMs,
    trace_id: traceId || undefined,
    cursor: cursor ?? undefined,
    page_size: 50,
  } satisfies LogListRequest;
  return apiClient.get<OtelLogPage>("/lens/logs", {
    accessToken,
    query,
    signal,
  });
};

export const logDetailCall = (
  accessToken: string,
  recordId: string,
  signal?: AbortSignal,
): Promise<OtelLogRecord> =>
  apiClient.get<OtelLogRecord>(`/lens/logs/${encodeURIComponent(recordId)}`, {
    accessToken,
    signal,
  });
