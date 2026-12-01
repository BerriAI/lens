import { expect, it } from "vitest";
import { reportTimeRangeError } from "./ReportForm";

const now = Date.parse("2026-11-30T12:00:00Z");
const start = now - 86_400_000;

it.each([
  ["the current time", 0],
  ["within the backend clock allowance", 60_000],
])("accepts a report ending at %s", (_, offset) => {
  expect(reportTimeRangeError(start, now + offset, now)).toBeNull();
});

it.each([
  ["just beyond the backend clock allowance", 60_001],
  ["later today", 3_600_000],
])("explains a report ending %s", (_, offset) => {
  expect(reportTimeRangeError(start, now + offset, now)).toBe(
    "Choose a To time no later than one minute from now.",
  );
});

it("keeps the existing maximum range validation", () => {
  expect(reportTimeRangeError(now - 31 * 86_400_000, now, now)).toBe(
    "Choose a time range of up to 30 days.",
  );
});
