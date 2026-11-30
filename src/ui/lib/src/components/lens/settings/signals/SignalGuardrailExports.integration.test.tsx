import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithLens, requestPath } from "../../../../../tests/lens-test-utils";
import { LensHostProvider, type LensHost } from "../../../../host/LensHost";
import { gatewayGuardrailExporter } from "../../../../host/gatewayGuardrails";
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
  exportSignalGuardrail: gatewayGuardrailExporter(
    { origin: "http://localhost", pathname: "/lens/ui/" },
    { type: "auth", headerName: "Authorization", accessToken: "test-admin" },
    "proxy_admin",
  ),
};

const renderForm = (host: LensHost, guardrailResponse = Response.json({}), config: SignalConfig = saved) => {
  const network = vi.fn<typeof fetch>(async (input) => {
    const path = requestPath(input);
    if (path === "/guardrails") return guardrailResponse;
    if (path === "/lens/admin/model_group/info") {
      return Response.json({
        data: [
          { model_group: "decisions", mode: "decisions", providers: [] },
          { model_group: "default-model", mode: "decisions", providers: [] },
          { model_group: "chat-judge", mode: "chat", providers: [] },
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
    expect(network.mock.calls.some(([input]) => requestPath(input) === "/guardrails")).toBe(false);
  });

  it("exports the saved per-signal settings rather than unsaved edits or shared defaults", async () => {
    const user = userEvent.setup();
    const network = renderForm(
      embedded,
      Response.json({ guardrail_id: "created-id", guardrail_name: "lens-payment_request" }),
    );
    const question = screen.getByRole("textbox", { name: "Question for Payment request" });
    fireEvent.change(question, { target: { value: "Unsaved question" } });
    await waitFor(() => expect(screen.getByRole("button", { name: label })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: label }));

    expect(await screen.findByText(/Created lens-payment_request in LiteLLM/)).toBeVisible();
    const call = network.mock.calls.find(([input]) => requestPath(input) === "/guardrails");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
      guardrail: {
        litellm_params: {
          decision_model: signal.model,
          checks: [{ instructions: signal.question, threshold: signal.threshold }],
        },
      },
    });
  });

  it("explains a Gateway permission rejection without reporting success", async () => {
    const user = userEvent.setup();
    renderForm(embedded, Response.json({ detail: "Forbidden" }, { status: 403 }));
    await waitFor(() => expect(screen.getByRole("button", { name: label })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: label }));

    expect(await screen.findByText("Only LiteLLM Gateway admins can create guardrails.")).toBeVisible();
    expect(screen.queryByText(/Created .* in LiteLLM/)).not.toBeInTheDocument();
  });

  it("does not export a chat-only evaluation model as a Decision Model guardrail", async () => {
    const chatSignal = { ...signal, model: "chat-judge" };
    const network = renderForm(embedded, Response.json({}), {
      ...saved,
      signals: [chatSignal],
    });
    const trigger = screen.getByRole("group", { name: label });
    fireEvent.mouseEnter(trigger);

    expect(await screen.findByText("Save an evaluation model that supports the Decisions API to export this signal."))
      .toBeVisible();
    expect(screen.getByRole("button", { name: label })).toBeDisabled();
    expect(network.mock.calls.some(([input]) => requestPath(input) === "/guardrails")).toBe(false);
  });
});
