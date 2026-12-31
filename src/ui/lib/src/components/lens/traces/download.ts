import type { TracesApi } from "./api";
import type { Span, Trace } from "./types";

function sanitizeFilePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "unknown";
}

export function traceDownloadFilename(traceId: string): string {
  return `trace-${sanitizeFilePart(traceId)}.json`;
}

export function spanDownloadFilename(traceId: string, spanId: string): string {
  return `span-${sanitizeFilePart(traceId)}-${sanitizeFilePart(spanId)}.json`;
}

export function triggerBlobDownload(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export async function downloadTraceJson(
  trace: Pick<Trace, "summary">,
  api: Pick<TracesApi, "exportTrace">,
): Promise<void> {
  if (!api.exportTrace) {
    throw new Error("Trace export is not available");
  }
  const blob = await api.exportTrace(trace.summary.trace_id, trace.summary.trace_ref ?? undefined);
  triggerBlobDownload(traceDownloadFilename(trace.summary.trace_id), blob);
}

export async function downloadSpanJson(
  trace: Pick<Trace, "summary">,
  span: Pick<Span, "span_id">,
  api: Pick<TracesApi, "exportSpan">,
): Promise<void> {
  if (!api.exportSpan) {
    throw new Error("Span export is not available");
  }
  const blob = await api.exportSpan(trace.summary.trace_id, span.span_id, trace.summary.trace_ref ?? undefined);
  triggerBlobDownload(spanDownloadFilename(trace.summary.trace_id, span.span_id), blob);
}
