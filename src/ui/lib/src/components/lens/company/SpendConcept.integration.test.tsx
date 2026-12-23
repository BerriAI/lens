import { fireEvent, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { renderWithProviders } from "../../../../tests/test-utils";
import { SpendConcept } from "./SpendConcept";
import {
  conceptMoney,
  selectConceptSessions,
  summarizeConcept,
} from "./spendConcept";

it("scopes spend and savings evidence to the selected person and dates", async () => {
  renderWithProviders(<SpendConcept />);
  const user = userEvent.setup();
  fireEvent.change(screen.getByRole("combobox", { name: "Insight scope" }), {
    target: { value: "maya" },
  });
  fireEvent.change(
    screen.getByRole("combobox", { name: "Insight date range" }),
    { target: { value: "7" } },
  );
  const expected = summarizeConcept(selectConceptSessions("maya", 7));
  expect(await screen.findByText(conceptMoney(expected.cents))).toBeVisible();
  expect(screen.getByText(/7 sessions · 1 person/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: /Inspect savings/ }));
  await user.click(
    screen.getByRole("button", { name: /Cache repeated instructions/ }),
  );
  const evidence = within(
    await screen.findByRole("region", { name: "Session evidence" }),
  );
  expect(evidence.getByText(/Maya Chen \/ Platform/)).toBeVisible();
  expect(evidence.queryByText(/Sam Rivera/)).not.toBeInTheDocument();
  expect(evidence.getByText(/fictional session examples/)).toBeVisible();
});

it("carries an individual budget request through review into a draft decision, without applying it", async () => {
  renderWithProviders(<SpendConcept />, { searchParams: "?journey=v2" });
  const user = userEvent.setup();
  await user.click(
    screen.getByRole("button", { name: /Open Maya’s spend context/ }),
  );
  const summary = summarizeConcept(selectConceptSessions("maya", 30));
  expect(await screen.findByText(conceptMoney(summary.cents))).toBeVisible();
  await user.click(
    screen.getByRole("button", { name: /Prepare the decision/ }),
  );
  await user.click(
    screen.getByRole("radio", {
      name: "Discuss the savings opportunities first",
    }),
  );
  await user.click(
    screen.getByRole("button", { name: /Copy decision context/ }),
  );
  await screen.findByRole("status");
  const text = await navigator.clipboard.readText();
  expect(text).toContain("Maya Chen");
  expect(text).toContain(conceptMoney(summary.cents));
  expect(text).toContain(
    "Draft budget decision: Discuss the savings opportunities first",
  );
  const reviewUrl = new URL(text.split("Review: ")[1]);
  expect(reviewUrl.searchParams.get("insight_decision")).toBe("discuss");
  expect(reviewUrl.searchParams.get("journey")).toBe("v2");
  expect(reviewUrl.searchParams.get("step")).toBe("2");
  expect(screen.getByRole("status")).toHaveTextContent(
    "No approval or gateway change was applied",
  );
});

it("keeps outcome sources disconnected until an explicitly fictional comparison is loaded", async () => {
  renderWithProviders(<SpendConcept />, { searchParams: "?journey=v3" });
  const user = userEvent.setup();
  expect(screen.getAllByText("Not connected")).toHaveLength(3);
  await user.click(
    screen.getByRole("button", { name: /Load example outcome records/ }),
  );
  expect(await screen.findByRole("table")).toHaveAccessibleName(
    "Illustrative outcome comparison, not live metrics",
  );
  expect(
    screen.getByText(/Correlation does not prove AI caused/),
  ).toBeVisible();
  await user.click(
    screen.getByRole("button", { name: /Build the investment brief/ }),
  );
  expect(screen.getByText(/not a causal ROI claim/)).toBeVisible();
});

it("shows the experiment and bounded rollout as a proposal rather than an executed change", async () => {
  renderWithProviders(<SpendConcept />, { searchParams: "?journey=10x" });
  const user = userEvent.setup();
  await user.click(
    screen.getByRole("button", { name: /Inspect the example experiment/ }),
  );
  expect(
    await screen.findByText(/No experiment has actually been run/),
  ).toBeVisible();
  await user.click(
    screen.getByRole("button", { name: /Review a limited rollout/ }),
  );
  expect(screen.getByText("10% of Platform traffic")).toBeVisible();
  expect(screen.getByText("Return to previous settings")).toBeVisible();
  expect(
    screen.getByText(/Nothing is executed by this prototype/),
  ).toBeVisible();
});

it("resets the journey when changing version rather than carrying a decision screen into V1", async () => {
  renderWithProviders(<SpendConcept />, { searchParams: "?journey=v2&step=2" });
  const user = userEvent.setup();
  await user.click(
    within(
      screen.getByRole("navigation", { name: "Product version" }),
    ).getByRole("button", { name: /Explain/ }),
  );
  expect(
    await screen.findByRole("combobox", { name: "Insight scope" }),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: /Inspect savings/ })).toBeVisible();
  expect(screen.queryByRole("radio")).not.toBeInTheDocument();
});

it("restores a shared budget draft instead of changing its selected response", async () => {
  renderWithProviders(<SpendConcept />, {
    searchParams: "?journey=v2&step=2&insight_decision=discuss",
  });
  expect(
    screen.getByRole("radio", {
      name: "Discuss the savings opportunities first",
    }),
  ).toBeChecked();
  expect(
    screen.getByRole("radio", { name: "Approve the additional $200" }),
  ).not.toBeChecked();
});

it("keeps concept evidence separate from an existing Lens finding", async () => {
  const onUrlUpdate = vi.fn();
  renderWithProviders(<SpendConcept />, {
    searchParams: "?finding=existing-finding",
    onUrlUpdate,
  });
  const user = userEvent.setup();
  await user.click(
    within(
      screen.getByRole("region", { name: "Task spend breakdown" }),
    ).getByRole("button", { name: /^Coding/ }),
  );
  await screen.findByRole("region", { name: "Session evidence" });
  await waitFor(() =>
    expect(
      onUrlUpdate.mock.lastCall?.[0].searchParams.get("insight_finding"),
    ).toBe("Coding"),
  );
  expect(onUrlUpdate.mock.lastCall?.[0].searchParams.get("finding")).toBe(
    "existing-finding",
  );
});

it("shows live PR outcomes from the LiteLLM gateway when it returns sessions", async () => {
  const live = {
    days: 30,
    totals: {
      spend: 0.0695,
      linked_spend: 0.067,
      unlinked_spend: 0.0025,
      sessions: 10,
      prs: 8,
      merged_prs: 6,
      cost_per_merged_pr: 0.0094,
    },
    prs: [
      {
        pr: "BerriAI/acme-web#8",
        title: "Add cache key",
        state: "merged",
        head: "feat/cache",
        tickets: ["ENG-105"],
        spend: 0.0134,
        requests: 4,
        sessions: 1,
        harnesses: ["codex"],
      },
    ],
    tickets: [],
    harnesses: [],
    unlinked_sessions: [
      { session_id: "s1", spend: 0.0025, harness: "claude-code" },
    ],
  };
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
    async (input) =>
      String(input).includes("/lens/api/summary")
        ? new Response(JSON.stringify(live), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        : new Response("{}", { status: 404 }),
  );
  try {
    renderWithProviders(<SpendConcept />, { searchParams: "?journey=v3" });
    expect(await screen.findByText("Connected / 8 PRs")).toBeVisible();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: /Show live PR outcomes/ }));
    const region = within(
      await screen.findByRole("region", {
        name: "Live PR outcomes from LiteLLM",
      }),
    );
    expect(region.getByText("96%")).toBeVisible();
    expect(region.getByText("$0.0094")).toBeVisible();
    expect(region.getByText("Add cache key")).toBeVisible();
    expect(region.getByText(/acme-web#8 \/ merged \/ ENG-105/)).toBeVisible();
    expect(region.getByText(/1 session \(\$0\.0025\)/)).toBeVisible();
    expect(screen.getByText(/not live metrics/)).toBeVisible();
  } finally {
    fetchMock.mockRestore();
  }
});
