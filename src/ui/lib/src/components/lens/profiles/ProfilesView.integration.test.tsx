import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderWithLens, stubGateway } from "../../../../tests/lens-test-utils";
import { testQueryClient } from "../../../../tests/test-utils";
import type { LensAgents } from "../agents/AgentScoped";
import { ProfilesView } from "./ProfilesView";

const ranked = async (by = "runs") => within(await screen.findByRole("list", { name: `Profiles ranked by ${by}` }));
import type { ProfileDetail, ProfilesMatrix, ProfilesOverview, ProfileSummary } from "./schemas";

const agents: LensAgents = {
  agent: "assistant",
  select: vi.fn(),
  list: {
    agents: [
      {
        name: "assistant",
        runs: 20,
        failed_runs: 0,
        last_seen: new Date().toISOString(),
        frameworks: [],
      },
    ],
    isLoading: false,
    error: null,
  },
};

const summary = (profile_id: string, name: string, overrides: Partial<ProfileSummary> = {}): ProfileSummary => ({
  profile_id,
  name,
  source: profile_id.startsWith("recorded:") ? "recorded" : "unclassified",
  run_count: 10,
  share: 0.5,
  request_count: 12,
  cost_observations: 12,
  spend_usd: 1.5,
  ...overrides,
});

const overview = (overrides: Partial<ProfilesOverview> = {}): ProfilesOverview => ({
  window: { agent: "assistant", start_ms: 0, end_ms: 1 },
  coverage: { runs_listed: 20, runs_resolved: 20, truncated: false },
  totals: {
    runs: 20,
    requests: 18,
    matched_requests: 15,
    cost_observations: 12,
    spend_usd: 1.5,
    other_agent_requests: 0,
    shared_requests: 0,
  },
  profiles: [
    summary("recorded:Coding", "Coding"),
    summary("unclassified", "Unclassified", {
      spend_usd: null,
      cost_observations: 0,
      request_count: 6,
    }),
  ],
  points: [],
  ...overrides,
});

const matrix: ProfilesMatrix = {
  window: { agent: "assistant", start_ms: 0, end_ms: 1 },
  coverage: { runs_listed: 20, runs_resolved: 20, truncated: false },
  profiles: [
    {
      profile_id: "recorded:Coding",
      name: "Coding",
      source: "recorded",
      required_capabilities: null,
    },
  ],
  models: [
    {
      column_key: "id:dep-sonnet",
      model_config_id: "dep-sonnet",
      model_name: "claude-sonnet",
      model_group: "claude-sonnet",
      provider: "anthropic",
      configured: true,
      capabilities: {
        function_calling: true,
        vision: null,
        reasoning: null,
        structured_output: null,
      },
    },
  ],
  cells: [
    {
      profile_id: "recorded:Coding",
      column_key: "id:dep-sonnet",
      request_count: 12,
      avg_cost_usd: null,
      cost_observations: 0,
      p95_latency_ms: 900,
      latency_observations: 12,
      eval_success_rate: null,
      eval_sample_count: 0,
    },
  ],
  compatibility: [],
  other_agent_requests: 0,
};

const detail = (profileId: string): ProfileDetail => ({
  window: { agent: "assistant", start_ms: 0, end_ms: 1 },
  coverage: { runs_listed: 20, runs_resolved: 20, truncated: false },
  profile: summary(profileId, "Coding"),
  definition: null,
  runs: [
    {
      trace_id: "trace-1",
      trace_ref: "REF1",
      start_ms: 0,
      input_preview: "Fix the login test",
      request_count: 2,
      spend_usd: 0.4,
      resolved: true,
    },
  ],
  models: [],
});

function routes(
  proxy: ReturnType<typeof stubGateway>,
  data: {
    overview?: ProfilesOverview;
    admin?: boolean;
    draft?: unknown;
    decisionModels?: string[];
  } = {},
) {
  proxy.get.mockImplementation(async (path, request) => {
    if (path === "/lens/admin/signals") {
      return {
        model: "judge",
        threshold: 0.8,
        signals: [
          {
            id: "repeat",
            name: "Repeated request",
            question: "Was it repeated?",
          },
        ],
      };
    }
    if (path === "/lens/profiles/overview")
      return (
        data.overview ??
        (request.query.signal_id
          ? overview({
              unfiltered_runs: 20,
              coverage: { runs_listed: 3, runs_resolved: 3, truncated: false },
              totals: {
                runs: 3,
                requests: 4,
                matched_requests: 4,
                cost_observations: 4,
                spend_usd: 0.4,
                other_agent_requests: 0,
                shared_requests: 0,
              },
              profiles: [
                summary("recorded:Coding", "Coding", {
                  run_count: 3,
                  share: 1,
                  request_count: 4,
                  cost_observations: 4,
                  spend_usd: 0.4,
                }),
              ],
            })
          : overview())
      );
    if (path === "/lens/profiles/matrix") return matrix;
    if (path === "/lens/profiles/flow")
      return {
        window: matrix.window,
        coverage: matrix.coverage,
        profiles: matrix.profiles,
        models: matrix.models,
        paths: [
          {
            profile_id: "recorded:Coding",
            column_key: "id:dep-sonnet",
            outcome: "completed",
            harness: "claude-code",
            spend_usd: 2.4,
            request_count: 11,
            input_tokens: 9000,
            output_tokens: 600,
          },
          {
            profile_id: "recorded:Coding",
            column_key: "id:dep-sonnet",
            outcome: "errored",
            harness: "codex",
            spend_usd: 0.4,
            request_count: 1,
            input_tokens: 350,
            output_tokens: 50,
          },
        ],
        pending_runs: 0,
      };
    if (path === "/lens/profiles/detail") {
      const result = detail(String(request.query.profile_id));
      return request.query.signal_id ? { ...result, profile: { ...result.profile, run_count: 3 } } : result;
    }
    if (path === "/lens/profiles/taxonomy")
      return {
        taxonomy: data.draft ?? null,
        active: null,
        discovery_available: false,
        can_write: data.admin ?? false,
      };
    if (path === "/lens/profiles/settings")
      return {
        settings: {
          agent: "assistant",
          enabled: false,
          models: { discovery: "", embedding: "", classification: "" },
          revision: 0,
          updated_at: null,
        },
        defaults: { discovery: "", embedding: "", classification: "" },
        options: {
          discovery: [],
          embedding: [],
          classification: data.decisionModels ?? [],
        },
        can_write: data.admin ?? false,
      };
    throw new Error(`unexpected ${path}`);
  });
}

beforeEach(() => {
  testQueryClient.clear();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("compares cross-agent spend and opens the exact previous-period trace filter", async () => {
  const proxy = stubGateway();
  routes(proxy);
  const serve = proxy.get.getMockImplementation();
  proxy.get.mockImplementation(async (path, request) => {
    if (path !== "/lens/profiles/spend") return serve?.(path, request);
    const current = { spend: 4, requests: 4, priced: 2, classified: 3 };
    const previous = { spend: 1, requests: 2, priced: 1, classified: 1 };
    const testing = { current: { ...current, trace_count: 3 }, previous: { ...previous, trace_count: 2 } };
    const documentation = { ...previous, requests: 1, trace_count: 1 };
    return { current, previous, rows: { Testing: testing, Documentation: { current: documentation, previous: documentation } }, partial: false };
  });
  const onUrlUpdate = vi.fn();
  const user = userEvent.setup();
  renderWithLens(<ProfilesView agents={agents} />, { onUrlUpdate });
  await user.click(screen.getByRole("button", { name: "Compare spend" }));
  const row = await screen.findByRole("row", { name: /^Testing/ });
  expect(row).toHaveTextContent("50% priced · 75% classified");
  expect(row).toHaveTextContent("+$3.00");
  const documentation = screen.getByRole("row", { name: /^Documentation/ });
  expect(documentation).toHaveTextContent("100% priced · 100% classified · 1 request");
  expect(documentation).not.toHaveTextContent("1 requests");
  expect(within(documentation).getByRole("button", { name: "1 trace for Documentation, current period" })).toHaveTextContent(/^1 trace$/);
  await user.click(within(row).getByRole("button", { name: "2 traces for Testing, previous period" }));
  await waitFor(() => expect(onUrlUpdate).toHaveBeenCalledWith(expect.objectContaining({
    searchParams: expect.any(URLSearchParams),
  })));
  const params = onUrlUpdate.mock.lastCall?.[0].searchParams;
  expect(params.get("tab")).toBe("traces");
  expect(params.get("spend_group")).toBe("work");
  expect(params.get("spend_label")).toBe("Testing");
  expect(params.get("spend_previous")).toBe("true");
});

it("filters the page through a removable chip and restores all profiles on clear", async () => {
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy);
  renderWithLens(<ProfilesView agents={agents} canViewSignals />);

  expect((await ranked()).getByRole("button", { name: /Unclassified/ })).toBeVisible();
  expect(screen.queryByRole("textbox", { name: "Find a signal" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Filter", exact: true }));
  await user.click(
    await screen.findByRole("button", {
      name: "Repeated request",
      exact: true,
    }),
  );

  expect(
    await screen.findByRole("button", {
      name: "Edit signal filter: Repeated request",
    }),
  ).toBeVisible();
  expect(await screen.findByText("of 20 runs")).toBeVisible();
  const list = await ranked();
  expect(list.getByRole("button", { name: /Coding/ })).toHaveTextContent("3 runs");
  expect(list.queryByRole("button", { name: /Unclassified/ })).not.toBeInTheDocument();
  expect(proxy.get).toHaveBeenCalledWith(
    "/lens/profiles/matrix",
    expect.objectContaining({
      query: expect.objectContaining({ signal_id: "repeat" }),
    }),
  );
  await user.click(screen.getByRole("button", { name: "Remove signal filter" }));

  expect((await ranked()).getByRole("button", { name: /Unclassified/ })).toBeVisible();
  expect(screen.queryByText("of 20 runs")).not.toBeInTheDocument();
});

it("keeps a shared signal filter in task details and investigation scope", async () => {
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy);
  const onUrlUpdate = vi.fn();
  renderWithLens(<ProfilesView agents={agents} canViewSignals />, {
    searchParams: "?tab=profiles&agent=assistant&hours=168&profile_signal=repeat",
    onUrlUpdate,
  });
  await user.click((await ranked()).getByRole("button", { name: /Coding/ }));
  expect(await screen.findByText("Fix the login test")).toBeVisible();
  expect(proxy.get).toHaveBeenCalledWith(
    "/lens/profiles/detail",
    expect.objectContaining({
      query: expect.objectContaining({
        signal_id: "repeat",
        profile_id: "recorded:Coding",
      }),
    }),
  );
  await user.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Investigate 3 runs",
    }),
  );
  await waitFor(() => expect(onUrlUpdate.mock.lastCall?.[0].queryString).toContain("dialog=new"));
  const url = new URLSearchParams(onUrlUpdate.mock.lastCall?.[0].queryString);
  expect(url.get("profile_signal")).toBe("repeat");
  expect(url.get("profile")).toBe("recorded:Coding");
  expect(url.get("hours")).toBe("168");
  expect(url.get("agent")).toBe("assistant");
});

it("retains the filter controls when no runs match", async () => {
  const proxy = stubGateway();
  routes(proxy, {
    overview: overview({
      unfiltered_runs: 20,
      profiles: [],
      totals: { ...overview().totals, runs: 0 },
    }),
  });
  renderWithLens(<ProfilesView agents={agents} canViewSignals />, {
    searchParams: "?profile_signal=repeat",
  });
  expect(await screen.findByText("No runs match this filter")).toBeVisible();
  expect(screen.getByRole("button", { name: "Remove signal filter" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: /Investigate/ })).not.toBeInTheDocument();
});

it("does not query Signals from a shared link for viewers without Signals access", async () => {
  const proxy = stubGateway();
  routes(proxy);
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?profile_signal=repeat",
  });

  expect((await ranked()).getByRole("button", { name: /Coding/ })).toHaveTextContent("10 runs");
  expect(screen.queryByRole("combobox", { name: "Signal" })).not.toBeInTheDocument();
  expect(proxy.get).not.toHaveBeenCalledWith("/lens/admin/signals", expect.anything());
  expect(proxy.get).not.toHaveBeenCalledWith(
    "/lens/profiles/overview",
    expect.objectContaining({
      query: expect.objectContaining({ signal_id: "repeat" }),
    }),
  );
});

it("waits for the navigation agent instead of querying all agents", async () => {
  const proxy = stubGateway();
  renderWithLens(<ProfilesView agents={{ ...agents, agent: null }} />);
  expect(await screen.findByText("Select an agent to explore its tasks")).toBeVisible();
  expect(proxy.get).not.toHaveBeenCalled();
});

it("shows run and spend figures, never a missing cost as zero, and selects a profile by id", async () => {
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy);
  const onUrlUpdate = vi.fn();
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant",
    onUrlUpdate,
  });

  const list = await ranked();
  const unclassified = list.getByRole("button", { name: /Unclassified/ });
  expect(unclassified).toHaveTextContent("no cost data");
  expect(unclassified).not.toHaveTextContent("$0");
  expect(screen.getByText("cost known for 12 of 18 requests")).toBeVisible();
  expect(proxy.get).toHaveBeenCalledWith(
    "/lens/profiles/overview",
    expect.objectContaining({
      query: expect.objectContaining({ agent: "assistant" }),
    }),
  );

  await user.click(list.getByRole("button", { name: /Coding/ }));

  await waitFor(() =>
    expect(new URLSearchParams(onUrlUpdate.mock.lastCall?.[0].queryString).get("profile")).toBe("recorded:Coding"),
  );
});

it("shows heatmap cells without cost evidence as no data and without compatibility notes", async () => {
  const proxy = stubGateway();
  routes(proxy);
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant",
  });

  await userEvent.setup().click(await screen.findByRole("radio", { name: "Avg cost" }));

  const cell = screen.getByRole("button", {
    name: "Coding on claude-sonnet: No data",
  });
  expect(cell).toHaveTextContent("No data");
  expect(cell).not.toHaveTextContent(/requirement|metadata/i);
});

it("translates an older label link to the profile id and investigates it", async () => {
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy);
  const onUrlUpdate = vi.fn();
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant&hours=168&profile=Coding",
    onUrlUpdate,
  });

  expect(await screen.findByText("Fix the login test")).toBeVisible();
  expect(proxy.get).toHaveBeenCalledWith(
    "/lens/profiles/detail",
    expect.objectContaining({
      query: expect.objectContaining({ profile_id: "recorded:Coding" }),
    }),
  );
  await user.click(screen.getByRole("button", { name: "Investigate these runs" }));

  await waitFor(() => expect(onUrlUpdate.mock.lastCall?.[0].queryString).toContain("dialog=new"));
  const url = new URLSearchParams(onUrlUpdate.mock.lastCall?.[0].queryString);
  expect(url.get("profile")).toBe("recorded:Coding");
  expect(url.get("agent")).toBe("assistant");
  expect(url.get("hours")).toBe("168");
  expect(url.get("tab")).toBe("findings");
});

it("shows a reopened profile's new detail after refreshing a zoomed range", async () => {
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy);
  const serve = proxy.get.getMockImplementation();
  let preview = "Fix the login test";
  proxy.get.mockImplementation(async (path, request) => {
    if (path !== "/lens/profiles/detail") return serve?.(path, request);
    const current = detail(String(request.query.profile_id));
    return {
      ...current,
      runs: current.runs.map((run) => ({ ...run, input_preview: preview })),
    };
  });
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant&from=1000&to=2000&profile=recorded:Coding",
  });
  expect(await screen.findByText("Fix the login test")).toBeVisible();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

  preview = "Fix the signup test";
  await user.click(screen.getByRole("button", { name: "Refresh usage profiles" }));
  await user.click((await ranked()).getByRole("button", { name: /Coding/ }));

  expect(await screen.findByText("Fix the signup test")).toBeVisible();
  expect(screen.queryByText("Fix the login test")).not.toBeInTheDocument();
});

it("says when request figures cover only part of the listed runs", async () => {
  const proxy = stubGateway();
  routes(proxy, {
    overview: overview({
      coverage: { runs_listed: 5000, runs_resolved: 1200, truncated: true },
    }),
  });
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant",
  });

  expect(await screen.findByText(/cover 1,200 of 5,000 listed runs/)).toBeVisible();
  expect(screen.getByText("at least, first 5,000 listed")).toBeVisible();
});

it("keeps an exact run count when only request figures stop early", async () => {
  const proxy = stubGateway();
  routes(proxy, {
    overview: overview({
      coverage: { runs_listed: 20, runs_resolved: 12, truncated: false },
    }),
  });
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant",
  });

  expect(await screen.findByText(/cover 12 of 20 listed runs/)).toBeVisible();
  expect(screen.getByText("each run counted once")).toBeVisible();
  expect(screen.queryByText(/at least/)).not.toBeInTheDocument();
});

it("lets a failed overview be retried without showing stale figures", async () => {
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy);
  const serve = proxy.get.getMockImplementation();
  let failed = false;
  proxy.get.mockImplementation(async (path, request) => {
    if (path === "/lens/profiles/overview" && !failed) {
      failed = true;
      throw new Error("Profiles unavailable");
    }
    return serve?.(path, request);
  });
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant",
  });

  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load usage profiles");
  expect(screen.queryByRole("list", { name: "Profiles ranked by runs" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Refresh usage profiles" }));

  expect((await ranked()).getByRole("button", { name: /Coding/ })).toBeVisible();
});

it("preserves earlier figures and reports a failed background refresh", async () => {
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy);
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant",
  });
  expect((await ranked()).getByRole("button", { name: /Coding/ })).toBeVisible();
  expect(await screen.findByRole("button", { name: "Coding on claude-sonnet: 12" })).toBeVisible();
  const serve = proxy.get.getMockImplementation();
  proxy.get.mockImplementation(async (path, request) => {
    if (path === "/lens/profiles/overview" || path === "/lens/profiles/matrix") throw new Error("Profiles unavailable");
    return serve?.(path, request);
  });

  await testQueryClient.refetchQueries({ queryKey: ["lens"] });

  expect(await screen.findByText("Could not load usage profiles")).toBeVisible();
  expect(screen.getByRole("list", { name: "Profiles ranked by runs" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Coding on claude-sonnet: 12" })).toBeVisible();
  proxy.get.mockImplementation(async (path, request) => serve?.(path, request));
  await user.click(screen.getByRole("button", { name: "Refresh usage profiles" }));

  expect((await ranked()).getByRole("button", { name: /Coding/ })).toBeVisible();
});

it("ranks by spend with unknown cost last instead of as zero", async () => {
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy, {
    overview: overview({
      profiles: [
        summary("unclassified", "Unclassified", {
          spend_usd: null,
          cost_observations: 0,
          request_count: 6,
        }),
        summary("recorded:Free", "Free tier", { spend_usd: 0 }),
        summary("recorded:Coding", "Coding", {
          spend_usd: 1.5,
          cost_observations: 4,
          request_count: 12,
        }),
      ],
    }),
  });
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant",
  });

  await user.click(await screen.findByRole("radio", { name: "Spend" }));

  const rows = (await ranked("spend")).getAllByRole("button");
  expect(rows.map((row) => row.textContent)).toEqual([
    expect.stringContaining("Coding"),
    expect.stringContaining("Free tier"),
    expect.stringContaining("Unclassified"),
  ]);
  expect(rows[0]).toHaveTextContent("cost known for 4 of 12 requests");
  expect(rows[1]).toHaveTextContent("$0.00");
  expect(rows[2]).toHaveTextContent("No cost data");
});

it("switches between the breakdown and the similarity map through the URL", async () => {
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy);
  const onUrlUpdate = vi.fn();
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant",
    onUrlUpdate,
  });

  await user.click(await screen.findByRole("tab", { name: "Similarity map" }));

  await waitFor(() =>
    expect(new URLSearchParams(onUrlUpdate.mock.lastCall?.[0].queryString).get("profile_view")).toBe("similarity"),
  );
  expect(await screen.findByText("No similarity positions in this range")).toBeVisible();
  expect(screen.queryByRole("list", { name: "Profiles ranked by runs" })).not.toBeInTheDocument();

  await user.click(screen.getByRole("tab", { name: "Breakdown" }));

  await waitFor(() =>
    expect(new URLSearchParams(onUrlUpdate.mock.lastCall?.[0].queryString).has("profile_view")).toBe(false),
  );
  expect(await ranked()).toBeTruthy();
});

it("opens the similarity map from a shared link", async () => {
  const proxy = stubGateway();
  routes(proxy, {
    overview: overview({
      points: [
        { trace_id: "t1", profile_id: "recorded:Coding", x: 1, y: 1 },
        { trace_id: "t2", profile_id: "unclassified", x: 2, y: 2 },
      ],
    }),
  });
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant&profile_view=similarity",
  });

  expect(await screen.findByText(/2 of 20 runs on the map/)).toBeVisible();
  expect(screen.getByRole("tab", { name: "Similarity map" })).toHaveAttribute("aria-selected", "true");
  expect(within(screen.getByRole("region", { name: "Categories" })).getByRole("button", { name: /^Unclassified/ })).toHaveAccessibleName(
    "Unclassified, 10 runs, 1 shown on map",
  );
});

it("lets the map focus and zoom a group without a modal in the way, and opens details on request", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class implements ResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        const size = [{ inlineSize: 600, blockSize: 360 }];
        this.callback(
          [
            {
              target,
              contentRect: new DOMRect(0, 0, 600, 360),
              borderBoxSize: size,
              contentBoxSize: size,
              devicePixelContentBoxSize: size,
            },
          ],
          this,
        );
      }
      unobserve() {}
      disconnect() {}
    },
  );
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy, {
    overview: overview({
      profiles: [
        summary("task:billing", "Answer billing questions", {
          source: "enhanced",
        }),
        summary("task:password", "Reset a forgotten password", {
          source: "enhanced",
        }),
      ],
      points: [
        { trace_id: "b1", profile_id: "task:billing", x: 0, y: 0 },
        { trace_id: "b2", profile_id: "task:billing", x: 1, y: 1 },
        { trace_id: "p1", profile_id: "task:password", x: 100, y: 100 },
      ],
    }),
  });
  const onUrlUpdate = vi.fn();
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant&profile_view=similarity",
    onUrlUpdate,
  });

  await user.click(
    await screen.findByRole("button", {
      name: "Answer billing questions, 2 runs on the map",
    }),
  );
  await user.click(screen.getByRole("button", { name: "Zoom to selection" }));

  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Show all groups" })).toHaveAttribute("aria-pressed", "true");
  expect(
    screen.queryByRole("button", {
      name: /Reset a forgotten password, 1 run on the map/,
    }),
  ).not.toBeInTheDocument();
  expect(onUrlUpdate.mock.calls.some(([update]) => new URLSearchParams(update.queryString).has("profile"))).toBe(false);

  await user.click(screen.getByRole("button", { name: "View details" }));

  expect(await screen.findByRole("dialog")).toBeVisible();
  await waitFor(() =>
    expect(new URLSearchParams(onUrlUpdate.mock.lastCall?.[0].queryString).get("profile")).toBe("task:billing"),
  );
  expect(proxy.get).toHaveBeenCalledWith(
    "/lens/profiles/detail",
    expect.objectContaining({
      query: expect.objectContaining({ profile_id: "task:billing" }),
    }),
  );
});

it("opens task discovery settings from the header for admins without calling a model", async () => {
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy, { admin: true });
  proxy.post.mockResolvedValue({
    eligible_runs: 0,
    sample_runs: 0,
    previews: [],
  });
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant",
  });

  expect(await ranked()).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Reviewed tasks" })).not.toBeInTheDocument();
  await user.click(await screen.findByRole("button", { name: "Task discovery" }));

  expect(await screen.findByRole("dialog", { name: "Set up task discovery" })).toBeVisible();
  expect(await screen.findByRole("button", { name: "Start classifying" })).toBeVisible();
  expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  expect(
    proxy.post.mock.calls.map(([path]) => path).filter((path) => path !== "/lens/profiles/discovery/preview"),
  ).toEqual([]);
  expect(proxy.put).not.toHaveBeenCalled();
});

it("hides task discovery from readers when there is nothing discovered to show", async () => {
  const proxy = stubGateway();
  routes(proxy);
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant",
  });

  expect(await ranked()).toBeTruthy();
  await waitFor(() =>
    expect(testQueryClient.getQueryState(["lens", "profile-taxonomy", "test", "assistant"])?.status).toBe("success"),
  );
  expect(screen.queryByRole("button", { name: "Task discovery" })).not.toBeInTheDocument();
});

const unconfigured = () =>
  overview({
    profiles: [
      summary("unconfigured", "Not configured", {
        source: "unconfigured",
        run_count: 20,
        share: 1,
      }),
    ],
  });

it.each([
  {
    who: "an admin without decision models",
    admin: true,
    decisionModels: [],
    text: "Choose an available model for all three roles",
  },
  {
    who: "an admin with a decision model",
    admin: true,
    decisionModels: ["typesafe"],
    text: "Choose an available model for all three roles",
  },
  {
    who: "a reader",
    admin: false,
    decisionModels: [],
    text: "A Lens administrator can start classification",
  },
])("tells $who that task classification is not configured", async ({ admin, decisionModels, text }) => {
  const proxy = stubGateway();
  routes(proxy, { overview: unconfigured(), admin, decisionModels });
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant",
  });

  expect(await screen.findByText("Task discovery is disabled")).toBeVisible();
  await userEvent.setup().click(
    screen.getByRole("button", {
      name: admin ? "Set it up" : "View setup",
    }),
  );
  expect(await screen.findByText(new RegExp(text))).toBeVisible();
  expect(screen.getByRole("button", { name: "Start classifying" })).toBeDisabled();
});

it("opens task discovery from the not configured notice", async () => {
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy, { overview: unconfigured(), admin: true });
  proxy.post.mockResolvedValue({
    eligible_runs: 0,
    sample_runs: 0,
    previews: [],
  });
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant",
  });

  await user.click(await screen.findByRole("button", { name: "Set it up" }));

  expect(await screen.findByRole("dialog", { name: "Set up task discovery" })).toBeVisible();
});

it("keeps recorded category data visible alongside the optional setup bar", async () => {
  const proxy = stubGateway();
  routes(proxy, { admin: true });
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant",
  });

  expect(await ranked()).toBeTruthy();
  expect(screen.getByText("Task discovery is disabled")).toBeVisible();
});

it("opens token flow from its tab and enables the default work types in one click", async () => {
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy, { admin: true, decisionModels: ["gpt-mini"] });
  proxy.post.mockResolvedValue({ taxonomy: null, active: null, discovery_available: false, can_write: true });
  renderWithLens(<ProfilesView agents={agents} />, { searchParams: "?tab=profiles&agent=assistant" });

  await user.click(await screen.findByRole("tab", { name: "Token flow" }));

  expect(await screen.findByText("10K tokens")).toBeVisible();
  const table = within(screen.getByRole("table", { name: "Tokens by work type" }));
  const row = within(table.getByRole("row", { name: /Coding/ }));
  expect(row.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["100%", "9,350", "650", "12", "4.0%"]);
  await user.click(await screen.findByRole("button", { name: "Enable with defaults" }));

  await waitFor(() =>
    expect(proxy.post).toHaveBeenCalledWith(
      "/lens/profiles/work-types",
      expect.objectContaining({
        body: expect.objectContaining({
          agent: "assistant",
          revision: 0,
          classification: "gpt-mini",
          work_types: expect.arrayContaining([expect.objectContaining({ name: "Incident remediation" })]),
        }),
      }),
    ),
  );
});

it("still offers work type setup when the agent's only discovery failed", async () => {
  const proxy = stubGateway();
  routes(proxy, {
    admin: true,
    draft: {
      taxonomy_id: "tax",
      agent: "assistant",
      version: 1,
      revision: 1,
      status: "failed",
      tasks: [],
      points: [],
      job: null,
      discovered_at: null,
      frozen_at: null,
      error: "The discovery model returned no categories",
      models: { distill: "", embedding: "", synthesis: "", decision: "" },
      discovery: null,
      windows: [],
    },
  });
  renderWithLens(<ProfilesView agents={agents} />, { searchParams: "?tab=profiles&agent=assistant&profile_view=flow" });

  expect(await screen.findByRole("button", { name: "Enable with defaults" })).toBeVisible();
});

it("deep links to token flow and tells a viewer who cannot enable it to ask an administrator", async () => {
  const proxy = stubGateway();
  routes(proxy);
  renderWithLens(<ProfilesView agents={agents} />, { searchParams: "?tab=profiles&agent=assistant&profile_view=flow" });

  expect(await screen.findByText("A Lens administrator can enable token flow for this agent.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Enable with defaults" })).toBeDisabled();
  expect(screen.getByRole("tab", { name: "Token flow" })).toHaveAttribute("aria-selected", "true");
});

it("switches to known spend, filters a harness, and requests the corresponding classified runs", async () => {
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy);
  renderWithLens(<ProfilesView agents={agents} />, { searchParams: "?tab=profiles&agent=assistant&profile_view=flow" });
  const measure = await screen.findByRole("combobox", { name: "Measure" });
  fireEvent.change(measure, { target: { value: "cost" } });
  const chart = screen.getByRole("region", { name: "Token flow from total to work type to model to outcome" });
  expect(within(chart).getByText(/All matching requests: \$2\.80/)).toBeVisible();
  fireEvent.change(screen.getByRole("combobox", { name: "Harness" }), { target: { value: "h:codex" } });
  expect(await screen.findByText(/All matching requests: \$0\.40/)).toBeVisible();
  const table = within(screen.getByRole("table", { name: "Tokens by work type" }));
  await user.click(table.getByRole("button", { name: "Coding" }));
  const runs = within(await screen.findByRole("dialog", { name: "Classified runs" }));
  await user.click(await runs.findByRole("button", { name: /trace-1/ }));
  const evidence = within(await screen.findByRole("dialog", { name: "Classifier evidence" }));
  expect(evidence.getByText("Fix the login test")).toBeVisible();
  expect(proxy.get).toHaveBeenCalledWith("/lens/profiles/detail", expect.objectContaining({
    query: expect.objectContaining({ profile_id: "recorded:Coding", flow_harness: "codex" }),
  }));
});

it("explains an unmatched harness and restores the flow when the filter is cleared", async () => {
  const user = userEvent.setup();
  routes(stubGateway());
  renderWithLens(<ProfilesView agents={agents} />, {
    searchParams: "?tab=profiles&agent=assistant&profile_view=flow&flow_harness=cursor",
  });

  expect(await screen.findByText("No requests match the Cursor harness filter.")).toBeVisible();
  expect(screen.queryByText(/No tokens were recorded/)).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Clear harness filter" }));
  expect(await screen.findByRole("table", { name: "Tokens by work type" })).toBeVisible();
  expect(screen.getByRole("combobox", { name: "Harness" })).toHaveValue("all");
});

it("closes the classified runs sheet when switching to another agent with cached flow data", async () => {
  const user = userEvent.setup();
  const proxy = stubGateway();
  routes(proxy);
  const otherAgent = {
    ...agents,
    agent: "reviewer",
    list: { ...agents.list, agents: [...agents.list.agents, { ...agents.list.agents[0], name: "reviewer" }] },
  };
  const table = () => screen.findByRole("table", { name: "Tokens by work type" });
  const { rerender } = renderWithLens(<ProfilesView agents={otherAgent} />, {
    searchParams: "?tab=profiles&agent=reviewer&profile_view=flow",
  });
  await table();
  rerender(<ProfilesView agents={agents} />);
  await user.click(within(await table()).getByRole("button", { name: "Coding" }));
  expect(await screen.findByRole("dialog", { name: "Classified runs" })).toBeVisible();

  rerender(<ProfilesView agents={otherAgent} />);
  expect(await table()).toBeVisible();
  expect(screen.queryByRole("dialog", { name: "Classified runs" })).not.toBeInTheDocument();
  expect(proxy.get).not.toHaveBeenCalledWith("/lens/profiles/detail", expect.objectContaining({
    query: expect.objectContaining({ agent: "reviewer" }),
  }));
});
