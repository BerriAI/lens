import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders, testQueryClient } from "../../../tests/test-utils";
import { requestPath } from "../../../tests/lens-test-utils";
import { LensWorkspace } from "./LensWorkspace";
import { LensHostProvider } from "../../host/LensHost";
import { GATEWAY_FRAME_CHANNEL } from "../../host/gatewayFrame";
import { DEFAULT_SIGNAL_THRESHOLD } from "./model/signals";

const admin = { accessToken: "test-token", userRole: "Admin", readOnly: false };
vi.mock("./traces/list/AgentTracesPage", () => ({
  default: ({ isActive }: { isActive: boolean }) => <div>Trace polling {isActive ? "active" : "paused"}</div>,
}));
vi.mock("./investigations/InvestigationsView", () => ({
  InvestigationsView: ({ readOnly }: { readOnly: boolean }) => (
    <div>{readOnly ? "Read-only investigations" : "Manage investigations"}</div>
  ),
}));

describe("Lens navigation", () => {
  beforeEach(() => {
    testQueryClient.clear();
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) => {
        const path = requestPath(input);
        if (path === "/lens/workspace/experience") return Response.json({mode:"developer",revision:1,can_manage:true,can_scope:true,user_id:"example",name:"Example"});
        if (path === "/lens/admin/signals/overview")
          return Response.json({
            since: new Date().toISOString(),
            limit: 500,
            truncated: false,
            evaluated: 0,
            failed: 0,
            partial: 0,
            matches: [],
          });
        if (path === "/lens/admin/alerts/rules/overview")
          return Response.json({
            since: new Date().toISOString(),
            limit: 500,
            truncated: false,
            matches: [],
          });
        if (path === "/lens/company/config") return Response.json({ revision: 1, config: { model: "", categories: [], signals: [] } });
        if (path === "/lens/admin/alerts/rules") return Response.json({ revision: 0, rules: [] });
        if (path === "/lens/admin/reports") return Response.json({ configured: true, reports: [] });
        if (path === "/v1/traces") return Response.json({ data: [{}] });
        if (path === "/lens")
          return Response.json({
            lenses: [],
            workers: [],
            tracing_enabled: true,
          });
        return Response.json({ traces: true, requests: false, data: [] });
      }),
    );
  });

  it("offers a founder call from expanded and collapsed navigation", async () => {
    const user = userEvent.setup();
    renderWithProviders(<LensWorkspace {...admin} />, {
      searchParams: "?tab=traces",
    });
    const booking = await screen.findByRole("link", { name: "Book a call" });
    expect(booking).toHaveAttribute("href", "https://calendly.com/d/dtr8-nnr-3yy/litellm-product-team-feedback");
    expect(booking).toHaveAttribute("target", "_blank");
    expect(booking).toHaveAttribute("rel", "noopener noreferrer");
    await user.hover(booking);
    expect(await screen.findByText("Book a call with LiteLLM founders")).toBeVisible();
    await user.unhover(booking);
    await user.click(screen.getByRole("button", { name: "Collapse navigation" }));
    expect(screen.getByRole("link", { name: "Book a call" })).toBeVisible();
    await user.hover(screen.getByRole("link", { name: "Book a call" }));
    expect(await screen.findByText("Book a call with LiteLLM founders")).toBeVisible();
  });

  it.each(["?lens=saved-lens", "?tab=findings", "?tab=investigations", "?tab=profiles", "?tab=reports&report=report-id"])(
    "lands on Traces when %s links to a page the developer view no longer has",
    async (searchParams) => {
      renderWithProviders(<LensWorkspace {...admin} />, { searchParams });
      expect(await screen.findByRole("tab", { name: "Traces", selected: true })).toBeVisible();
      expect(await screen.findByText("Trace polling active")).toBeVisible();
      expect(within(screen.getByRole("tablist", { name: "Lens" })).getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
        "Traces",
        "Agents",
        "Signals",
        "Prompt Management",
        "Datasets",
        "Evals",
        "Model optimizations",
        "Connectors",
        "Settings",
      ]);
    },
  );

  it("publishes the developer pages and the developer docs link to the gateway frame", async () => {
    const parent = { postMessage: vi.fn() };
    const parentProperty = vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
    const originalUrl = window.location.href;
    window.history.replaceState(null, "", "/lens/ui/");
    try {
      renderWithProviders(
        <LensHostProvider host={{ surface: "embedded", gatewayFrameNavigation: true }}>
          <LensWorkspace {...admin} userRole="Admin Viewer" />
        </LensHostProvider>,
        { searchParams: "?tab=traces" },
      );
      await waitFor(() => expect(parent.postMessage).toHaveBeenCalled());
      const { navigation } = parent.postMessage.mock.lastCall![0];
      expect(navigation.tabs.map(({ value, label }: { value: string; label: string }) => [value, label])).toEqual([
        ["traces", "Traces"],
        ["agents", "Agents"],
        ["signals", "Signals"],
        ["prompts", "Prompt Management"],
        ["datasets", "Datasets"],
        ["evals", "Evals"],
        ["optimizations", "Model optimizations"],
        ["connectors", "Connectors"],
        ["settings", "Settings"],
      ]);
      expect(navigation.docsUrl).toBe("https://docs.litellm.ai/docs/proxy/lens/agent-development");
      fireEvent(
        window,
        new MessageEvent("message", {
          origin: window.location.origin,
          source: window.parent,
          data: { channel: GATEWAY_FRAME_CHANNEL, command: { type: "tab", value: "findings" } },
        }),
      );
      fireEvent(
        window,
        new MessageEvent("message", {
          origin: window.location.origin,
          source: window.parent,
          data: { channel: GATEWAY_FRAME_CHANNEL, command: { type: "tab", value: "agents" } },
        }),
      );
      await waitFor(() => expect(parent.postMessage.mock.lastCall![0].navigation.activeTab).toBe("agents"));
    } finally {
      parentProperty.mockRestore();
      window.history.replaceState(null, "", originalUrl);
    }
  });

  it("honors an explicit traces tab even when a saved investigation is in the URL", async () => {
    renderWithProviders(<LensWorkspace {...admin} />, {
      searchParams: "?tab=traces&lens=saved-lens",
    });
    expect(await screen.findByRole("tab", { name: "Traces" })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByText("Trace polling active")).toBeVisible();
  });

  it("filters matches, links to the selected trace and Signal, and keeps configuration and Slack together", async () => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    const at = "2026-11-20T04:00:00Z";
    const flag = { signal_id: "timeout", name: "Provider timeout", score: 0.9 };
    const other = { signal_id: "refusal", name: "Wrong refusal", score: 0.8 };
    const alerts = {
      since: at,
      limit: 500,
      truncated: true,
      evaluated: 2,
      failed: 1,
      partial: 1,
      matches: [
        {
          trace_id: "timed-out-trace",
          trace_ref: "project-a",
          classified_at: at,
          flags: [flag],
        },
        {
          trace_id: "refused-trace",
          trace_ref: "project-b",
          classified_at: at,
          flags: [other, flag],
        },
      ],
    };
    const original = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => {
      const path = requestPath(input);
      if (path === "/lens/admin/signals/overview") return Promise.resolve(Response.json(alerts));
      if (path === "/lens/admin/traces/signals")
        return Promise.resolve(
          Response.json([
            {
              ...alerts.matches[0],
              status: "classified",
              flags: [
                {
                  ...flag,
                  evidence: {
                    quote: "The request timed out without a retry",
                    span_id: "failed-attempt",
                  },
                },
              ],
            },
          ]),
        );
      if (path === "/lens/admin/signals")
        return Promise.resolve(
          Response.json({
            model: "judge",
            threshold: 0.7,
            signals: [
              {
                id: "timeout",
                name: flag.name,
                question: "Did an upstream attempt time out?",
              },
            ],
          }),
        );
      if (path === "/lens/admin/signals/alerts")
        return Promise.resolve(
          Response.json({
            connected: false,
            enabled: false,
            revision: 0,
            signal_ids: [],
          }),
        );
      return original(input, init);
    });
    renderWithProviders(<LensWorkspace {...admin} />, {
      searchParams: "?tab=traces",
      onUrlUpdate,
    });
    await user.click(await screen.findByRole("tab", { name: "Signals" }));
    expect(
      await screen.findByText("Model signal counts cover only the latest 500 results in this window."),
    ).toBeVisible();
    const topActions = within(screen.getByRole("group", { name: "Page actions" }));
    expect(topActions.getByRole("button", { name: "Configure signals" })).toBeVisible();
    expect(
      topActions.getByRole("button", {
        name: "Slack notifications",
        exact: true,
      }),
    ).toBeVisible();
    const summary = within(screen.getByRole("region", { name: "Last 24 hours" }));
    expect(summary.getByText("3")).toBeVisible();
    expect(summary.getByText("Provider timeout")).toBeVisible();
    expect(summary.getByText("2 of 3 matches")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Filter Provider timeout, 2 matches" }));
    expect(
      screen.queryByRole("button", {
        name: "Open Wrong refusal in trace refused-trace",
      }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    const chart = within(screen.getByRole("region", { name: "Matches over time" }));
    await user.click(chart.getAllByRole("button", { name: /: 0 matches$/ })[0]);
    expect(await screen.findByText("No matches for these filters")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    await user.click(screen.getByRole("button", { name: "Configure signals" }));
    const modelSettings = within(screen.getByRole("tabpanel", { name: "Model signals" }));
    await user.click(await modelSettings.findByRole("button", { name: "Model settings" }));
    expect(await modelSettings.findByRole("spinbutton", { name: "Match threshold" })).toHaveValue(70);
    expect(await screen.findByRole("tab", { name: "Model signals" })).toHaveAttribute("aria-selected", "true");
    fireEvent.change(modelSettings.getByRole("spinbutton", { name: "Match threshold" }), {
      target: { value: "80" },
    });
    await user.click(screen.getByRole("tab", { name: "Rules", exact: true }));
    expect(await screen.findByRole("tab", { name: "Rules", exact: true })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("tabpanel", { name: "Model signals" })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Add rule" }));
    await user.click(await screen.findByRole("menuitem", { name: "Run duration" }));
    fireEvent.change(screen.getByRole("spinbutton", { name: "Run duration in minutes" }), {
      target: { value: "12" },
    });
    await waitFor(() => expect(onUrlUpdate.mock.lastCall?.[0].searchParams.get("alert_settings")).toBe("rules"));
    await user.click(screen.getByRole("tab", { name: "Model signals" }));
    expect(modelSettings.getByRole("spinbutton", { name: "Match threshold" })).toHaveValue(80);
    await user.click(screen.getByRole("tab", { name: "Rules", exact: true }));
    expect(screen.getByRole("spinbutton", { name: "Run duration in minutes" })).toHaveValue(12);
    await user.click(screen.getByRole("button", { name: "Close", exact: true }));
    await user.click(screen.getByRole("button", { name: "Slack notifications", exact: true }));
    expect(await screen.findByLabelText("Slack webhook URL")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Close", exact: true }));
    expect(
      screen.getByRole("button", {
        name: "Open Wrong refusal in trace refused-trace",
      }),
    ).toBeVisible();
    await user.click(screen.getByRole("combobox", { name: "Filter by signal" }));
    await user.click(
      await screen.findByRole("option", {
        name: "Provider timeout",
        exact: true,
      }),
    );
    expect(
      screen.queryByRole("button", {
        name: "Open Wrong refusal in trace refused-trace",
      }),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Search matches" }), {
      target: { value: "missing" },
    });
    expect(await screen.findByText("No matches for these filters")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    await user.click(
      screen.getByRole("button", {
        name: "Open Provider timeout in trace timed-out-trace",
      }),
    );
    const evidence = within(await screen.findByRole("dialog", { name: "Signal evidence" }));
    expect(evidence.getByText("timed-out-trace")).toBeVisible();
    expect(await evidence.findByText("The request timed out without a retry")).toBeVisible();
    await user.click(evidence.getByRole("button", { name: "Open trace", exact: true }));
    await waitFor(() =>
      expect(Object.fromEntries(onUrlUpdate.mock.lastCall?.[0].searchParams)).toMatchObject({
        tab: "traces",
        view: "steps",
        trace: "timed-out-trace",
        trace_ref: "project-a",
        signal: "timeout",
      }),
    );
  });

  it("opens rule configuration directly from a link", async () => {
    renderWithProviders(<LensWorkspace {...admin} />, {
      searchParams: "?tab=alerts&alert_settings=rules",
    });
    expect(await screen.findByRole("tab", { name: "Rules", exact: true })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("button", { name: "Add rule" })).toBeVisible();
  });

  it.each([
    { kind: "run_duration", name: "Run exceeds 1 min", span: "latest-step" },
    { kind: "model_error", name: "Model error", span: "failed-call" },
  ])("opens the matching step for $name without model signal evidence", async ({ kind, name, span }) => {
    const user = userEvent.setup();
    const onUrlUpdate = vi.fn();
    const original = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => {
      const path = requestPath(input);
      if (path === "/lens/admin/signals/overview")
        return Promise.resolve(
          Response.json({
            since: "2026-11-20T00:00:00Z",
            limit: 500,
            truncated: false,
            evaluated: 0,
            failed: 0,
            partial: 0,
            matches: [],
          }),
        );
      if (path === "/lens/admin/alerts/rules/overview")
        return Promise.resolve(
          Response.json({
            since: "2026-11-20T00:00:00Z",
            limit: 500,
            truncated: false,
            matches: [
              {
                kind,
                rule_id: "configured-rule",
                trace_id: "rule-trace",
                trace_ref: "scoped-run",
                span_id: span,
                detected_at: "2026-11-20T01:00:00Z",
                duration_ms: 62004,
                threshold_minutes: 1,
              },
            ],
          }),
        );
      return original(input, init);
    });
    renderWithProviders(<LensWorkspace {...admin} />, {
      searchParams: "?tab=alerts&signal=old-signal&view=thread&steps_q=old-filter&errors=true",
      onUrlUpdate,
    });
    expect(await screen.findByText("Previously recorded")).toBeVisible();
    await user.click(
      await screen.findByRole("button", {
        name: `Open ${name} in trace rule-trace`,
      }),
    );
    const evidence = within(await screen.findByRole("dialog", { name: "Signal evidence" }));
    expect(evidence.getByText("Rule matched")).toBeVisible();
    await user.click(evidence.getByRole("button", { name: "Open trace", exact: true }));
    await waitFor(() =>
      expect(Object.fromEntries(onUrlUpdate.mock.lastCall?.[0].searchParams)).toEqual({
        tab: "traces",
        view: "steps",
        trace: "rule-trace",
        trace_ref: "scoped-run",
        span,
      }),
    );
  });

  it("keeps demo Signal and Slack settings available without requesting live activity", async () => {
    const user = userEvent.setup();
    renderWithProviders(<LensWorkspace {...admin} />, {
      searchParams: "?demo=true&tab=alerts",
    });
    expect(
      await screen.findByRole("button", {
        name: "Open Unresolved lookup in trace 00000000000000000000000000000001",
      }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Configure signals" }));
    await user.click(await screen.findByRole("button", { name: "Model settings" }));
    expect(await screen.findByRole("spinbutton", { name: "Match threshold" })).toHaveValue(
      DEFAULT_SIGNAL_THRESHOLD * 100,
    );
    await user.click(screen.getByRole("button", { name: "Close", exact: true }));
    await user.click(screen.getByRole("button", { name: "Slack notifications", exact: true }));
    expect(await screen.findByLabelText("Slack webhook URL")).toBeVisible();
    expect(vi.mocked(fetch).mock.calls.some(([input]) => requestPath(input).startsWith("/lens/admin/signals"))).toBe(
      false,
    );
  });

  it("shows a read-only empty dashboard for a Gateway admin viewer", async () => {
    const original = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) =>
      requestPath(input) === "/lens/admin/signals/overview"
        ? Promise.resolve(
            Response.json({
              since: "2026-11-20T04:00:00Z",
              limit: 500,
              truncated: false,
              evaluated: 1,
              failed: 0,
              partial: 0,
              matches: [],
            }),
          )
        : original(input, init),
    );
    renderWithProviders(
      <LensHostProvider host={{ surface: "embedded" }}>
        <LensWorkspace {...admin} userRole="Admin Viewer" readOnly />
      </LensHostProvider>,
      { searchParams: "?tab=alerts" },
    );
    expect(await screen.findByText("No signals configured.")).toBeVisible();
    expect(screen.queryByText("Model-evaluated traces")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Configure signals" })).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Configure signals" })).not.toBeInTheDocument();
  });

  it("keeps deployment-wide signals private on older servers without workspace scoping", async () => {
    const original = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => requestPath(input) === "/lens/workspace/experience"
      ? Promise.resolve(new Response(null, { status: 404 })) : original(input, init));
    renderWithProviders(<LensWorkspace {...admin} userRole="Internal User" />, {
      searchParams: "?tab=alerts",
    });
    expect(await screen.findByRole("tab", { name: "Traces", selected: true })).toBeVisible();
    expect(screen.queryByRole("tab", { name: "Signals" })).not.toBeInTheDocument();
    expect(vi.mocked(fetch).mock.calls.some(([input]) => requestPath(input) === "/lens/admin/signals/overview")).toBe(
      false,
    );
  });

  it.each(["Internal User", "Internal Viewer", "Org Admin"])(
    "offers scoped Signals and keeps admin configuration private for %s",
    async (userRole) => {
      renderWithProviders(<LensWorkspace {...admin} userRole={userRole} />, {
        searchParams: "?tab=traces",
      });
      expect(await screen.findByText("Trace polling active")).toBeVisible();
      expect(screen.getByRole("tab", { name: "Agents" })).toBeVisible();
      expect(screen.getByRole("tab", { name: "Signals" })).toBeVisible();
      expect(screen.queryByRole("tab", { name: "Prompt Management" })).not.toBeInTheDocument();
    },
  );
});
