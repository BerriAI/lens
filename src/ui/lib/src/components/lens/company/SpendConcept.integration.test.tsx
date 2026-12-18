import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { renderWithProviders } from "../../../../tests/test-utils";
import { SpendConcept } from "./SpendConcept";
import {
  conceptMoney,
  selectConceptSessions,
  summarizeConcept,
} from "./spendConcept";

it("scopes all figures and session evidence to the selected person and dates", async () => {
  renderWithProviders(<SpendConcept exit={vi.fn()} />);
  const user = userEvent.setup();
  fireEvent.change(screen.getByRole("combobox", { name: "Insight scope" }), {
    target: { value: "maya" },
  });
  fireEvent.change(
    screen.getByRole("combobox", { name: "Insight date range" }),
    { target: { value: "7" } },
  );
  const expected = summarizeConcept(selectConceptSessions("maya", 7));
  const summary = within(screen.getByLabelText("Spend summary"));
  expect(await summary.findByText(conceptMoney(expected.cents))).toBeVisible();
  expect(summary.getByText("7 sessions · 1 person")).toBeVisible();
  await user.click(screen.getByRole("tab", { name: /Savings opportunities/ }));
  await user.click(
    screen.getByRole("button", { name: /Cache repeated instructions/ }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/Maya Chen · Platform/)).toBeVisible();
  expect(dialog.queryByText(/Sam Rivera/)).not.toBeInTheDocument();
  expect(dialog.getByText(/No settings are applied/)).toBeVisible();
});

it("loads a shared outcome view without presenting disconnected outcomes as measured ROI", async () => {
  renderWithProviders(<SpendConcept exit={vi.fn()} />, {
    searchParams: "?insight_view=outcomes&insight_scope=platform",
  });
  expect(
    screen.getByRole("tab", { name: /Outcomes/, selected: true }),
  ).toBeVisible();
  expect(screen.getByRole("combobox", { name: "Insight scope" })).toHaveValue(
    "platform",
  );
  expect(screen.getAllByText("Not connected")).toHaveLength(4);
  expect(
    screen.getByText(/a correlation does not prove AI caused/),
  ).toBeVisible();
});

it("opens an individual budget review with that person's spend rather than company totals", async () => {
  renderWithProviders(<SpendConcept exit={vi.fn()} />, {
    searchParams: "?insight_view=savings",
  });
  const user = userEvent.setup();
  await user.click(
    screen.getByRole("button", { name: /Preview an individual review/ }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  expect(
    dialog.getByRole("heading", { name: /Individual · Maya Chen/ }),
  ).toBeVisible();
  expect(
    dialog.getByText(
      conceptMoney(summarizeConcept(selectConceptSessions("maya", 30)).cents),
    ),
  ).toBeVisible();
  await user.click(dialog.getByRole("button", { name: "Close" }));
  expect(screen.getByRole("combobox", { name: "Insight scope" })).toHaveValue(
    "maya",
  );
});
