import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readRequest, renderWithLens, requestPath } from "../../../../../tests/lens-test-utils";
import { LensHostProvider, type LensHost } from "../../../../host/LensHost";
import { gatewaySignalGuardrails } from "../../../../host/gatewayGuardrails";
import type { SignalConfig } from "../../model/types";
import { SignalForm } from "./SignalSettings";

const signal = {
  id: "payment_request",
  name: "Payment request",
  question: "Does the user ask for payment?",
  model: "decisions",
  threshold: 0.89,
};
const saved = { model: "default-model", threshold: 0.5, signals: [signal] };
const label = "Export Payment request as guardrail";
const embedded: LensHost = {
  surface: "embedded",
  signalGuardrails: gatewaySignalGuardrails(
    { origin: "http://localhost", pathname: "/lens/ui/" },
    { type: "auth", headerName: "Authorization", accessToken: "test-admin" },
    "proxy_admin",
  ),
};

const renderForm = (
  host: LensHost,
  guardrailResponse: Response | Promise<Response> = Response.json({}),
  config: SignalConfig = saved,
) => {
  const network = vi.fn<typeof fetch>(async (input, init) => {
    const { path, method, body } = await readRequest(input, init);
    if (path === "/lens/admin/signals" && method === "PUT") {
      return Response.json(body);
    }
    if (path === "/guardrails") return guardrailResponse;
    if (path === "/guardrails/ui/add_guardrail_settings") {
      return Response.json({ decision_model_providers: ["typesafe"] });
    }
    if (path === "/model_group/info") {
      return Response.json({
        data: [
          { model_group: "decisions", mode: "evaluation", providers: ["typesafe"] },
          { model_group: "default-model", mode: "decisions", providers: ["typesafe"] },
          { model_group: "chat-judge", mode: "chat", providers: ["typesafe"] },
          { model_group: "unsupported-judge", mode: "evaluation", providers: ["unsupported-provider"] },
        ],
      });
    }
    if (path === "/lens/admin/model_group/info") {
      return Response.json({
        data: [
          { model_group: "decisions", mode: "decisions", providers: [] },
          { model_group: "default-model", mode: "decisions", providers: [] },
          { model_group: "chat-judge", mode: "chat", providers: [] },
          { model_group: "lens-only-judge", mode: "evaluation", providers: ["typesafe"] },
          { model_group: "unsupported-judge", mode: "evaluation", providers: ["unsupported-provider"] },
        ],
      });
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", network);
  renderWithLens(
    <LensHostProvider host={host}>
      <SignalForm saved={config} />
    </LensHostProvider>,
  );
  return network;
};

afterEach(() => vi.unstubAllGlobals());

describe("Export as guardrail", () => {
  it("explains the standalone restriction on hover and keyboard focus without creating anything", async () => {
    const user = userEvent.setup();
    const network = renderForm({ surface: "standalone" });
    await user.click(screen.getByRole("button", { name: "Edit Payment request" }));
    const action = screen.getByRole("button", { name: label });
    const trigger = screen.getByRole("group", { name: label });
    const tooltip = "Open Lens from the LiteLLM dashboard to create a guardrail.";

    expect(action).toBeDisabled();
    fireEvent.mouseEnter(trigger);
    expect(await screen.findByText(tooltip)).toBeVisible();
    fireEvent.mouseLeave(trigger);
    await waitFor(() => expect(screen.queryByText(tooltip)).not.toBeInTheDocument());
    for (let step = 0; step < 15 && document.activeElement !== trigger; step++) {
      await user.tab();
    }
    expect(trigger).toHaveFocus();
    expect(await screen.findByText(tooltip)).toBeVisible();
    await user.click(trigger);
    expect(network.mock.calls.map(([input]) => requestPath(input))).not.toContain("/guardrails");
    expect(network.mock.calls.map(([input]) => requestPath(input))).not.toContain("/model_group/info");
  });

  it("exports saved per-signal settings from the editor and requires saving pending edits", async () => {
    const user = userEvent.setup();
    const network = renderForm(embedded, Response.json({ guardrail_id: "created-id" }));
    expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Edit Payment request" }));
    await waitFor(() => expect(screen.getByRole("button", { name: label })).toBeEnabled());
    const question = screen.getByRole("textbox", { name: "Question for Payment request" });
    fireEvent.change(question, { target: { value: "Unsaved question" } });
    expect(screen.getByRole("button", { name: label })).toBeDisabled();
    fireEvent.mouseEnter(screen.getByRole("group", { name: label }));
    expect(await screen.findByText("Save your changes before exporting.")).toBeVisible();
    expect(network.mock.calls.some(([input]) => requestPath(input) === "/guardrails")).toBe(false);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Edit Payment request" }));
    await waitFor(() => expect(screen.getByRole("button", { name: label })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: label }));

    const dialog = await screen.findByRole("dialog", { name: "Create guardrail" });
    expect(within(dialog).getByRole("checkbox", { name: "Skip system messages" })).toBeChecked();
    expect(
      within(dialog).getByRole("checkbox", { name: "Allow requests if the check fails" }),
    ).not.toBeChecked();
    expect(network.mock.calls.some(([input]) => requestPath(input) === "/guardrails")).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: "Approve and create" }));

    expect(await screen.findByText(/Created lens-payment_request in LiteLLM/)).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "Create guardrail" })).not.toBeInTheDocument();
    const call = network.mock.calls.find(([input]) => requestPath(input) === "/guardrails");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      guardrail: {
        litellm_params: {
          decision_model: signal.model,
          skip_system_message_in_guardrail: true,
          unreachable_fallback: "fail_closed",
          checks: [{ instructions: signal.question, threshold: signal.threshold }],
        },
      },
    });
  });

  it("keeps approved options after a failed export and allows a retry", async () => {
    const user = userEvent.setup();
    const network = renderForm(embedded, Response.json({ detail: "Forbidden" }, { status: 403 }));
    await user.click(screen.getByRole("button", { name: "Edit Payment request" }));
    await waitFor(() => expect(screen.getByRole("button", { name: label })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: label }));
    const dialog = await screen.findByRole("dialog", { name: "Create guardrail" });
    await user.click(within(dialog).getByRole("checkbox", { name: "Skip system messages" }));
    await user.click(within(dialog).getByRole("checkbox", { name: "Allow requests if the check fails" }));
    await user.click(within(dialog).getByRole("button", { name: "Approve and create" }));

    expect(await screen.findByText("Only LiteLLM Gateway admins can create guardrails.")).toBeVisible();
    expect(screen.queryByText(/Created .* in LiteLLM/)).not.toBeInTheDocument();
    expect(within(dialog).getByRole("checkbox", { name: "Skip system messages" })).not.toBeChecked();
    expect(within(dialog).getByRole("checkbox", { name: "Allow requests if the check fails" })).toBeChecked();
    network.mockResolvedValueOnce(Response.json({ guardrail_id: "created-id" }));
    await user.click(within(dialog).getByRole("button", { name: "Approve and create" }));
    expect(await screen.findByText(/Created lens-payment_request in LiteLLM/)).toBeVisible();
    const calls = network.mock.calls.filter(([input]) => requestPath(input) === "/guardrails");
    expect(calls).toHaveLength(2);
    for (const [, init] of calls) {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        guardrail: {
          litellm_params: { skip_system_message_in_guardrail: false, unreachable_fallback: "fail_open" },
        },
      });
    }
  });

  it("exports the new saved question and shared defaults after clearing signal overrides", async () => {
    const user = userEvent.setup();
    const network = renderForm(embedded, Response.json({ guardrail_id: "created-id" }));
    await user.click(screen.getByRole("button", { name: "Edit Payment request" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Question for Payment request" }), {
      target: { value: "Does the request ask for a refund?" },
    });
    await user.click(screen.getByRole("checkbox", { name: "Use default model and threshold" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await user.click(await screen.findByRole("button", { name: "Edit Payment request" }));
    await waitFor(() => expect(screen.getByRole("button", { name: label })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: label }));
    await user.click(screen.getByRole("button", { name: "Approve and create" }));
    expect(await screen.findByText(/Created lens-payment_request in LiteLLM/)).toBeVisible();
    const call = network.mock.calls.find(([input]) => requestPath(input) === "/guardrails");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      guardrail: {
        litellm_params: {
          decision_model: saved.model,
          checks: [{ instructions: "Does the request ask for a refund?", threshold: saved.threshold }],
        },
      },
    });
  });

  it("cancels without creating a guardrail and returns focus to export", async () => {
    const user = userEvent.setup();
    const network = renderForm(embedded);
    await user.click(screen.getByRole("button", { name: "Edit Payment request" }));
    await waitFor(() => expect(screen.getByRole("button", { name: label })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: label }));
    const dialog = await screen.findByRole("dialog", { name: "Create guardrail" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Create guardrail" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: label })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: label }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Create guardrail" })).not.toBeInTheDocument();
    expect(network.mock.calls.some(([input]) => requestPath(input) === "/guardrails")).toBe(false);
  });

  it("keeps creation visible and prevents duplicate approval while the request is pending", async () => {
    const user = userEvent.setup();
    const pending = Promise.withResolvers<Response>();
    const network = renderForm(embedded, pending.promise);
    await user.click(screen.getByRole("button", { name: "Edit Payment request" }));
    await waitFor(() => expect(screen.getByRole("button", { name: label })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: label }));
    const dialog = await screen.findByRole("dialog", { name: "Create guardrail" });
    await user.click(within(dialog).getByRole("button", { name: "Approve and create" }));
    expect(within(dialog).getByRole("button", { name: "Creating…" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(within(dialog).getByRole("checkbox", { name: "Skip system messages" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(
      within(dialog).getByRole("checkbox", { name: "Allow requests if the check fails" }),
    ).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    expect(dialog).toBeVisible();
    expect(network.mock.calls.filter(([input]) => requestPath(input) === "/guardrails")).toHaveLength(1);
    pending.resolve(Response.json({ guardrail_id: "created-id" }));
    expect(await screen.findByText(/Created lens-payment_request in LiteLLM/)).toBeVisible();
  });

  it.each(["chat-judge", "lens-only-judge", "unsupported-judge"])(
    "does not export %s as a Gateway guardrail",
    async (model) => {
      const user = userEvent.setup();
      const network = renderForm(embedded, Response.json({}), {
        ...saved,
        signals: [{ ...signal, model }],
      });
      await user.click(screen.getByRole("button", { name: "Edit Payment request" }));
      const trigger = screen.getByRole("group", { name: label });
      fireEvent.mouseEnter(trigger);

      expect(
        await screen.findByText("Save an evaluation model configured for the Decisions API in LiteLLM."),
      ).toBeVisible();
      expect(screen.getByRole("button", { name: label })).toBeDisabled();
      expect(network.mock.calls.some(([input]) => requestPath(input) === "/guardrails")).toBe(false);
    },
  );

  it("does not offer export for an unsaved signal or create a guardrail from a paused signal", async () => {
    const user = userEvent.setup();
    const network = renderForm(embedded, Response.json({}), {
      ...saved,
      signals: [{ ...signal, enabled: false }],
    });
    await user.click(screen.getByRole("button", { name: "Add signal" }));
    expect(screen.queryByRole("region", { name: "Export as guardrail" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Edit Payment request" }));
    fireEvent.mouseEnter(screen.getByRole("group", { name: label }));
    expect(await screen.findByText("Turn on this signal before exporting.")).toBeVisible();
    expect(screen.getByRole("button", { name: label })).toBeDisabled();
    expect(network.mock.calls.some(([input]) => requestPath(input) === "/guardrails")).toBe(false);
  });
});
