import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it } from "vitest";
import { renderWithLens, stubGateway } from "../../../../tests/lens-test-utils";
import { testQueryClient } from "../../../../tests/test-utils";
import { createLensDemoData } from "../data/demo/fixtures";
import type { Lens } from "../model/types";
import { AutomaticAnalysis } from "./AutomaticAnalysis";

const fixture = createLensDemoData().lenses[0];
const initial: Lens = {
  ...fixture,
  id: "auto-agent-fixture",
  last_scan_at: null,
  jobs: [],
  findings: [],
  settings: {
    ...fixture.settings,
    enabled: true,
    model: "chat-alias",
    context: "Find errors",
    interval_minutes: 60,
  },
};
let proxy = stubGateway();
beforeEach(() => {
  testQueryClient.clear();
  proxy = stubGateway();
  proxy.get.mockImplementation(async (path) => {
    if (path.endsWith("/runs")) return [];
    if (path === "/lens/admin/models")
      return {
        data: [{ id: "chat-alias" }, { id: "other-chat" }, { id: "evaluation-only" }],
      };
    if (path === "/lens/admin/model_group/info")
      return {
        data: [
          { model_group: "chat-alias", mode: "chat", providers: [] },
          { model_group: "other-chat", mode: "chat", providers: [] },
          { model_group: "evaluation-only", mode: "evaluation", providers: [] },
        ],
      };
    return { lenses: [], data: [] };
  });
  proxy.post.mockResolvedValue({ eligible: 7, selected: 7, executions: [] });
});

it("should show the first-run trace threshold with the actual received count", async () => {
  renderWithLens(<AutomaticAnalysis agent={initial.settings.agent_name} lenses={[initial]} ready readOnly={false} />);
  expect(await screen.findByText("Waiting for traces · 7/10")).toBeVisible();
  expect(screen.getByText("3 more traces before the first run")).toBeVisible();
  expect(proxy.post).toHaveBeenCalledWith(
    "/lens/admin/preview/sample",
    expect.objectContaining({
      body: expect.objectContaining({
        exclude_internal: true,
        selection: expect.objectContaining({
          agent_name: initial.settings.agent_name,
        }),
      }),
    }),
  );
});

it("should report a trace count failure without inventing a missing trace count", async () => {
  proxy.post.mockRejectedValue(new Error("Trace storage unavailable"));
  renderWithLens(<AutomaticAnalysis agent={initial.settings.agent_name} lenses={[initial]} ready readOnly={false} />);
  expect(await screen.findByText("Trace count unavailable")).toBeVisible();
  expect(screen.getByText("Retrying the trace count automatically")).toBeVisible();
  expect(screen.queryByText(/more traces before/)).not.toBeInTheDocument();
});

it("should show running progress instead of a countdown", () => {
  const running: Lens = {
    ...initial,
    jobs: [
      {
        ...fixture.jobs[0],
        status: "running",
        stage: "Reading traces",
        finished_at: null,
      },
    ],
  };
  renderWithLens(<AutomaticAnalysis agent={initial.settings.agent_name} lenses={[running]} ready readOnly={false} />);
  expect(screen.getByText("Running")).toBeVisible();
  expect(screen.getByText("Reading traces")).toBeVisible();
  expect(screen.queryByText(/more traces before/)).not.toBeInTheDocument();
  expect(proxy.post).not.toHaveBeenCalled();
});

it("should show the next scheduled time after the first analysis", () => {
  const next = new Date(Date.now() + 3600000).toISOString();
  const completed: Lens = {
    ...initial,
    next_run_at: next,
    jobs: [
      {
        ...fixture.jobs[0],
        status: "completed",
        findings: [],
        finished_at: new Date().toISOString(),
      },
    ],
  };
  renderWithLens(<AutomaticAnalysis agent={initial.settings.agent_name} lenses={[completed]} ready readOnly={false} />);
  expect(screen.getByText(`Next run: ${new Date(next).toLocaleString()}`)).toBeVisible();
  expect(screen.getByText("Scheduled")).toBeVisible();
  expect(proxy.post).not.toHaveBeenCalled();
});

it("should preserve paused settings while saving a model, prompt, frequency, and budget", async () => {
  const user = userEvent.setup();
  const paused: Lens = {
    ...initial,
    settings: { ...initial.settings, enabled: false },
  };
  proxy.put.mockImplementation(async (_path, request) => ({
    ...paused,
    settings: request.body,
  }));
  renderWithLens(<AutomaticAnalysis agent={initial.settings.agent_name} lenses={[paused]} ready readOnly={false} />);
  expect(screen.getByText("Paused")).toBeVisible();
  await user.click(
    screen.getByRole("button", {
      name: "Findings settings",
    }),
  );
  const dialog = screen.getByRole("dialog", { name: "Findings settings" });
  const model = within(dialog).getByRole("combobox", {
    name: "Analysis model",
  });
  await user.click(model);
  await user.clear(model);
  await user.type(model, "other");
  await user.click(await screen.findByRole("option", { name: /other-chat/ }));
  expect(screen.queryByRole("option", { name: /evaluation-only/ })).not.toBeInTheDocument();
  await user.clear(within(dialog).getByLabelText("Prompt"));
  await user.type(within(dialog).getByLabelText("Prompt"), "Find repeated tool errors");
  await user.clear(within(dialog).getByLabelText("Frequency (minutes)"));
  await user.type(within(dialog).getByLabelText("Frequency (minutes)"), "30");
  const budget = within(dialog).getByRole("spinbutton", {
    name: "Monthly findings budget (USD)",
  });
  expect(budget).toBeVisible();
  await user.clear(budget);
  await user.type(budget, "0");
  expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeDisabled();
  await user.clear(budget);
  await user.type(budget, "17.5");
  await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(proxy.put).toHaveBeenCalledWith(
      `/lens/admin/${paused.id}`,
      expect.objectContaining({
        body: expect.objectContaining({
          enabled: false,
          model: "other-chat",
          context: "Find repeated tool errors",
          interval_minutes: 30,
          monthly_budget: 17.5,
        }),
      }),
    ),
  );
});

it("should expose a connection problem and hide editing for read-only viewers", () => {
  renderWithLens(<AutomaticAnalysis agent={initial.settings.agent_name} lenses={[initial]} ready={false} readOnly />);
  expect(screen.getByText("Waiting for connection")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Findings settings" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Run now" })).not.toBeInTheDocument();
  expect(proxy.post).not.toHaveBeenCalled();
});

it("should run the selected agent with saved settings once and prevent duplicate clicks while starting", async () => {
  const user = userEvent.setup();
  const pending = Promise.withResolvers<unknown>();
  const paused = {
    ...initial,
    settings: { ...initial.settings, enabled: false },
  };
  proxy.post.mockReturnValue(pending.promise);
  renderWithLens(<AutomaticAnalysis agent={paused.settings.agent_name} lenses={[paused]} ready readOnly={false} />);
  await user.click(screen.getByRole("button", { name: "Run now" }));
  const starting = screen.getByRole("button", { name: "Starting…" });
  expect(starting).toBeDisabled();
  await user.click(starting);
  expect(proxy.post).toHaveBeenCalledExactlyOnceWith(
    `/lens/admin/${paused.id}/runs`,
    expect.objectContaining({ body: {} }),
  );
  expect(proxy.put).not.toHaveBeenCalled();
  pending.resolve({});
  await waitFor(() => expect(screen.getByRole("button", { name: "Run now" })).toBeEnabled());
  expect(screen.getByText("Paused")).toBeVisible();
});

it("should show a rejected start and let the user retry", async () => {
  const user = userEvent.setup();
  const paused = {
    ...initial,
    settings: { ...initial.settings, enabled: false },
  };
  proxy.post.mockRejectedValueOnce(new Error("Monthly analysis budget reached"));
  renderWithLens(<AutomaticAnalysis agent={paused.settings.agent_name} lenses={[paused]} ready readOnly={false} />);
  await user.click(screen.getByRole("button", { name: "Run now" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Monthly analysis budget reached");
  expect(screen.getByRole("button", { name: "Run now" })).toBeEnabled();
  await user.click(screen.getByRole("button", { name: "Run now" }));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  expect(proxy.post).toHaveBeenCalledTimes(2);
});

it.each(["queued", "running"] as const)("should disable Run now while an analysis is %s", (status) => {
  const active: Lens = {
    ...initial,
    jobs: [{ ...fixture.jobs[0], status, finished_at: null }],
  };
  renderWithLens(<AutomaticAnalysis agent={active.settings.agent_name} lenses={[active]} ready readOnly={false} />);
  expect(screen.getByRole("button", { name: "Run now" })).toBeDisabled();
});

it("should disable Run now until the analysis connection is ready", () => {
  renderWithLens(
    <AutomaticAnalysis agent={initial.settings.agent_name} lenses={[initial]} ready={false} readOnly={false} />,
  );
  expect(screen.getByRole("button", { name: "Run now" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Findings settings" })).toBeEnabled();
});

it("should disable Run now when the saved model is unavailable", async () => {
  proxy.get.mockResolvedValue({ data: [] });
  renderWithLens(<AutomaticAnalysis agent={initial.settings.agent_name} lenses={[initial]} ready readOnly={false} />);
  expect(await screen.findByText("Selected model unavailable")).toBeVisible();
  expect(screen.getByRole("button", { name: "Run now" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Findings settings" })).toBeEnabled();
});

it("should keep a failed analysis error visible with its next retry time", () => {
  const next = new Date(Date.now() + 3600000).toISOString();
  const failed: Lens = {
    ...initial,
    next_run_at: next,
    jobs: [
      {
        ...fixture.jobs[0],
        status: "failed",
        error: "Provider rejected the request",
        finished_at: new Date().toISOString(),
      },
    ],
  };
  renderWithLens(<AutomaticAnalysis agent={initial.settings.agent_name} lenses={[failed]} ready readOnly={false} />);
  expect(screen.getByText("Last analysis failed")).toBeVisible();
  expect(screen.getByRole("alert")).toHaveTextContent("Provider rejected the request");
  expect(screen.getByText(`Next run: ${new Date(next).toLocaleString()}`)).toBeVisible();
});

it("should report a completed job that kept an error as partial instead of failed or scheduled", () => {
  const next = new Date(Date.now() + 3600000).toISOString();
  const completedWithError: Lens = {
    ...initial,
    next_run_at: next,
    jobs: [
      {
        ...fixture.jobs[0],
        status: "completed",
        coverage: {
          ...fixture.jobs[0].coverage,
          screened: 10,
          investigated: 8,
          failed_tasks: 1,
        },
        error: "The investigation repeated the same tool request without making progress",
        finished_at: new Date().toISOString(),
      },
    ],
  };
  renderWithLens(
    <AutomaticAnalysis agent={initial.settings.agent_name} lenses={[completedWithError]} ready readOnly={false} />,
  );
  expect(screen.getByText("Last analysis was partial")).toBeVisible();
  expect(
    screen.getByText(
      "1 of 18 analysis tasks failed. The investigation repeated the same tool request without making progress",
    ),
  ).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByText(`Next run: ${new Date(next).toLocaleString()}`)).toBeVisible();
  expect(screen.queryByText("Last analysis failed")).not.toBeInTheDocument();
  expect(screen.queryByText("Scheduled")).not.toBeInTheDocument();
});

it("should identify a cancelled analysis without claiming it found no problems", () => {
  const cancelled: Lens = {
    ...initial,
    jobs: [
      {
        ...fixture.jobs[0],
        status: "cancelled",
        finished_at: new Date().toISOString(),
      },
    ],
  };
  renderWithLens(<AutomaticAnalysis agent={initial.settings.agent_name} lenses={[cancelled]} ready readOnly={false} />);
  expect(screen.getByText("Last analysis cancelled")).toBeVisible();
  expect(screen.queryByText(/Last result: 0 findings/)).not.toBeInTheDocument();
});

it("should allow pausing when the saved model is no longer in the gateway catalogue", async () => {
  const user = userEvent.setup();
  proxy.get.mockResolvedValue({ data: [] });
  proxy.put.mockImplementation(async (_path, request) => ({
    ...initial,
    settings: request.body,
  }));
  renderWithLens(<AutomaticAnalysis agent={initial.settings.agent_name} lenses={[initial]} ready readOnly={false} />);
  await user.click(screen.getByRole("button", { name: "Findings settings" }));
  const dialog = screen.getByRole("dialog", { name: "Findings settings" });
  expect(await within(dialog).findByText(/This model is unavailable for analysis/)).toBeVisible();
  expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeDisabled();
  await user.click(within(dialog).getByText("Advanced", { selector: "summary" }));
  await user.click(within(dialog).getByRole("switch", { name: "Automatic analysis" }));
  await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(proxy.put).toHaveBeenCalledWith(
      `/lens/admin/${initial.id}`,
      expect.objectContaining({
        body: expect.objectContaining({
          enabled: false,
          model: initial.settings.model,
        }),
      }),
    ),
  );
});

it("should flag an agent's removed model after a successful refresh even when another model remains", async () => {
  const next = new Date(Date.now() + 3600000).toISOString();
  const completed: Lens = {
    ...initial,
    next_run_at: next,
    jobs: [
      {
        ...fixture.jobs[0],
        status: "completed",
        findings: [],
        finished_at: new Date().toISOString(),
      },
    ],
  };
  renderWithLens(<AutomaticAnalysis agent={initial.settings.agent_name} lenses={[completed]} ready readOnly={false} />);
  expect(await screen.findByText(`Next run: ${new Date(next).toLocaleString()}`)).toBeVisible();
  await waitFor(() => expect(proxy.get).toHaveBeenCalledWith("/lens/admin/models", expect.anything()));
  proxy.get.mockImplementation(async (path) =>
    path === "/lens/admin/models"
      ? { data: [{ id: "other-chat" }] }
      : { data: [{ model_group: "other-chat", mode: "chat", providers: [] }] },
  );
  await testQueryClient.refetchQueries();
  expect(await screen.findByText("Selected model unavailable")).toBeVisible();
  expect(screen.getByText(/Configure another model or pause analysis/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Findings settings" })).toBeEnabled();
  expect(screen.queryByText(`Next run: ${new Date(next).toLocaleString()}`)).not.toBeInTheDocument();
  expect(proxy.put).not.toHaveBeenCalled();
});

it("should not treat a transient catalogue request failure as a removed model", async () => {
  const next = new Date(Date.now() + 3600000).toISOString();
  const completed: Lens = {
    ...initial,
    next_run_at: next,
    jobs: [
      {
        ...fixture.jobs[0],
        status: "completed",
        findings: [],
        finished_at: new Date().toISOString(),
      },
    ],
  };
  renderWithLens(<AutomaticAnalysis agent={initial.settings.agent_name} lenses={[completed]} ready readOnly={false} />);
  await waitFor(() => expect(proxy.get).toHaveBeenCalledWith("/lens/admin/model_group/info", expect.anything()));
  proxy.get.mockRejectedValue(new Error("Gateway unavailable"));
  await testQueryClient.refetchQueries();
  expect(screen.getByText(`Next run: ${new Date(next).toLocaleString()}`)).toBeVisible();
  expect(screen.queryByText("Selected model unavailable")).not.toBeInTheDocument();
  expect(proxy.put).not.toHaveBeenCalled();
});

it("should exclude other agents from the selected agent's analysis status", async () => {
  const unrelated: Lens = {
    ...initial,
    id: "auto-agent-unrelated",
    settings: { ...initial.settings, agent_name: "unrelated-agent" },
    jobs: [
      {
        ...fixture.jobs[0],
        status: "running",
        stage: "Analyzing unrelated agent",
        finished_at: null,
      },
    ],
  };
  renderWithLens(
    <AutomaticAnalysis agent={initial.settings.agent_name} lenses={[unrelated, initial]} ready readOnly={false} />,
  );
  expect(await screen.findByText("Waiting for traces · 7/10")).toBeVisible();
  expect(screen.queryByText("Analyzing unrelated agent")).not.toBeInTheDocument();
  expect(screen.queryByText("unrelated-agent")).not.toBeInTheDocument();
  expect(proxy.post).not.toHaveBeenCalledWith(
    "/lens/admin/preview/sample",
    expect.objectContaining({
      body: expect.objectContaining({
        selection: expect.objectContaining({ agent_name: "unrelated-agent" }),
      }),
    }),
  );
});

it("should expose one settings action for the agent's automatic configuration", async () => {
  const user = userEvent.setup();
  const legacy: Lens = {
    ...initial,
    id: "legacy-analysis",
    settings: { ...initial.settings, context: "Legacy analysis instructions" },
  };
  proxy.put.mockImplementation(async (_path, request) => ({
    ...initial,
    settings: request.body,
  }));
  renderWithLens(
    <AutomaticAnalysis agent={initial.settings.agent_name} lenses={[legacy, initial]} ready readOnly={false} />,
  );
  expect(screen.getAllByRole("button", { name: "Findings settings" })).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Findings settings" }));
  const dialog = screen.getByRole("dialog", { name: "Findings settings" });
  expect(within(dialog).getByLabelText("Prompt")).toHaveValue(initial.settings.context);
  await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(proxy.put).toHaveBeenCalledWith(
      `/lens/admin/${initial.id}`,
      expect.objectContaining({
        body: expect.objectContaining({ context: initial.settings.context }),
      }),
    ),
  );
});

it("should not show an analysis roster when no agent is selected", () => {
  renderWithLens(<AutomaticAnalysis lenses={[initial]} ready readOnly={false} />);
  expect(screen.queryByRole("button", { name: "Findings settings" })).not.toBeInTheDocument();
  expect(screen.queryByText(initial.settings.agent_name)).not.toBeInTheDocument();
  expect(proxy.post).not.toHaveBeenCalled();
});

it("should not offer another agent's settings while a new agent is waiting for analysis", () => {
  renderWithLens(<AutomaticAnalysis agent="new-agent" lenses={[initial]} ready readOnly={false} />);
  expect(screen.queryByRole("button", { name: "Findings settings" })).not.toBeInTheDocument();
  expect(screen.queryByText(initial.settings.agent_name)).not.toBeInTheDocument();
  expect(proxy.post).not.toHaveBeenCalled();
});

it("uses the actual shared investigator status instead of the overdue legacy worker schedule", async () => {
  const checked = new Date().toISOString();
  renderWithLens(
    <AutomaticAnalysis
      agent={initial.settings.agent_name}
      lenses={[
        {
          ...initial,
          last_scan_at: checked,
          next_run_at: "2020-01-01T00:00:00Z",
        },
      ]}
      ready
      readOnly={false}
      investigator={{
        lens_id: initial.id,
        agent_name: initial.settings.agent_name,
        model: "investigator-model",
        state: "scheduled",
        detail: "Analysis completed. No new finding met the evidence threshold.",
        next_run_at: new Date(Date.now() + 600_000).toISOString(),
        last_checked_at: checked,
        last_analysis_at: checked,
        runs_today: 56,
        run_limit: 144,
        posts_today: 3,
      }}
    />,
  );
  expect(await screen.findByText("Automatic findings active")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Run now" })).not.toBeInTheDocument();
  await userEvent.setup().click(
    screen.getByRole("button", {
      name: `Investigation history for ${initial.settings.agent_name}`,
    }),
  );
  expect(screen.getByText("Analysis completed. No new finding met the evidence threshold.")).toBeVisible();
  expect(screen.getByText(/3 Slack send attempts today/)).toBeVisible();
  expect(screen.queryByText("Next run: waiting for worker")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Findings settings" })).not.toBeInTheDocument();
});

it("makes a missing investigator check visible instead of leaving a stale scheduled label", async () => {
  renderWithLens(
    <AutomaticAnalysis
      agent={initial.settings.agent_name}
      lenses={[initial]}
      ready
      readOnly={false}
      investigator={{
        lens_id: initial.id,
        agent_name: initial.settings.agent_name,
        model: "investigator-model",
        state: "scheduled",
        detail: "Previous check completed",
        next_run_at: "2020-01-01T00:00:00Z",
        last_checked_at: "2020-01-01T00:00:00Z",
        last_analysis_at: null,
        runs_today: 1,
        run_limit: 144,
        posts_today: 0,
      }}
    />,
  );
  expect(await screen.findByText("Investigator overdue")).toBeVisible();
  expect(screen.getByRole("alert")).toHaveTextContent("worker has not confirmed progress");
});
