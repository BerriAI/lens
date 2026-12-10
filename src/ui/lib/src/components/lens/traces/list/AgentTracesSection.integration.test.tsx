import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockAllIsIntersecting, setupIntersectionMocking } from "react-intersection-observer/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "../../../../lib/http/client";

import { renderWithProviders, testQueryClient } from "../../../../../tests/test-utils";
import traceList from "../__fixtures__/trace_list.json";
import AgentTracesPage from "./AgentTracesPage";
import { filterRuns } from "./runSearch/runQuery";
import type { RelativeRangeState } from "../../../shared/timeRange/useRelativeRange";
import { traceAgentNames } from "../utils";

import { LensViewContext } from "../../company/ViewSwitch";
import { AgentTracesSection } from "./AgentTracesSection";
import type { TraceFeedbackSummary, TraceFindingCount, TracePage, TraceSummary } from "../types";

vi.mock("../../../../lib/http/requests", () => ({
  modelProviders: async () => ({}),
  apiClient: { get: vi.fn(), post: vi.fn() },
  agentTraceListCall: vi.fn(),
  sendOtlpTraceCall: vi.fn(),
  agentTraceCall: vi.fn(),
  agentTraceSpanCall: vi.fn(),
  logListCall: vi.fn(),
  logDetailCall: vi.fn(),
  getProxyBaseUrl: () => "http://localhost:4000",
}));

vi.mock("../detail/run/RunView", () => ({
  RunView: ({ traceId, onBack }: { traceId: string; onBack: () => void }) => (
    <div data-testid="run-view">
      run {traceId}
      <button onClick={onBack}>back</button>
    </div>
  ),
}));

import { previewText } from "../utils";
import { agentTraceListCall, apiClient, logListCall } from "../../../../lib/http/requests";

const readyService = {
  configured: true,
  url: "https://traces.test",
  connected: true,
  status: { storage_ready: true, credentials_ready: true },
};
const missingService = {
  configured: false,
  url: "",
  connected: false,
  release: "v1.2.3",
  status: { storage_ready: false, credentials_ready: false },
};
const serveService = (ready: boolean) => {
  const service = ready ? readyService : missingService;
  vi.mocked(apiClient.get).mockImplementation(async (path) => (path === "/lens/service" ? service : { data: [] }));
};

const runs = (traceList as TracePage).data as TraceSummary[];

const lastUrl = (onUrlUpdate: ReturnType<typeof vi.fn>) =>
  new URLSearchParams(String(onUrlUpdate.mock.lastCall?.[0].queryString ?? ""));

const ROLLING_DAY = { hours: 24, anchorMs: null };
const PINNED_DAY = { hours: 24, anchorMs: Date.parse("2026-10-01T00:00Z") };

const columnPreferences = "litellm_table_columns_lens-traces";
afterEach(() => localStorage.removeItem(columnPreferences));

const renderSection = (canViewFindings = true) => {
  localStorage.setItem(columnPreferences, JSON.stringify({ findings: true, feedback: true }));
  return renderWithProviders(
    <AgentTracesSection accessToken="sk-test" isActive range={ROLLING_DAY} canViewFindings={canViewFindings} />,
  );
};

// A UTC-pinned day around the fixture runs (2026-09-30 ~06:43 UTC), so they land in the same bucket in any timezone.
const renderWindowed = (timeControls?: RelativeRangeState) =>
  renderWithProviders(
    <AgentTracesSection accessToken="sk-test" isActive range={PINNED_DAY} timeControls={timeControls} />,
  );

type TraceKey = { trace_id: string; trace_ref?: string };
const unrated = (traces: TraceKey[]): TraceFeedbackSummary[] =>
  traces.map((trace) => ({
    trace_id: trace.trace_id,
    trace_ref: trace.trace_ref ?? "",
    count: 0,
    average: null,
    lowest: null,
  }));

const stubPost = (
  findings: (traces: TraceKey[]) => Promise<unknown>,
  feedback: (traces: TraceKey[]) => Promise<TraceFeedbackSummary[]> = async (traces) => unrated(traces),
) =>
  vi.mocked(apiClient.post).mockImplementation(async (path, options) => {
    const traces = (options?.body as { traces: TraceKey[] }).traces;
    return path === "/lens/admin/feedback/summary" ? feedback(traces) : findings(traces);
  });

const bucketRunCounts = () =>
  screen.getAllByTestId("timeline-bucket").map((bucket) => Number(bucket.getAttribute("data-total")));

describe("AgentTracesSection", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      left: 0,
      width: 600,
      top: 0,
      height: 56,
      right: 600,
      bottom: 56,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    setupIntersectionMocking(vi.fn);
    testQueryClient.clear();
    vi.mocked(agentTraceListCall).mockReset();
    vi.mocked(logListCall).mockReset();
    serveService(true);
    stubPost(async (traces) => traces.map((trace) => ({ ...trace, finding_count: null })));
  });

  it.each([
    ["company", true],
    ["developer", false],
  ] as const)("defaults Chats only in the %s view and restores requests when switched off", async (view, chatsOnly) => {
    vi.mocked(agentTraceListCall).mockImplementation(async (request) => ({
      data: request.chatsOnly ? runs.slice(0, 1) : runs.slice(0, 2),
      next_cursor: null,
    }));
    const onUrlUpdate = vi.fn();
    renderWithProviders(
      <LensViewContext.Provider value={{ current: view, choose: vi.fn(), openTraces: vi.fn() }}>
        <AgentTracesSection accessToken="test" isActive range={ROLLING_DAY} />
      </LensViewContext.Provider>,
      { onUrlUpdate },
    );
    expect(await screen.findAllByTestId("agent-trace-row")).toHaveLength(chatsOnly ? 1 : 2);
    const toggle = screen.getByRole("switch", { name: "Chats only" });
    expect(toggle).toHaveAttribute("aria-checked", String(chatsOnly));
    await userEvent.click(toggle);
    await waitFor(() => expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(chatsOnly ? 2 : 1));
    expect(lastUrl(onUrlUpdate).get("chats_only")).toBe(String(!chatsOnly));
    await userEvent.click(screen.getByRole("switch", { name: "Chats only" }));
    await waitFor(() => expect(lastUrl(onUrlUpdate).has("chats_only")).toBe(false));
  });

  it("loads and renders the runs for the selected agent", async () => {
    const agent = "research-agent";
    const selectedAndOtherRuns = [
      { ...runs[0], agent_names: [agent] },
      { ...runs[1], agent_names: ["other-agent"] },
    ];
    vi.mocked(agentTraceListCall).mockImplementation(async (request) => ({
      data: selectedAndOtherRuns.filter((run) => traceAgentNames(run).includes(request.agent ?? "")),
      next_cursor: null,
    }));
    renderWithProviders(<AgentTracesSection accessToken="sk-test" isActive range={ROLLING_DAY} />, {
      searchParams: `?agent=${agent}`,
    });

    const rows = await screen.findAllByTestId("agent-trace-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent(agent);
    expect(screen.queryByText(/No loaded runs/i)).not.toBeInTheDocument();
    expect(agentTraceListCall).toHaveBeenCalledOnce();
    expect(vi.mocked(agentTraceListCall).mock.calls[0][0]).toMatchObject({
      agent,
    });
  });

  it("loads log events only when their timeline is opened", async () => {
    const user = userEvent.setup();
    vi.mocked(agentTraceListCall).mockResolvedValue({
      data: runs.slice(0, 1),
      next_cursor: null,
    });
    vi.mocked(logListCall).mockResolvedValue({
      data: [
        {
          record_id: "codex-record",
          timestamp_ns: "1700000000000000000",
          observed_timestamp_ns: "1700000000000000000",
          severity_number: 0,
          severity_text: "",
          event_name: "codex.conversation_starts",
          semantic_event_name: "codex.conversation_starts",
          scope_name: "codex_otel.log_only",
          service_name: "codex_cli_rs",
          trace_id: "",
          span_id: "",
          conversation_id: "conversation-1",
        },
      ],
      next_cursor: null,
    });

    renderSection();
    expect(await screen.findByTestId("agent-trace-row")).toBeVisible();
    expect(logListCall).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Show log events" }));
    expect(await screen.findByText("codex.conversation_starts")).toBeVisible();
    expect(logListCall).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "sk-test" }));
  });

  it("loads the next page only once the list scrolls near its end, then stops at the last page", async () => {
    vi.mocked(agentTraceListCall)
      .mockResolvedValueOnce({ data: runs.slice(0, 1), next_cursor: "next" })
      .mockResolvedValueOnce({ data: runs.slice(1, 2), next_cursor: null });
    renderSection();
    expect(await screen.findByTestId("agent-trace-row")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
    act(() => mockAllIsIntersecting(false));
    expect(agentTraceListCall).toHaveBeenCalledOnce();
    act(() => mockAllIsIntersecting(true));
    await waitFor(() => expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(2));
    expect(vi.mocked(agentTraceListCall).mock.calls[1][0]).toMatchObject({
      cursor: "next",
    });
    expect(screen.queryByTestId("runs-placeholder")).not.toBeInTheDocument();
    expect(agentTraceListCall).toHaveBeenCalledTimes(2);
  });

  it("waits for the user before paging when filters hide every loaded run", async () => {
    const user = userEvent.setup();
    vi.mocked(agentTraceListCall)
      .mockResolvedValueOnce({ data: runs.slice(0, 1), next_cursor: "next" })
      .mockResolvedValueOnce({ data: runs.slice(1, 2), next_cursor: "later" });
    renderSection();
    expect(await screen.findByTestId("agent-trace-row")).toBeVisible();
    await user.type(screen.getByRole("combobox", { name: "Search runs" }), "no-such-run");
    await waitFor(() => expect(screen.queryAllByTestId("agent-trace-row")).toHaveLength(0));
    act(() => mockAllIsIntersecting(true));
    expect(screen.queryByTestId("runs-placeholder")).not.toBeInTheDocument();
    expect(agentTraceListCall).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Load older runs" }));
    await waitFor(() => expect(agentTraceListCall).toHaveBeenCalledTimes(2));
    act(() => mockAllIsIntersecting(true));
    expect(agentTraceListCall).toHaveBeenCalledTimes(2);
  });

  it("lets the user continue an empty page with older runs available", async () => {
    const user = userEvent.setup();
    vi.mocked(agentTraceListCall)
      .mockResolvedValueOnce({ data: [], next_cursor: "50" })
      .mockResolvedValueOnce({ data: runs.slice(0, 1), next_cursor: null });
    renderSection();
    const older = await screen.findByRole("button", { name: "Load older runs" });
    expect(agentTraceListCall).toHaveBeenCalledOnce();
    await user.click(older);
    expect(await screen.findByTestId("agent-trace-row")).toBeVisible();
    expect(vi.mocked(agentTraceListCall).mock.calls[1][0].cursor).toBe("50");
  });

  it("requires a click after each empty page even with earlier runs still visible", async () => {
    const user = userEvent.setup();
    vi.mocked(agentTraceListCall)
      .mockResolvedValueOnce({ data: runs.slice(0, 1), next_cursor: "50" })
      .mockResolvedValueOnce({ data: [], next_cursor: "100" })
      .mockResolvedValueOnce({ data: [], next_cursor: "150" })
      .mockResolvedValueOnce({ data: runs.slice(1, 2), next_cursor: null });
    renderSection();
    expect(await screen.findByTestId("agent-trace-row")).toBeVisible();
    act(() => mockAllIsIntersecting(true));
    const older = await screen.findByRole("button", { name: "Load older runs" });
    expect(agentTraceListCall).toHaveBeenCalledTimes(2);
    expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(1);
    await user.click(older);
    await waitFor(() => expect(older).toBeEnabled());
    act(() => mockAllIsIntersecting(true));
    expect(agentTraceListCall).toHaveBeenCalledTimes(3);
    await user.click(older);
    await waitFor(() => expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(2));
    expect(vi.mocked(agentTraceListCall).mock.calls.map(([query]) => query.cursor))
      .toEqual([undefined, "50", "100", "150"]);
  });

  it("keeps the original time window and loaded rows when another page fails", async () => {
    const user = userEvent.setup();
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-01T00:00Z"));
    vi.mocked(agentTraceListCall).mockResolvedValueOnce({
      data: runs.slice(0, 1),
      next_cursor: "next",
    });
    renderSection();
    expect(await screen.findByTestId("agent-trace-row")).toBeVisible();
    const first = vi.mocked(agentTraceListCall).mock.calls[0][0];
    now.mockReturnValue(Date.parse("2026-10-01T01:00Z"));
    vi.mocked(agentTraceListCall).mockRejectedValue(new ApiError("Please try again", 403, {}));
    act(() => mockAllIsIntersecting(true));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load more runs");
    expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(1);
    expect(screen.queryByTestId("runs-placeholder")).not.toBeInTheDocument();
    expect(agentTraceListCall).toHaveBeenCalledTimes(2);
    expect(vi.mocked(agentTraceListCall).mock.calls[1][0]).toEqual({
      ...first,
      cursor: "next",
      signal: expect.any(AbortSignal),
    });
    vi.mocked(agentTraceListCall).mockResolvedValueOnce({
      data: runs.slice(1, 2),
      next_cursor: null,
    });
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(2));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    [401, "Your session is no longer valid. Sign out and sign in again."],
    [403, "Your account does not have access to these traces."],
  ])("stops live polling after HTTP %s and explains how to recover", async (status, message) => {
    vi.useFakeTimers();
    vi.mocked(agentTraceListCall).mockRejectedValue(new ApiError("Private token details", Number(status), {}));
    renderWithProviders(<AgentTracesSection accessToken="sk-test" isActive range={ROLLING_DAY} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.getByText(`Could not load runs: ${message}`)).toBeVisible();
    expect(screen.queryByLabelText("Loaded trace summary")).toBeNull();
    expect(screen.queryByText("0 runs")).toBeNull();
    expect(screen.queryByText(/Private token details/)).not.toBeInTheDocument();
    expect(agentTraceListCall).toHaveBeenCalledOnce();
  });

  it.each([
    { code: "storage_memory_limit" },
    { detail: { code: "storage_memory_limit" } },
  ])("explains a confirmed memory failure before or during a trace read", async (body) => {
    vi.useFakeTimers();
    vi.mocked(agentTraceListCall).mockRejectedValue(new ApiError("Unavailable", 503, body));
    renderWithProviders(<AgentTracesSection accessToken="test" isActive range={PINNED_DAY} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(screen.getByRole("alert")).toHaveTextContent("ClickHouse reached its memory limit. Try again shortly.");
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });

  it("retries the first page when a refresh fails with older pages available", async () => {
    const user = userEvent.setup();
    vi.mocked(agentTraceListCall)
      .mockResolvedValueOnce({ data: runs.slice(0, 1), next_cursor: "older" })
      .mockRejectedValueOnce(new ApiError("Access denied", 403, {}))
      .mockResolvedValueOnce({ data: runs.slice(1, 2), next_cursor: null });
    renderWithProviders(<AgentTracesSection accessToken="test" isActive range={PINNED_DAY} />);
    expect(await screen.findByTestId("agent-trace-row")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Refresh traces" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not refresh runs");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(agentTraceListCall).toHaveBeenCalledTimes(3);
    expect(vi.mocked(agentTraceListCall).mock.lastCall?.[0].cursor).toBeUndefined();
  });

  it("should keep deployment setup out of the trace view when storage is not configured", async () => {
    serveService(false);
    vi.mocked(agentTraceListCall).mockRejectedValue(
      new ApiError("Agent tracing is not enabled", 501, {
        detail: "Agent tracing is not enabled",
      }),
    );
    renderSection();

    const waiting = within(await screen.findByRole("region", { name: "Waiting for traces" }));
    expect(waiting.getByRole("heading", { name: "See what your agent does" })).toBeVisible();
    expect(waiting.getByRole("alert")).toHaveTextContent("Lens cannot receive traces yet");
    expect(waiting.getByRole("button", { name: "Check for traces" })).toBeEnabled();
    expect(screen.queryByRole("link", { name: "Helm setup" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Docker setup" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Generate tracing key" })).not.toBeInTheDocument();
  });

  it("should keep the empty trace view focused on connection status", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue({
      ...(traceList as TracePage),
      data: [],
    });
    renderSection();

    const waiting = within(await screen.findByRole("region", { name: "Waiting for traces" }));
    expect(waiting.getByRole("heading", { name: "See what your agent does" })).toBeVisible();
    expect(waiting.getByRole("heading", { name: "See what your agent does" })).toBeVisible();
    expect(waiting.getByRole("button", { name: "Check for traces" })).toBeEnabled();
    expect(waiting.queryByRole("button", { name: "Copy setup instructions" })).not.toBeInTheDocument();
    expect(waiting.queryByRole("button", { name: "Generate tracing key" })).not.toBeInTheDocument();
    expect(waiting.queryByRole("alert")).not.toBeInTheDocument();
    expect(waiting.queryByRole("button", { name: "Set up manually" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Preview sample" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("tracing-setup-card")).not.toBeInTheDocument();
  });

  it("should open project connection from the waiting state", async () => {
    const user = userEvent.setup();
    const onConnectAgent = vi.fn();
    vi.mocked(agentTraceListCall).mockResolvedValue({
      ...(traceList as TracePage),
      data: [],
    });
    renderWithProviders(<AgentTracesPage accessToken="sk-test" isActive onConnectAgent={onConnectAgent} />);

    const waiting = within(await screen.findByRole("region", { name: "Waiting for traces" }));
    await user.click(waiting.getByRole("button", { name: "Connect agent" }));
    expect(onConnectAgent).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("tracing-setup-card")).not.toBeInTheDocument();
  });

  it("keeps the trace list available when traces exist outside the current time window", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue({
      ...(traceList as TracePage),
      data: [],
    });
    vi.mocked(apiClient.get).mockImplementation(async (path) => (path === "/lens/service" ? readyService : traceList));
    renderSection();
    expect(await screen.findByText("No runs in this time range")).toBeVisible();
    expect(screen.queryByTestId("tracing-setup-card")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Preview sample" })).not.toBeInTheDocument();
    expect(apiClient.get).toHaveBeenCalledWith("/v1/traces", {
      accessToken: "sk-test",
      query: { start_ms: 0, include_internal: true },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect agent" }));
    expect(await screen.findByRole("heading", { name: "Connect another agent" })).toBeVisible();
  });

  it("should recheck disabled tracing, wait for an agent, and confirm receipt using actual query results", async () => {
    const user = userEvent.setup();
    serveService(false);
    vi.mocked(agentTraceListCall).mockRejectedValue(new ApiError("Tracing is not enabled", 501, {}));
    renderSection();
    const checkTraces = await screen.findByRole("button", {
      name: "Check for traces",
    });
    vi.mocked(agentTraceListCall).mockResolvedValue({
      ...(traceList as TracePage),
      data: [],
    });
    serveService(true);
    await user.click(checkTraces);
    const waiting = within(await screen.findByRole("region", { name: "Waiting for traces" }));
    expect(waiting.getByRole("heading", { name: "See what your agent does" })).toBeVisible();
    await waitFor(() => expect(waiting.queryByRole("alert")).not.toBeInTheDocument());
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    await user.click(screen.getByRole("button", { name: "Check for traces" }));
    expect(await screen.findAllByTestId("agent-trace-row")).toHaveLength(runs.length);
    expect(screen.getByText("Traces received. Select a run to inspect it.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Preview sample" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Waiting for traces" })).not.toBeInTheDocument();
  });

  it("should keep the waiting state visible while checking and explain when tracing is still disabled", async () => {
    const user = userEvent.setup();
    serveService(false);
    const failure = new ApiError("Tracing is not enabled", 501, {});
    vi.mocked(agentTraceListCall).mockRejectedValue(failure);
    renderSection();
    const checkTraces = await screen.findByRole("button", {
      name: "Check for traces",
    });
    let rejectCheck: (error: Error) => void = () => {};
    vi.mocked(agentTraceListCall).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectCheck = reject;
        }),
    );
    await user.click(checkTraces);
    expect(await screen.findByRole("button", { name: "Checking…" })).toBeDisabled();
    expect(screen.getByRole("region", { name: "Waiting for traces" })).toBeVisible();
    await act(async () => rejectCheck(failure));
    expect(await screen.findByRole("alert")).toHaveTextContent("Lens cannot receive traces yet");
    expect(screen.getByRole("button", { name: "Check for traces" })).toBeEnabled();
  });

  it("should keep received traces and the open drawer visible during subsequent fetches", async () => {
    const user = userEvent.setup();
    serveService(false);
    vi.mocked(agentTraceListCall).mockRejectedValue(new ApiError("Tracing is not enabled", 501, {}));
    renderSection();
    const checkTraces = await screen.findByRole("button", {
      name: "Check for traces",
    });
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    serveService(true);
    await user.click(checkTraces);
    const rows = await screen.findAllByTestId("agent-trace-row");
    await user.click(rows[0]);
    const drawer = screen.getByRole("complementary", { name: "Trace details" });

    let finishRefresh: (page: TracePage) => void = () => {};
    vi.mocked(agentTraceListCall).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRefresh = resolve;
        }),
    );
    await act(async () => {
      void testQueryClient.invalidateQueries({ queryKey: ["agentTraces"] });
    });
    await waitFor(() => expect(screen.getByRole("table", { name: "Agent runs" })).toHaveAttribute("aria-busy", "true"));
    expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(runs.length);
    expect(screen.getByRole("complementary", { name: "Trace details" })).toBe(drawer);
    expect(screen.queryByRole("region", { name: "Waiting for traces" })).not.toBeInTheDocument();
    await act(async () => finishRefresh(traceList as TracePage));
  });

  it("cancels an obsolete time range while rendering the newly selected range", async () => {
    const pending = Promise.withResolvers<TracePage>();
    vi.mocked(agentTraceListCall)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ data: runs.slice(0, 1), next_cursor: null });
    const view = renderWithProviders(<AgentTracesSection accessToken="sk-test" isActive range={PINNED_DAY} />);
    await waitFor(() => expect(agentTraceListCall).toHaveBeenCalledOnce());
    expect(screen.getByText("Loading traces…")).toBeVisible();
    expect(screen.getByText("Loading runs…")).toHaveRole("status");
    expect(screen.getByRole("button", { name: "Show activity", expanded: false })).toBeDisabled();
    expect(screen.queryByLabelText("Loaded trace summary")).toBeNull();
    expect(screen.queryByText("0 runs")).toBeNull();
    const signal = vi.mocked(agentTraceListCall).mock.calls[0][0].signal;
    expect(signal?.aborted).toBe(false);

    view.rerender(<AgentTracesSection accessToken="sk-test" isActive range={{ ...PINNED_DAY, hours: 1 }} />);
    expect(await screen.findByTestId("agent-trace-row")).toBeVisible();
    expect(signal?.aborted).toBe(true);
    await act(async () => pending.resolve({ data: runs, next_cursor: null }));
    expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(1);
    expect(screen.getByLabelText("Loaded trace summary")).toHaveTextContent(/Loaded runs\s*1/);
    expect(screen.getByRole("button", { name: "Hide activity", expanded: true })).toBeEnabled();
  });

  it("separates a failed history check from the empty list and retries that check", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue({
      ...(traceList as TracePage),
      data: [],
    });
    vi.mocked(apiClient.get).mockRejectedValue(new ApiError("History unavailable", 503, {}));
    renderSection();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not check earlier traces. History unavailable");
    expect(screen.getByText("No runs in this time range")).toBeVisible();
    expect(screen.queryByText(/Could not load runs/)).not.toBeInTheDocument();

    vi.mocked(apiClient.get).mockImplementation(async (path) => (path === "/lens/service" ? readyService : traceList));
    fireEvent.click(screen.getByRole("button", { name: "Retry trace check" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByText("No runs in this time range")).toBeVisible();
    expect(agentTraceListCall).toHaveBeenCalledTimes(1);
  });

  it("should treat a proxy without the trace routes (404) like tracing being off", async () => {
    serveService(false);
    vi.mocked(agentTraceListCall).mockRejectedValue(new ApiError("Not Found", 404, { detail: "Not Found" }));
    renderSection();

    const waiting = within(await screen.findByRole("region", { name: "Waiting for traces" }));
    expect(waiting.getByRole("alert")).toHaveTextContent("Lens cannot receive traces yet");
    expect(waiting.getByRole("button", { name: "Check for traces" })).toBeEnabled();
  });

  it("lists step errors separately from investigation findings", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    renderSection();

    const rows = await screen.findAllByTestId("agent-trace-row");
    expect(rows).toHaveLength(runs.length);
    const lead = rows.find((row) => row.textContent?.includes("Should we store OTEL agent spans"));
    expect(lead).toBeDefined();
    const failed = rows.find((row) => row.textContent?.includes("acme-404")) as HTMLElement;
    expect(within(failed).getByText("2 step errors")).toBeVisible();
    expect(await within(failed).findByTitle("No completed analysis for this trace")).toHaveTextContent("-");
    expect(screen.getByRole("columnheader", { name: "Findings" })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "Failed" })).not.toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Cost" })).toBeInTheDocument();
    const costColumn = screen.getAllByRole("columnheader").findIndex((header) => header.textContent === "Cost");
    expect(within(failed).getAllByRole("cell")[costColumn]).toHaveTextContent(/^-$/);
  });

  it("shows and filters step errors even when the overall run did not fail", async () => {
    const user = userEvent.setup();
    vi.mocked(agentTraceListCall).mockResolvedValue({
      data: [
        {
          ...runs[0],
          trace_id: "recovered",
          status: "ok",
          error_count: 1,
          input_preview: "Recovered request",
        },
        {
          ...runs[1],
          trace_id: "unset",
          status: "unset",
          error_count: 2,
          input_preview: "Unset request",
        },
        {
          ...runs[2],
          trace_id: "clean",
          status: "ok",
          error_count: 0,
          input_preview: "Clean request",
        },
        {
          ...runs[2],
          trace_id: "failed",
          status: "error",
          error_count: 0,
          input_preview: "Failed request",
        },
      ],
      next_cursor: null,
    });
    renderSection();
    expect(await screen.findByText("1 step error")).toBeVisible();
    expect(screen.getByText("2 step errors")).toBeVisible();
    expect(screen.getByText("Run error")).toBeVisible();

    await user.click(screen.getByRole("combobox", { name: "Filter traces by status" }));
    await user.click(await screen.findByRole("option", { name: "With errors" }));
    expect(screen.getByText("Recovered request")).toBeVisible();
    expect(screen.getByText("Unset request")).toBeVisible();
    expect(screen.getByText("Failed request")).toBeVisible();
    expect(screen.queryByText("Clean request")).not.toBeInTheDocument();
  });

  it("distinguishes uninvestigated traces, completed clean investigations, and findings", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue({
      data: runs,
      next_cursor: null,
    });
    stubPost(async () =>
      runs.map((run, index) => ({
        trace_id: run.trace_id,
        trace_ref: run.trace_ref ?? "",
        finding_count: [null, 0, 3][index],
      })),
    );
    renderSection();
    expect(await screen.findByTitle("No completed analysis for this trace")).toHaveTextContent("-");
    expect(await screen.findByTitle("0 findings from completed analysis")).toHaveTextContent("0");
    expect(await screen.findByTitle("3 findings from completed analysis")).toHaveTextContent("3");
  });

  it("keeps failure labels out of the run totals above the findings table", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue({
      data: [{ ...runs[0], status: "error", error_count: 8 }],
      next_cursor: null,
    });
    renderSection();
    expect(await screen.findByTestId("agent-trace-row")).toBeVisible();
    expect(screen.getByLabelText("Loaded trace summary")).toHaveTextContent(/Loaded runs\s*1/);
    expect(screen.queryByText(/failed runs|with errors/)).not.toBeInTheDocument();
  });

  it("does not present a failed findings lookup as an uninvestigated or clean trace", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue({
      data: runs.slice(0, 1),
      next_cursor: null,
    });
    stubPost(() => Promise.reject(new ApiError("Unavailable", 503, {})));
    renderSection();
    expect(await screen.findByTitle("Could not load findings")).toHaveTextContent("Unavailable");
    expect(screen.queryByTitle("No completed analysis for this trace")).not.toBeInTheDocument();
  });

  it("keeps the column picker open when findings finish loading", async () => {
    const user = userEvent.setup();
    const pending = Promise.withResolvers<TraceFindingCount[]>();
    vi.mocked(agentTraceListCall).mockResolvedValue({
      data: runs.slice(0, 1),
      next_cursor: null,
    });
    stubPost(() => pending.promise);
    renderSection();
    expect(await screen.findByTestId("agent-trace-row")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Columns" }));
    expect(await screen.findByTestId("view-option-cost")).toBeVisible();
    await act(async () => {
      pending.resolve([
        {
          trace_id: runs[0].trace_id,
          trace_ref: runs[0].trace_ref ?? "",
          finding_count: 1,
        },
      ]);
    });
    expect(await screen.findByTitle("1 findings from completed analysis")).toBeVisible();
    expect(screen.getByTestId("view-option-cost")).toBeVisible();
  });

  it("keeps traces available without requesting investigation data for users without access", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue({
      data: runs,
      next_cursor: null,
    });
    vi.mocked(apiClient.post).mockClear();
    renderSection(false);
    expect(await screen.findAllByTestId("agent-trace-row")).toHaveLength(runs.length);
    expect(screen.queryByRole("columnheader", { name: "Findings" })).not.toBeInTheDocument();
    expect(apiClient.post).not.toHaveBeenCalledWith("/lens/admin/traces/findings", expect.anything());
  });

  it("shows the spend returned for a run", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue({
      ...(traceList as TracePage),
      data: [{ ...runs[0], spend: 0.025, priced_calls: runs[0].llm_calls }],
    });
    renderSection();

    const row = await screen.findByTestId("agent-trace-row");
    expect(within(row).getByText("$0.03")).toBeInTheDocument();
  });

  it("filters by input text and by trace id", async () => {
    const user = userEvent.setup();
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    renderSection();
    await screen.findAllByTestId("agent-trace-row");

    const search = screen.getByRole("combobox", { name: "Search runs" });
    await user.type(search, "acme-404");
    await waitFor(() => expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(1));

    const lead = runs.find((r) => r.name === "research_lead") as TraceSummary;
    await user.clear(search);
    await user.type(search, lead.trace_id.slice(0, 10));
    await waitFor(() =>
      expect(screen.getByTestId("agent-trace-row")).toHaveTextContent("Should we store OTEL agent spans"),
    );
  });

  it("uses recorded agent names for the column, suggestions and filter even when services are shared", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue({
      ...(traceList as TracePage),
      data: [
        ...runs.slice(1).map((run) => ({
          ...run,
          service: "shared-app",
          agent_names: ["research-agent"],
        })),
        {
          ...runs[0],
          service: "shared-app",
          agent_names: ["billing-agent", "review-agent"],
        },
      ],
    });
    const user = userEvent.setup();
    renderSection();
    await screen.findAllByTestId("agent-trace-row");

    expect(screen.getByRole("columnheader", { name: "Agent / model" })).toBeInTheDocument();
    await user.type(screen.getByRole("combobox", { name: "Search runs" }), "agent:");
    const suggestions = screen.getByRole("listbox", {
      name: "Search suggestions",
    });
    expect(
      within(suggestions)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["billing-agent", "research-agent", "review-agent"]);

    await user.click(within(suggestions).getByRole("option", { name: "review-agent" }));
    await waitFor(() => expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(1));
    const row = screen.getByTestId("agent-trace-row");
    expect(row).toHaveTextContent("billing-agent");
    expect(row).not.toHaveTextContent("shared-app");
  });

  it("shows each run's agent name with the logo of the SDK that produced it", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue({
      ...(traceList as TracePage),
      data: [
        {
          ...runs[0],
          agent_names: ["research-bot"],
          frameworks: ["claude-agent-sdk", "claude-code"],
          models: [],
        },
        { ...runs[1], agent_names: [], frameworks: ["claude-code"], models: [] },
        { ...runs[2], frameworks: [], models: [] },
        {
          ...runs[1],
          trace_id: "cross-provider-run",
          trace_ref: "",
          agent_names: ["custom-agent"],
          frameworks: ["opencode"],
          models: ["openai/gpt-5.4"],
        },
      ],
    });
    renderSection();
    const [sdkRun, cliRun, plainRun, crossProviderRun] = await screen.findAllByTestId("agent-trace-row");
    const agentColumn = screen.getAllByRole("columnheader").findIndex((header) => header.textContent === "Agent / model");
    const agentCell = (row: HTMLElement) => within(row).getAllByRole("cell")[agentColumn];

    expect(agentCell(sdkRun)).toHaveTextContent(/^research-bot$/);
    expect(within(agentCell(sdkRun)).getByTitle("research-bot, Claude Agent SDK")).toBeInTheDocument();
    expect(
      within(sdkRun).getByRole("img", {
        name: "Claude Agent SDK logo",
        hidden: true,
      }),
    ).toHaveAttribute("src", expect.stringContaining("anthropic.svg"));
    expect(agentCell(cliRun)).toHaveTextContent(/^Claude Code$/);
    expect(within(plainRun).queryByRole("img", { hidden: true })).not.toBeInTheDocument();
    expect(within(plainRun).getByTestId("span-icon")).toBeInTheDocument();
    expect(agentCell(plainRun)).toHaveTextContent((runs[2].agent_names ?? [runs[2].service]).join(", "));
    const crossProvider = within(agentCell(crossProviderRun));
    expect(crossProvider.getByText("OpenCode")).toBeVisible();
    expect(crossProvider.getByText("openai/gpt-5.4")).toBeVisible();
    expect(crossProvider.getByRole("img", { name: "OpenCode logo", hidden: true })).toHaveAttribute("src", expect.stringContaining("opencode.svg"));
    expect(crossProvider.getByRole("img", { name: "openai logo" })).toHaveAttribute("src", expect.stringContaining("openai_small.svg"));
  });

  it("opens a run in a side drawer over the list and swaps runs without closing it", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    renderSection();
    const rows = await screen.findAllByTestId("agent-trace-row");

    fireEvent.click(rows[0]);
    const drawer = screen.getByRole("complementary", { name: "Trace details" });
    expect(within(drawer).getByTestId("run-view")).toHaveTextContent(`run ${runs[0].trace_id}`);
    expect(screen.getByTestId("runs-table")).toBeInTheDocument();
    expect(rows[0]).toHaveAttribute("aria-selected", "true");

    fireEvent.click(rows[1]);
    expect(screen.getByRole("complementary", { name: "Trace details" })).toBe(drawer);
    expect(within(drawer).getByTestId("run-view")).toHaveTextContent(`run ${runs[1].trace_id}`);
    expect(rows[1]).toHaveAttribute("aria-selected", "true");
    expect(rows[0]).toHaveAttribute("aria-selected", "false");
  });

  it("closes the drawer when the open row is clicked again or Escape is pressed", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    renderSection();
    const rows = await screen.findAllByTestId("agent-trace-row");

    fireEvent.click(rows[0]);
    fireEvent.click(rows[0]);
    expect(rows[0]).toHaveAttribute("aria-selected", "false");

    fireEvent.click(rows[1]);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(rows[1]).toHaveAttribute("aria-selected", "false");
  });

  it("moves to the next and previous run with j / k and the header arrows", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    renderSection();
    const rows = await screen.findAllByTestId("agent-trace-row");

    fireEvent.click(rows[0]);
    fireEvent.keyDown(document.body, { key: "j" });
    expect(screen.getByTestId("run-view")).toHaveTextContent(`run ${runs[1].trace_id}`);
    fireEvent.keyDown(document.body, { key: "k" });
    expect(screen.getByTestId("run-view")).toHaveTextContent(`run ${runs[0].trace_id}`);
    expect(screen.getByRole("button", { name: "Previous trace (K)" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Next trace (J)" }));
    expect(screen.getByTestId("run-view")).toHaveTextContent(`run ${runs[1].trace_id}`);
  });

  it("keeps the Thread view when switching to another run and drops it on close", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    const onUrlUpdate = vi.fn();
    renderWithProviders(<AgentTracesSection accessToken="sk-test" isActive range={ROLLING_DAY} />, {
      searchParams: `?trace=${runs[0].trace_id}&view=thread&span=step-1&steps_q=tool`,
      onUrlUpdate,
    });
    const rows = await screen.findAllByTestId("agent-trace-row");

    await userEvent.click(rows[1]);
    await waitFor(() => expect(lastUrl(onUrlUpdate).get("trace")).toBe(runs[1].trace_id));
    expect(lastUrl(onUrlUpdate).get("view")).toBe("thread");
    expect(lastUrl(onUrlUpdate).has("span")).toBe(false);
    expect(lastUrl(onUrlUpdate).has("steps_q")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Close trace (Esc)" }));
    await waitFor(() => expect(lastUrl(onUrlUpdate).has("trace")).toBe(false));
    expect(lastUrl(onUrlUpdate).has("view")).toBe(false);
  });

  it("opens full screen from a shared link and drops it from the URL on close", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    const onUrlUpdate = vi.fn();
    renderWithProviders(<AgentTracesSection accessToken="sk-test" isActive range={ROLLING_DAY} />, {
      searchParams: `?trace=${runs[0].trace_id}&fullscreen=true`,
      onUrlUpdate,
    });
    const drawer = await screen.findByRole("complementary", {
      name: "Trace details",
    });
    expect(drawer).toHaveStyle({ width: "100%" });
    fireEvent.click(screen.getByRole("button", { name: "Close trace (Esc)" }));
    await waitFor(() => expect(lastUrl(onUrlUpdate).has("trace")).toBe(false));
    expect(lastUrl(onUrlUpdate).has("fullscreen")).toBe(false);
  });

  it("shows each run's end-user score and flags the whole row when a user scored it low", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue({
      data: runs,
      next_cursor: null,
    });
    const [low, good] = runs;
    const score = (trace: TraceKey, average: number, lowest: number) => ({
      trace_id: trace.trace_id,
      trace_ref: trace.trace_ref ?? "",
      count: 1,
      average,
      lowest,
    });
    stubPost(
      async (traces) => traces.map((trace) => ({ ...trace, finding_count: null })),
      async (traces) =>
        traces.map((trace) => {
          if (trace.trace_id === low.trace_id) return score(trace, 2, 2);
          if (trace.trace_id === good.trace_id) return score(trace, 9, 9);
          return unrated([trace])[0];
        }),
    );
    renderSection();

    await waitFor(() => expect(screen.getAllByTestId("feedback-score")).toHaveLength(2));
    const rows = screen.getAllByTestId("agent-trace-row");
    expect(rows).toHaveLength(runs.length);
    const lowRow = rows.find((row) => within(row).queryByText("2/10"));
    const goodRow = rows.find((row) => within(row).queryByText("9/10"));
    expect(lowRow).toHaveAttribute("data-low-feedback", "true");
    expect(lowRow).toHaveAttribute("data-flagged", "true");
    expect(goodRow).not.toHaveAttribute("data-flagged");
    expect(rows.filter((row) => row.hasAttribute("data-low-feedback"))).toHaveLength(1);
    expect(screen.queryByRole("combobox", { name: "Filter traces by feedback" })).not.toBeInTheDocument();
  });

  it("narrows the list to the zoom window named in the URL and clears it on request", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    const startMs = Date.parse(runs[0].start_time);
    const inWindow = runs.filter((run) => Math.abs(Date.parse(run.start_time) - startMs) <= 1);
    const onUrlUpdate = vi.fn();
    renderWithProviders(<AgentTracesSection accessToken="sk-test" isActive range={PINNED_DAY} />, {
      searchParams: `?from=${startMs - 1}&to=${startMs + 1}`,
      onUrlUpdate,
    });
    await waitFor(() => expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(inWindow.length));
    expect(inWindow.length).toBeLessThan(runs.length);
    fireEvent.click(screen.getByRole("button", { name: "Clear time zoom" }));
    await waitFor(() => expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(runs.length));
    expect(lastUrl(onUrlUpdate).has("from")).toBe(false);
  });

  it("keeps zoomed rows when activity is hidden and lets the user clear the zoom before showing it again", async () => {
    const user = userEvent.setup();
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    const startMs = Date.parse(runs[0].start_time);
    const onUrlUpdate = vi.fn();
    renderWithProviders(<AgentTracesSection accessToken="sk-test" isActive range={PINNED_DAY} />, {
      searchParams: `?from=${startMs - 1}&to=${startMs + 1}`,
      onUrlUpdate,
    });

    expect(await screen.findByTestId("agent-trace-row")).toHaveTextContent(previewText(runs[0].input_preview));
    const activity = screen.getByRole("region", { name: "Run activity" });
    expect(activity).toBeVisible();
    expect(screen.getByRole("button", { name: "Hide activity" })).toHaveAttribute("aria-expanded", "true");
    await user.click(screen.getByRole("button", { name: "Hide activity" }));

    expect(activity).not.toBeVisible();
    expect(screen.getByRole("button", { name: "Show activity" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(1);
    expect(screen.getByTestId("agent-trace-row")).toHaveTextContent(previewText(runs[0].input_preview));
    expect(onUrlUpdate).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Clear time zoom" }));

    await waitFor(() => expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(runs.length));
    expect(lastUrl(onUrlUpdate).has("from")).toBe(false);
    expect(lastUrl(onUrlUpdate).has("to")).toBe(false);
    expect(screen.queryByRole("button", { name: "Clear time zoom" })).not.toBeInTheDocument();
    expect(activity).not.toBeVisible();
    await user.click(screen.getByRole("button", { name: "Show activity" }));

    expect(screen.getByRole("region", { name: "Run activity" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Hide activity" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(runs.length);
  });

  it("opens the run named by ?trace= even when it is outside the loaded list, and clears it on close", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    const onUrlUpdate = vi.fn();
    renderWithProviders(<AgentTracesSection accessToken="sk-test" isActive range={ROLLING_DAY} />, {
      searchParams: "?trace=older-than-the-list&trace_ref=ref-9",
      onUrlUpdate,
    });
    const drawer = await screen.findByRole("complementary", {
      name: "Trace details",
    });
    expect(within(drawer).getByTestId("run-view")).toHaveTextContent("run older-than-the-list");
    expect(screen.getByRole("button", { name: "Next trace (J)" })).toBeDisabled();
    const rows = await screen.findAllByTestId("agent-trace-row");
    expect(rows.every((row) => row.getAttribute("aria-selected") === "false")).toBe(true);

    fireEvent.click(rows[1]);
    await waitFor(() => expect(lastUrl(onUrlUpdate).get("trace")).toBe(runs[1].trace_id));
    expect(lastUrl(onUrlUpdate).get("trace_ref")).toBe(runs[1].trace_ref ?? null);
    expect(onUrlUpdate.mock.lastCall?.[0].options.history).toBe("push");

    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(lastUrl(onUrlUpdate).has("trace")).toBe(false));
    expect(rows[1]).toHaveAttribute("aria-selected", "false");
  });

  it("reads the query from the URL and writes typed changes back", async () => {
    const user = userEvent.setup();
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    const onUrlUpdate = vi.fn();
    const mixed = runs.map((run, index) => (index === 1 ? { ...run, status: "error" as const } : run));
    vi.mocked(agentTraceListCall).mockResolvedValue({
      data: mixed,
      next_cursor: null,
    });
    const failed = filterRuns(mixed, "status:error");
    renderWithProviders(<AgentTracesSection accessToken="sk-test" isActive range={ROLLING_DAY} />, {
      searchParams: "?q=status:error",
      onUrlUpdate,
    });
    expect(await screen.findAllByTestId("agent-trace-row")).toHaveLength(failed.length);
    expect(failed.length).toBeLessThan(runs.length);
    const search = screen.getByRole("combobox", { name: "Search runs" });
    expect(search).toHaveTextContent("status:error");

    await user.clear(search);
    await waitFor(() => expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(runs.length));
    await user.type(search, "-status:error");
    await waitFor(() => expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(runs.length - failed.length));
    await waitFor(() => expect(lastUrl(onUrlUpdate).get("q")).toBe("-status:error"));
  });

  it("plots every loaded run on the timeline", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    renderWindowed();
    await screen.findAllByTestId("agent-trace-row");

    expect(screen.getByTestId("timeline")).toBeInTheDocument();
    const counts = bucketRunCounts();
    expect(counts).toHaveLength(60);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(runs.length);
  });

  it("zooms by dragging, resizes and pans the bracket, and clears with Esc", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    renderWindowed();
    await screen.findAllByTestId("agent-trace-row");
    const area = screen.getByTestId("timeline-area");
    const x = (bucket: number) => bucket * 10 + 5;
    const drag = (target: HTMLElement, from: number, to: number) => {
      fireEvent.pointerDown(target, { clientX: x(from), pointerId: 1 });
      fireEvent.pointerMove(area, { clientX: x(to), pointerId: 1 });
      fireEvent.pointerUp(area, { clientX: x(to), pointerId: 1 });
    };
    const rowCount = () => screen.queryAllByTestId("agent-trace-row").length;
    const withRuns = bucketRunCounts().flatMap((count, i) => (count > 0 ? [i] : []));
    const first = withRuns[0];
    // The pan below moves a [0, first] bracket to the far right; it must end up clear of every run.
    expect(first).toBeGreaterThan(1);
    expect(first).toBeLessThan(30);

    drag(area, 0, 1);
    expect(screen.getByTestId("timeline-selection")).toBeInTheDocument();
    expect(rowCount()).toBe(0);

    drag(screen.getByTestId("timeline-handle-hi"), 1, first);
    expect(rowCount()).toBeGreaterThan(0);

    drag(screen.getByTestId("timeline-selection"), 1, 1 - first);
    expect(rowCount()).toBeGreaterThan(0);
    drag(screen.getByTestId("timeline-selection"), 0, 59);
    expect(rowCount()).toBe(0);

    fireEvent.keyDown(screen.getByTestId("timeline"), { key: "Escape" });
    expect(screen.queryByTestId("timeline-selection")).not.toBeInTheDocument();
    expect(rowCount()).toBe(runs.length);
  });
});

describe("AgentTracesPage", () => {
  beforeEach(() => {
    testQueryClient.clear();
    vi.mocked(agentTraceListCall).mockReset();
    vi.mocked(apiClient.get).mockResolvedValue({ data: [] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("names the rolling preset while Live and pins the actual range once paused", async () => {
    const pausedAt = Date.parse("2026-10-03T12:00:00.500");
    vi.useFakeTimers({ toFake: ["Date"], now: pausedAt });
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    renderWithProviders(<AgentTracesPage accessToken="sk-test" />);
    await screen.findByTestId("runs-table");

    const trigger = screen.getByRole("button", { name: "Time range" });
    const live = screen.getByRole("button", { name: "Live" });
    expect(live).toHaveAttribute("aria-pressed", "true");
    expect(trigger).toHaveTextContent("Last 24 hours");
    expect(screen.queryByRole("combobox", { name: "Filter traces by agent" })).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Filter traces by status" })).toBeVisible();
    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh traces" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Connect agent" })).toBeEnabled();

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Last 7 days" }));
    expect(trigger).toHaveTextContent("Last 7 days");
    await waitFor(() => {
      const last = vi.mocked(agentTraceListCall).mock.calls.at(-1)?.[0];
      expect((last?.endMs ?? 0) - (last?.startMs ?? 0)).toBeGreaterThanOrEqual(7 * 24 * 3600 * 1000 - 60_000);
    });

    fireEvent.click(live);
    expect(live).toHaveAttribute("aria-pressed", "false");
    expect(trigger).toHaveTextContent(/ to /);
    expect(trigger).not.toHaveTextContent("Last 7 days");

    await waitFor(() => expect(vi.mocked(agentTraceListCall).mock.calls.at(-1)?.[0].endMs).toBe(pausedAt));
    expect(screen.getByRole("button", { name: "Connect agent" })).toBeEnabled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh traces" })).toBeEnabled());

    fireEvent.click(live);
    await waitFor(() => expect(live).toHaveAttribute("aria-pressed", "true"));
    expect(trigger).toHaveTextContent("Last 7 days");
    expect(screen.getByRole("button", { name: "Connect agent" })).toBeEnabled();
  });

  it("keeps the time controls on an empty range the user picked, instead of showing onboarding", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    renderWithProviders(<AgentTracesPage accessToken="sk-test" />);
    await screen.findByTestId("runs-table");

    vi.mocked(agentTraceListCall).mockResolvedValue({
      ...(traceList as TracePage),
      data: [],
    });
    fireEvent.click(screen.getByRole("button", { name: "Time range" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Last hour" }));

    expect(await screen.findByText("No runs in this time range")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Time range" })).toBeInTheDocument();
    expect(screen.queryByTestId("tracing-setup-card")).not.toBeInTheDocument();
  });

  it("opens on the range named by ?hours= and writes a new preset back", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    const onUrlUpdate = vi.fn();
    renderWithProviders(<AgentTracesPage accessToken="sk-test" />, {
      searchParams: "?hours=168",
      onUrlUpdate,
    });
    await screen.findByTestId("runs-table");
    const { startMs, endMs } = vi.mocked(agentTraceListCall).mock.calls[0][0];
    expect(endMs - startMs).toBeGreaterThanOrEqual(7 * 24 * 3600 * 1000 - 60_000);

    fireEvent.click(screen.getByRole("button", { name: "Time range" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Last hour" }));
    await waitFor(() => {
      const last = vi.mocked(agentTraceListCall).mock.calls.at(-1)?.[0];
      expect((last?.endMs ?? 0) - (last?.startMs ?? 0)).toBeLessThanOrEqual(3600 * 1000 + 60_000);
    });
    await waitFor(() => expect(lastUrl(onUrlUpdate).get("hours")).toBe("1"));
  });

  it("keeps the shown runs behind a search spinner while a newly picked range loads", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    renderWithProviders(<AgentTracesPage accessToken="sk-test" />);
    expect(await screen.findAllByTestId("agent-trace-row")).toHaveLength(runs.length);
    expect(screen.queryByRole("status", { name: "Loading results" })).not.toBeInTheDocument();

    let resolveWeek: (page: TracePage) => void = () => {};
    vi.mocked(agentTraceListCall).mockImplementation(
      () =>
        new Promise<TracePage>((resolve) => {
          resolveWeek = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Time range" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Last 7 days" }));

    expect(await screen.findByRole("status", { name: "Loading results" })).toBeInTheDocument();
    expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(runs.length);
    expect(screen.queryByText("Loading runs…")).not.toBeInTheDocument();

    act(() => resolveWeek({ ...(traceList as TracePage), data: runs.slice(0, 1) }));
    await waitFor(() => expect(screen.queryByRole("status", { name: "Loading results" })).not.toBeInTheDocument());
    expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(1);
  });

  it("keeps the timeline on the shown runs' window while a narrower range loads", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: Date.parse("2026-09-30T12:00Z"),
    });
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    renderWithProviders(<AgentTracesPage accessToken="sk-test" />, {
      searchParams: "?hours=24",
    });
    expect(await screen.findAllByTestId("agent-trace-row")).toHaveLength(runs.length);
    const sum = () => bucketRunCounts().reduce((a, b) => a + b, 0);
    expect(sum()).toBe(runs.length);

    vi.mocked(agentTraceListCall).mockImplementation(() => new Promise<TracePage>(() => {}));
    fireEvent.click(screen.getByRole("button", { name: "Time range" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Last hour" }));

    expect(await screen.findByRole("status", { name: "Loading results" })).toBeInTheDocument();
    expect(screen.getAllByTestId("agent-trace-row")).toHaveLength(runs.length);
    expect(sum()).toBe(runs.length);
  });

  it("asks the proxy for the last 24 hours by default", async () => {
    vi.mocked(agentTraceListCall).mockResolvedValue(traceList as TracePage);
    renderWithProviders(<AgentTracesPage accessToken="sk-test" />);
    await screen.findByTestId("runs-table");

    const { startMs, endMs } = vi.mocked(agentTraceListCall).mock.calls[0][0];
    expect(endMs - startMs).toBeGreaterThanOrEqual(24 * 3600 * 1000 - 60_000);
    expect(endMs - startMs).toBeLessThan(24 * 3600 * 1000 + 120_000);
  });
});
