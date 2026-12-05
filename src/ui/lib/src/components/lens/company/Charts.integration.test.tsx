import { render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { UsageCharts } from "./Charts";
import { demoDashboard, type DemoEntry } from "./demo";
import { defaultConfig, emptyMetrics } from "./types";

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
      modeled
      days={1}
      startMs={start}
      canScope={false}
      scope="all"
      openSetup={vi.fn()}
      onTeam={vi.fn()}
      onWork={vi.fn()}
      onModel={vi.fn()}
      onTrace={vi.fn()}
      navigate={vi.fn()}
      openTraces={vi.fn()}
    />
  );

  const { rerender } = render(chart(day, nextDay));
  expect(screen.getByRole("columnheader", { name: "Most used model" })).toBeInTheDocument();
  expect(within(screen.getByRole("row", { name: /Debugging/ })).getByRole("cell", { name: fast + " · high · priority" }))
    .toBeInTheDocument();

  rerender(chart(nextDay, nextDay + 86_400_000));
  expect(within(screen.getByRole("row", { name: /Debugging/ })).getByRole("cell", { name: standard }))
    .toBeInTheDocument();
});
