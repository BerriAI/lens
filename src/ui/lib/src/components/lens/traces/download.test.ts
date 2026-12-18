import { describe, expect, it, vi } from "vitest";
import researchTrace from "./__fixtures__/research_trace.json";
import { downloadSpanJson, downloadTraceJson, spanDownloadFilename, traceDownloadFilename } from "./download";
import type { Trace } from "./types";

describe("trace download", () => {
  it("sanitizes trace and span ids for filenames", () => {
    expect(traceDownloadFilename("abc-123/def:456")).toBe("trace-abc-123_def_456.json");
    expect(spanDownloadFilename("trace/1", "span:2")).toBe("span-trace_1-span_2.json");
  });

  it("downloads full trace blob from server export endpoint", async () => {
    const base = researchTrace as Trace;
    const blob = new Blob([JSON.stringify({ trace_id: base.summary.trace_id })], { type: "application/json" });
    const exportTrace = vi.fn().mockResolvedValueOnce(blob);
    const link = { href: "", download: "", click: vi.fn() };
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:trace");
    const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.stubGlobal("document", { createElement: vi.fn(() => link) });

    try {
      await downloadTraceJson(base, { exportTrace });
      expect(exportTrace).toHaveBeenCalledWith(base.summary.trace_id, base.summary.trace_ref ?? undefined);
      expect(createUrl).toHaveBeenCalledWith(blob);
      expect(link.href).toBe("blob:trace");
      expect(link.download).toBe(traceDownloadFilename(base.summary.trace_id));
      expect(link.click).toHaveBeenCalledTimes(1);
      expect(revokeUrl).toHaveBeenCalledWith("blob:trace");
    } finally {
      vi.unstubAllGlobals();
      createUrl.mockRestore();
      revokeUrl.mockRestore();
    }
  });

  it("downloads single span blob from server export endpoint", async () => {
    const base = researchTrace as Trace;
    const span = base.spans[0];
    const blob = new Blob([JSON.stringify({ span_id: span.span_id })], { type: "application/json" });
    const exportSpan = vi.fn().mockResolvedValueOnce(blob);
    const link = { href: "", download: "", click: vi.fn() };
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:span");
    const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.stubGlobal("document", { createElement: vi.fn(() => link) });

    try {
      await downloadSpanJson(base, span, { exportSpan });
      expect(exportSpan).toHaveBeenCalledWith(base.summary.trace_id, span.span_id, base.summary.trace_ref ?? undefined);
      expect(createUrl).toHaveBeenCalledWith(blob);
      expect(link.href).toBe("blob:span");
      expect(link.download).toBe(spanDownloadFilename(base.summary.trace_id, span.span_id));
      expect(link.click).toHaveBeenCalledTimes(1);
      expect(revokeUrl).toHaveBeenCalledWith("blob:span");
    } finally {
      vi.unstubAllGlobals();
      createUrl.mockRestore();
      revokeUrl.mockRestore();
    }
  });
});
