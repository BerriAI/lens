import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi } from "vitest";
import { renderWithLens, stubGateway } from "../../../../../tests/lens-test-utils";
import { TuneSignalDialog } from "./TuneSignalDialog";
import { draftFrom } from "./signalDraft";
import { SignalForm } from "./SignalSettings";
import type { Definition, Example } from "./tuning";

describe("Tune from traces", () => {
  it("shows the ends of long messages, expands the recorded text, and collapses the next trace", async () => {
    const user = userEvent.setup();
    const network = stubGateway();
    const input = "Start of request. " + "Background details. ".repeat(25) + "How do I make a virtual key?";
    const output = "Start of reply. " + "Configuration details. ".repeat(20) + "Choose Create New Key.";
    const runs = [input, "Another request. " + input, "Short question"].map((text, i) => ({
      trace_id: `run-${i}`,
      trace_ref: String(i + 1).repeat(64),
      name: "Docs",
      input_preview: text,
      output_preview: i === 0 ? output : "",
      span_count: 1,
    }));
    network.get.mockImplementation(() => ({ data: runs, next_cursor: null }));
    const draft = draftFrom({
      model: "judge",
      signals: [{ id: "docs", name: "Docs", question: "Is it in scope?" }],
    });
    renderWithLens(
      <TuneSignalDialog
        initial={draft.rows[0]}
        defaults={draft}
        rows={draft.rows}
        surface="alerts"
        onClose={() => {}}
        onSave={async () => {}}
      />,
    );
    const article = within(await screen.findByRole("article"));
    expect(article.getByText(/Start of request.*….*How do I make a virtual key/)).toBeVisible();
    expect(article.getByText(/Start of reply.*….*Choose Create New Key/)).toBeVisible();
    expect(article.queryByText(input)).not.toBeInTheDocument();
    await user.click(article.getByRole("button", { name: "Show more" }));
    expect(article.getByText(input)).toBeVisible();
    expect(article.getByText(output)).toBeVisible();
    await user.click(article.getByRole("button", { name: "Show less" }));
    expect(article.queryByText(output)).not.toBeInTheDocument();
    await user.click(article.getByRole("button", { name: "Show more" }));
    await user.click(screen.getByRole("button", { name: "No", exact: true }));
    expect(
      within(screen.getByRole("article")).getByRole("button", {
        name: "Show more",
      }),
    ).toHaveAttribute("aria-expanded", "false");
    await user.click(screen.getByRole("button", { name: "No", exact: true }));
    expect(await screen.findByText("Short question")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });
  it("keeps labels across review modes and only saves the tested question on explicit save", async () => {
    const user = userEvent.setup();
    const network = stubGateway();
    const traces = ["Return the payment", "What is the refund policy?", "Is my refund on the way?"].map(
      (text, i) => ({
        trace_id: `run-${i}`,
        trace_ref: String(i + 1).repeat(64),
        name: "Support",
        agent_names: ["Support assistant"],
        input_preview: text,
        output_preview: i === 0 ? "I can start your refund." : "[]",
        start_time: "2026-01-01T12:00:00Z",
        span_count: 1,
      }),
    );
    network.get.mockImplementation((path) =>
      path === "/v1/traces"
        ? { data: traces, next_cursor: null }
        : { data: [{ model_group: "judge", mode: "chat", providers: [] }] },
    );
    network.post.mockImplementation((path, { body }) => {
      if (path.endsWith("/question")) {
        const request = body as { definition: Definition; examples: Example[] };
        expect(request.definition.name).toBe("Refund request");
        expect(request.examples.map((e) => e.label)).toEqual(["Yes", "No", "No"]);
        return { question: "Does the customer ask to reverse a payment?" };
      }
      const request = body as { trace_id: string };
      expect(request).not.toHaveProperty("label");
      return { score: request.trace_id === "run-0" ? 0.85 : 0.25 };
    });
    network.put.mockImplementation((_path, { body }) => body);
    renderWithLens(<SignalForm saved={{ model: "judge", threshold: 0.95, signals: [] }} />);
    await user.click(screen.getByRole("button", { name: "Tune from traces" }));
    fireEvent.change(screen.getByLabelText("Signal name"), { target: { value: "Refund request" } });
    await user.click(screen.getByRole("button", { name: "Choose traces" }));
    const exchange = within(await screen.findByRole("article"));
    expect(exchange.getByText("Return the payment")).toBeVisible();
    expect(exchange.getByText("I can start your refund.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Yes", exact: true }));
    await screen.findByText("What is the refund policy?");
    expect(within(screen.getByRole("article")).queryByText("Output")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Select traces" }));
    const selection = within(screen.getByRole("region", { name: "Tune from traces" }));
    await user.click(selection.getByRole("checkbox", { name: /What is the refund policy/ }));
    await user.click(selection.getByRole("checkbox", { name: /Is my refund on the way/ }));
    await user.click(selection.getByRole("button", { name: "No", exact: true }));
    await user.click(selection.getByRole("button", { name: "Tune signal" }));
    await screen.findByText("3 of 3 labeled traces agree");
    expect(network.put).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Save signal", exact: true }));
    expect(network.put).toHaveBeenCalledWith(
      "/lens/admin/signals",
      expect.objectContaining({
        body: expect.objectContaining({
          signals: [
            expect.objectContaining({
              question: "Does the customer ask to reverse a payment?",
              model: "judge",
              threshold: 0.55,
            }),
          ],
        }),
      }),
    );
    vi.unstubAllGlobals();
  });
  it.each(["choice", "score"] as const)(
    "shows every configured %s label in order on each card and in bulk",
    async (type) => {
      const labels =
        type === "choice"
          ? ["Refund request", "Policy question", "Payment status"]
          : ["Low", "Medium", "High"];
      const answer =
        type === "choice"
          ? { type, options: labels, alert_on: [labels[0]] }
          : { type, levels: labels, alert_on: { min: 2 } };
      const draft = draftFrom({
        model: "judge",
        signals: [
          { id: "intent", name: "Customer intent", question: "What does the customer want?", answer },
        ],
      });
      const user = userEvent.setup();
      const network = stubGateway();
      network.get.mockReturnValue({
        data: ["First message", "Second message"].map((input_preview, i) => ({
          trace_id: String(i),
          trace_ref: String(i + 1).repeat(64),
          input_preview,
          output_preview: "",
          name: "Support",
          agent_names: [],
          start_time: "2026-01-01T12:00:00Z",
          span_count: 1,
        })),
        next_cursor: null,
      });
      const onSave = vi.fn().mockResolvedValue(undefined);
      network.post.mockImplementation((path, { body }) => {
        if (path.endsWith("/question")) {
          expect(body).toMatchObject({
            definition: { surface: "company", name: "Customer intent", answer },
            examples: [{ label: labels[2] }, { label: labels[0] }],
          });
          return { question: "Classify the customer's intent." };
        }
        const request = body as { trace_id: string };
        expect(request).not.toHaveProperty("label");
        const index = request.trace_id === "0" ? 2 : 0;
        return type === "choice" ? { choice: labels[index] } : { score: index };
      });
      renderWithLens(
        <TuneSignalDialog
          initial={draft.rows[0]}
          defaults={draft}
          rows={draft.rows}
          surface="company"
          onClose={() => {}}
          onSave={onSave}
        />,
      );
      const dialog = within(screen.getByRole("dialog", { name: "Tune from traces" }));
      await dialog.findByText("First message");
      const choices = () => within(dialog.getByRole("group", { name: "Answer choices" }));
      expect(
        choices()
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(labels);
      await user.click(choices().getByRole("button", { name: labels[1] }));
      await dialog.findByText("Second message");
      await user.click(dialog.getByRole("button", { name: "Undo" }));
      await dialog.findByText("First message");
      await user.click(choices().getByRole("button", { name: labels[2] }));
      await user.click(dialog.getByRole("button", { name: "Signal details" }));
      await user.click(dialog.getByRole("button", { name: "Choose traces" }));
      await dialog.findByText("Second message");
      await user.click(dialog.getByRole("button", { name: "Select traces" }));
      await user.click(dialog.getByRole("checkbox", { name: /Second message/ }));
      expect(
        choices()
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(labels);
      await user.click(choices().getByRole("button", { name: labels[0] }));
      await user.click(dialog.getByRole("button", { name: "Tune signal" }));
      await dialog.findByText("2 of 2 labeled traces agree");
      expect(onSave).not.toHaveBeenCalled();
      await user.click(dialog.getByRole("button", { name: "Save signal" }));
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          answer: draft.rows[0].answer,
          question: "Classify the customer's intent.",
        }),
      );
      vi.unstubAllGlobals();
    },
  );
});
