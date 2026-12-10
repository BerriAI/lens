import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "../../../../tests/test-utils";
import { expect, it, vi } from "vitest";
import { UsageCharts } from "./Charts";
import { demoDashboard, type DemoEntry } from "./demo";
import { defaultConfig, emptyMetrics } from "./types";

it("shows classified session counts when only gateway traffic has prices", async () => {
  const classified = { ...emptyMetrics(), calls: 4, sessions: 4 };
  const gateway = { ...emptyMetrics(), calls: 1, sessions: 1, priced: 1, spend: 3 };
  const data = {
    groups: { work: { Debugging: classified, "Gateway only": gateway } },
    totals: { ...gateway, calls: 5, sessions: 5 },
    top_sessions: [{ id: "first", ref: "first", title: "Fix build", work: "Debugging", model: "example", metrics: classified }],
    user_teams: {}, work_top_models: {}, opportunities: {}, signals: {}, updated: 0, savings: 0, metadata_savings: 0,
  };
  const onWork = vi.fn();
  renderWithProviders(
    <UsageCharts data={data} days={1} startMs={0} canScope={false} scope="all"
      workOnly={false} retryWorkModels={vi.fn()} onTeam={vi.fn()} onWork={onWork} onModel={vi.fn()}
      navigate={vi.fn()} onTrace={vi.fn()} />,
  );

  expect(screen.getByRole("tab", { name: "Sessions", selected: true })).toBeVisible();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Debugging, 4 sessions" }));
  expect(onWork).toHaveBeenCalledWith("Debugging");
  expect(screen.getByRole("heading", { name: "Recorded sessions" })).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Spend" }));
  expect(screen.getByRole("button", { name: "Debugging, Unpriced" })).toBeVisible();
});

it("uses only classified sessions for Work shares and includes every request on Model", async () => {
  const metrics = (sessions: number, spend: number) => ({ ...emptyMetrics(), sessions, calls: sessions, priced: sessions, spend, input: sessions });
  const data = {
    groups: {
      work: { Debugging: metrics(2, 4), Research: metrics(1, 12), "Awaiting analysis": metrics(9, 12),
        "Not classified": metrics(30, 30), "Gateway only": metrics(40, 42) },
      models: { "example-model": metrics(82, 100) },
    },
    totals: metrics(82, 100), top_sessions: [], user_teams: {}, work_top_models: {},
    opportunities: {}, signals: {}, updated: 0, savings: 0, metadata_savings: 0,
  };
  const chart = (pendingSessions: number) => <UsageCharts data={data} days={1} startMs={0} canScope={false} scope="all"
    workOnly pendingSessions={pendingSessions} retryWorkModels={vi.fn()} onTeam={vi.fn()} onWork={vi.fn()} onModel={vi.fn()}
    navigate={vi.fn()} onTrace={vi.fn()} />;
  const { rerender } = renderWithProviders(chart(2));
  const user = userEvent.setup();
  expect(screen.getAllByRole("row")).toHaveLength(3);
  const debugging = within(screen.getByRole("row", { name: /Debugging/ }));
  expect(debugging.getByText("25.0%")).toBeVisible();
  expect(screen.getByText("2 active sessions have not been classified.")).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Tokens" }));
  expect(debugging.getByText("66.7%")).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Sessions" }));
  expect(debugging.getByText("66.7%")).toBeVisible();
  rerender(chart(0));
  expect(screen.queryByText(/active sessions? ha(?:s|ve) not been classified/)).not.toBeInTheDocument();
  await user.click(screen.getByRole("tab", { name: "Model" }));
  const model = within(screen.getByRole("row", { name: /example-model/ }));
  expect(model.getByText("100.0%")).toBeVisible();
  expect(model.getByText("$100.00")).toBeVisible();
});

it("shows the exact model with the most calls for the work type in the selected dates", () => {
  const day = Date.parse("2026-05-30T00:00:00Z");
  const nextDay = day + 86_400_000;
  const fast = "GPT-6 Astra Ultra Fast";
  const standard = "GPT-6 Astra Standard";
  const entry = (id: string, time: number, model: string, calls: number, spend: number): DemoEntry => ({
    id,
    time,
    model,
    person: "Alex Morgan",
    team: "Engineering",
    work: "Debugging",
    title: id,
    metrics: { ...emptyMetrics(), calls, spend, sessions: 1 },
    index: 0,
    errors: 0,
    tools: 0,
    routine: false,
    estimates: {},
  });
  const entries = [
    entry("standard-1", day, standard, 1, 100),
    entry("standard-2", day + 1, standard, 1, 100),
    { ...entry("fast-1", day + 2, fast, 3, 1), effort: "high", serviceTier: "priority" },
    entry("standard-3", nextDay, standard, 1, 100),
  ];
  const chart = (start: number, end: number) => (
    <UsageCharts
      data={demoDashboard(entries, "all", start, end, defaultConfig, true, day).dashboard}
      workOnly
      retryWorkModels={vi.fn()}
      days={1}
      startMs={start}
      canScope={false}
      scope="all"
      onTeam={vi.fn()}
      onWork={vi.fn()}
      onModel={vi.fn()}
      onTrace={vi.fn()}
      navigate={vi.fn()}
    />
  );

  const { rerender } = renderWithProviders(chart(day, nextDay));
  expect(screen.getByRole("columnheader", { name: "Most used model" })).toBeInTheDocument();
  expect(within(screen.getByRole("row", { name: /Debugging/ })).getByRole("cell", { name: fast + " · high · priority" }))
    .toBeInTheDocument();

  rerender(chart(nextDay, nextDay + 86_400_000));
  expect(within(screen.getByRole("row", { name: /Debugging/ })).getByRole("cell", { name: standard }))
    .toBeInTheDocument();
});

it("opens gateway-only work on Model and lets an admin find a model outside the first page", async () => {
  const groups = Object.fromEntries(Array.from({ length: 120 }, (_, index) => [
    `example-${index + 1}`,
    { ...emptyMetrics(), calls: 1, sessions: 1, traces: 0 },
  ]));
  const totals = { ...emptyMetrics(), sessions: 120, calls: 120 };
  renderWithProviders(
    <UsageCharts
      data={{ groups: { models: groups, work: { "Gateway only": totals } }, totals, top_sessions: [],
        user_teams: {}, work_top_models: {}, opportunities: {}, signals: {}, updated: 0, savings: 0, metadata_savings: 0 }}
      workOnly days={7} startMs={0} canScope scope="all"
      retryWorkModels={vi.fn()} onTeam={vi.fn()} onWork={vi.fn()} onModel={vi.fn()}
      navigate={vi.fn()} onTrace={vi.fn()}
    />,
  );
  expect(screen.getByRole("tab", { name: "Model" })).toHaveAttribute("aria-selected", "true");
  expect(screen.queryByRole("cell", { name: "example-115" })).not.toBeInTheDocument();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByRole("cell", { name: "example-51" })).toBeVisible();
  fireEvent.change(screen.getByRole("textbox", { name: "Find a model" }), { target: { value: "example-115" } });
  expect(screen.getByRole("cell", { name: "example-115" })).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Work type" }));
  expect(await screen.findByText("No classified sessions in this period.")).toBeVisible();
  expect(screen.queryByRole("cell", { name: "Trace not available" })).not.toBeInTheDocument();
});

it("displays user email, team name, and org name in Usage by user and team while selecting canonical ids", async () => {
  const row = { ...emptyMetrics(), calls: 4, sessions: 4, priced: 4, spend: 12 };
  const onTeam = vi.fn();
  renderWithProviders(
    <UsageCharts
      data={{
        groups: {
          users: { "user-uuid-1": row },
          teams: { "team-uuid-1": row },
        },
        totals: row,
        top_sessions: [],
        user_teams: { "user-uuid-1": ["team-uuid-1"] },
        user_emails: { "user-uuid-1": "owner@example.com" },
        team_names: { "team-uuid-1": "Platform Engineering" },
        team_orgs: { "team-uuid-1": "Core Org" },
        user_orgs: { "user-uuid-1": ["Core Org"] },
        work_top_models: {},
        opportunities: {},
        signals: {},
        updated: 0,
        savings: 0,
        metadata_savings: 0,
      }}
      days={7} startMs={0} canScope scope="all" workOnly={false}
      retryWorkModels={vi.fn()} onTeam={onTeam} onWork={vi.fn()} onModel={vi.fn()}
      navigate={vi.fn()} onTrace={vi.fn()}
    />,
  );
  const user = userEvent.setup();
  const teamButton = screen.getByRole("button", { name: "Platform Engineering" });
  expect(teamButton).toBeVisible();
  expect(screen.getByText("Core Org · 1 user")).toBeVisible();
  await user.click(teamButton);
  expect(onTeam).toHaveBeenCalledWith("team:team-uuid-1");

  await user.click(screen.getByRole("tab", { name: "Users" }));
  const userButton = screen.getByRole("button", { name: "owner@example.com" });
  expect(userButton).toBeVisible();
  expect(screen.getByText("Platform Engineering · Core Org")).toBeVisible();
  await user.click(userButton);
  expect(onTeam).toHaveBeenCalledWith("user:user-uuid-1");
});
