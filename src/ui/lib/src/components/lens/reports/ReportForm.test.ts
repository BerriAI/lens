import { expect, it } from "vitest";
import { reportTimeRangeError, reportTraceLimitError } from "./ReportForm";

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

it.each(["", "1", "100", "1000"])("accepts a trace limit of %s", (value) => {
  expect(reportTraceLimitError(value)).toBeNull();
});

it.each(["0", "-1", "1.5", "1001", "Infinity", "invalid"])(
  "rejects an invalid trace limit of %s",
  (value) => {
    expect(reportTraceLimitError(value)).toBe(
      "Choose a whole number from 1 to 1,000, or leave Maximum traces blank.",
    );
  },
);
