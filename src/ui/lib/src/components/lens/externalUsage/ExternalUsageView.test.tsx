import { render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { UsageReport } from "./ExternalUsageView";
import type { UsageRow } from "./types";

it("keeps native subscription spend separate from API spend and leaves unmeasured sources unknown", () => {
  const row = {
    bucket: "2026-10-01",
    team: null,
    member: null,
    task_category: null,
    subscription_usage_units: null,
  } as const;
  const rows: UsageRow[] = [
    { ...row, source_row_id: "native", source: "grok_bot_native", usage_kind: "native_subscription", provenance: "simulated", spend_usd: 3.5 },
    { ...row, source_row_id: "api", source: "openai_api", usage_kind: "api", provenance: "real", spend_usd: 2 },
    { ...row, source_row_id: "probe", source: "xai_api", usage_kind: "api", provenance: "real", spend_usd: null },
    { ...row, source_row_id: "dots", source: "openai_dots_native", usage_kind: "native_subscription", provenance: "simulated", spend_usd: null, subscription_usage_units: 4 },
  ];
  render(<UsageReport snapshot={{
    period_start: "2026-10-01", period_end: "2026-10-08", rows, alerts: [{
      id: "event", source: "grok_bot_native", period_start: "2026-10-01", period_end: "2026-10-02",
      threshold_usd: null, spend_usd: null, routine_outcome: "success", provenance: "simulated", status: "delivered",
    }], openai_status: null, xai_status: null, grok_live: false, grok_requests: [],
  }} />);

  expect(within(screen.getByRole("region", { name: "Grok Bot" })).getByText("$3.50")).toBeVisible();
  expect(within(screen.getByRole("region", { name: "OpenAI API" })).getByText("$2.00")).toBeVisible();
  expect(within(screen.getByRole("region", { name: "xAI / Grok API" })).getByText("Unknown")).toBeVisible();
  expect(within(screen.getByRole("region", { name: "OpenAI Dots" })).getByText("4 active user-days")).toBeVisible();
  expect(screen.getByText("tool activity, not task purpose")).toBeVisible();
  expect(screen.getByText("Estimated, partial, not invoice")).toBeVisible();
  expect(screen.getByText("Routine finished: success")).toBeVisible();
});
