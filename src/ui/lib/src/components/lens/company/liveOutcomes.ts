import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../../../lib/http/requests";

// Shape of GET /lens/api/summary from the lens_outcomes LiteLLM proxy callback.
// The proxy fills one daily row per agent session at write time and links a
// session to the PR whose head is the branch it pushed.
export type LiveOutcomePr = {
  pr: string;
  title: string;
  state: "open" | "merged" | "closed";
  head: string;
  tickets: string[];
  spend: number;
  requests: number;
  sessions: number;
  harnesses: string[];
};

export type LiveOutcomes = {
  days: number;
  totals: {
    spend: number;
    linked_spend: number;
    unlinked_spend: number;
    sessions: number;
    prs: number;
    merged_prs: number;
    cost_per_merged_pr: number | null;
  };
  prs: LiveOutcomePr[];
  tickets: { ticket: string; spend: number; prs: string[] }[];
  harnesses: {
    harness: string;
    spend: number;
    linked_spend: number;
    sessions: number;
    merged_prs: number;
  }[];
  unlinked_sessions: {
    session_id: string;
    spend: number;
    harness: string;
  }[];
};

export const liveOutcomesPath = "/lens/api/summary";

export const fetchLiveOutcomes = (days: number, signal?: AbortSignal) =>
  apiClient.get<LiveOutcomes>(liveOutcomesPath, { query: { days }, signal });

// Live outcomes are optional on the concept page: when the gateway does not
// run the outcomes callback, or the caller is not an admin, the page keeps
// its example records and says so.
export function useLiveOutcomes(days: number, enabled: boolean) {
  return useQuery({
    queryKey: ["lens-live-outcomes", days],
    queryFn: ({ signal }) => fetchLiveOutcomes(days, signal),
    enabled,
    retry: false,
    staleTime: 60_000,
  });
}

// Agent spend per session is often cents, so whole-dollar rounding hides it.
export const liveMoney = (dollars: number | null | undefined) => {
  if (dollars == null) return "n/a";
  const digits = dollars >= 100 ? 0 : dollars >= 1 ? 2 : 4;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(dollars);
};

export const livePercent = (part: number, total: number) =>
  `${total ? Math.round((part / total) * 100) : 0}%`;

export const harnessLabel = (harness: string) =>
  harness === "claude-code"
    ? "Claude Code"
    : harness === "codex"
      ? "Codex"
      : harness.startsWith("moyai:")
        ? `Moyai (${harness.slice(6)})`
        : harness;
