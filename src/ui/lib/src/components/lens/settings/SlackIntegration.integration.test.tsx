import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithLens, stubGateway } from "../../../../tests/lens-test-utils";
import { testQueryClient } from "../../../../tests/test-utils";
import { SlackIntegration } from "./SlackIntegration";
import type { SignalAlertView } from "../model/types";

const saved: SignalAlertView = {
  revision: 3,
  enabled: false,
  connected: false,
  signal_ids: [],
  findings_enabled: false,
  findings_managed_by_environment: false,
};
beforeEach(() => testQueryClient.clear());

it("connects Slack without enabling delivery and reveals both configuration paths", async () => {
  const user = userEvent.setup();
  const gateway = stubGateway();
  gateway.get.mockReturnValue(saved);
  gateway.put.mockReturnValue({ ...saved, revision: 4, connected: true });
  const onUrlUpdate = vi.fn();
  renderWithLens(<SlackIntegration />, { onUrlUpdate });
  await user.click(
    await screen.findByRole("button", { name: "Connect Slack" }),
  );
  const dialog = within(screen.getByRole("dialog", { name: "Connect Slack" }));
  fireEvent.change(dialog.getByLabelText("Slack webhook URL"), {
    target: { value: "https://hooks.slack.com/services/EXAMPLE/EXAMPLE/FAKE" },
  });
  await user.click(dialog.getByRole("button", { name: "Save connection" }));
  expect(await screen.findByText("Slack connected")).toBeVisible();
  expect(gateway.put).toHaveBeenCalledWith(
    "/lens/admin/signals/alerts",
    expect.objectContaining({
      body: {
        revision: 3,
        enabled: false,
        signal_ids: [],
        webhook_url: "https://hooks.slack.com/services/EXAMPLE/EXAMPLE/FAKE",
      },
    }),
  );
  expect(
    screen.getByRole("button", { name: "Configure findings" }),
  ).toBeVisible();
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  await user.click(screen.getByRole("button", { name: "Configure signal notifications" }));
  await waitFor(() => expect(Object.fromEntries(onUrlUpdate.mock.lastCall?.[0].searchParams)).toMatchObject({
    tab: "signals", alert_settings: "slack",
  }));
  expect(gateway.post).not.toHaveBeenCalled();
});

it("saves findings independently while keeping the existing alert selection", async () => {
  const user = userEvent.setup();
  const gateway = stubGateway();
  const connected = {
    ...saved,
    connected: true,
    enabled: true,
    signal_ids: ["prompt_injection"],
  };
  gateway.get.mockReturnValue(connected);
  gateway.put.mockReturnValue({
    ...connected,
    revision: 4,
    findings_enabled: true,
  });
  renderWithLens(<SlackIntegration />, {
    searchParams: "?slack_settings=findings",
  });
  const toggle = await screen.findByRole("switch", {
    name: "Send new findings to Slack",
  });
  expect(screen.getByText(/all agents and teams/)).toBeVisible();
  await user.click(toggle);
  await user.click(
    screen.getByRole("button", { name: "Save findings settings" }),
  );
  await waitFor(() =>
    expect(gateway.put).toHaveBeenCalledWith(
      "/lens/admin/signals/alerts",
      expect.objectContaining({
        body: {
          revision: 3,
          enabled: true,
          signal_ids: ["prompt_injection"],
          findings_enabled: true,
        },
      }),
    ),
  );
  expect(screen.queryByLabelText("Slack webhook URL")).not.toBeInTheDocument();
});

it("keeps a failed connection editable and retries with the entered URL", async () => {
  const user = userEvent.setup();
  const gateway = stubGateway();
  gateway.get.mockReturnValue(saved);
  gateway.put.mockRejectedValueOnce(new Error("Could not save Slack settings"));
  renderWithLens(<SlackIntegration />, {
    searchParams: "?slack_settings=connection",
  });
  const input = await screen.findByLabelText("Slack webhook URL");
  fireEvent.change(input, {
    target: { value: "https://hooks.slack.com/services/EXAMPLE/EXAMPLE/FAKE" },
  });
  await user.click(screen.getByRole("button", { name: "Save connection" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not save Slack settings",
  );
  expect(input).toHaveValue(
    "https://hooks.slack.com/services/EXAMPLE/EXAMPLE/FAKE",
  );
  gateway.put.mockReturnValue({ ...saved, revision: 4, connected: true });
  await user.click(screen.getByRole("button", { name: "Save connection" }));
  expect(await screen.findByText("Slack connected")).toBeVisible();
});

it("shows an administrator handoff without requesting settings for a reader", async () => {
  const gateway = stubGateway();
  renderWithLens(<SlackIntegration />, {
    onboarding: { canInvestigate: false },
  });
  expect(
    screen.getByText("Ask your Lens administrator to connect Slack"),
  ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Connect Slack" }),
  ).not.toBeInTheDocument();
  expect(gateway.get).not.toHaveBeenCalled();
});
