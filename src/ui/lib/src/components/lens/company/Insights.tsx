import { ChevronRight } from "lucide-react";
import { Button } from "../../ui/button";
import { usd } from "./Charts";
import { teamDisplayName, type Dashboard } from "./types";

const findings: Record<string, { title: string; detail: string }> = {
  failures: {
    title: "Review billed failures",
    detail: "These requests ended in an error and still incurred a charge. Inspect the failed steps to see which costs you could avoid.",
  },
  cache: {
    title: "Cache recurring instructions",
    detail: "These requests repeat uncached instructions. The estimate prices the repeated prefix at the model’s cache-read rate, using four characters per token.",
  },
  pages: {
    title: "Fetch large tool results in smaller pages",
    detail: "Try returning the first 4,096 characters of large tool results. The estimate prices the omitted input at four characters per token. Fetching more pages reduces the savings.",
  },
  batch: {
    title: "Batch offline requests",
    detail: "Lens classified these requests as suitable for offline work. The estimate uses the provider’s batch rate. Check which workflows can wait for a result.",
  },
};

export function insightTitle(key: string) {
  return findings[key]?.title ?? (key.startsWith("model:") ? `Try ${key.slice(6)} for routine work` : key);
}

const savings = (amount: number) => amount > 0 && amount < 0.01 ? "<$0.01" : usd(amount);

export function Insights({ data, openTraces }: { data: Dashboard; openTraces: (key: string) => void }) {
  const ranked = Object.entries(data.opportunities).sort(([, a], [, b]) => b.dollars - a.dollars);
  if (!ranked.length) {
    return <p className="lens-panel p-5 text-sm text-muted-foreground">No savings estimates for this scope and date range.</p>;
  }
  return (
    <section className="lens-panel">
      <div className="space-y-1 px-5 py-4">
        <h2 className="text-sm font-medium">Estimated savings</h2>
        <strong className="text-2xl tabular-nums">{savings(data.savings)}</strong>
        {ranked.length > 1 && <p className="text-xs text-muted-foreground">Overlapping estimates count once in the total.</p>}
      </div>
      {ranked.map(([key, finding]) => (
        <details key={key} className="group border-t">
          <summary className="flex cursor-pointer list-none items-center gap-3 px-5 py-3 hover:bg-muted/40">
            <span className="min-w-0 flex-1 text-sm font-medium">{insightTitle(key)}</span>
            <span className="text-right">
              <strong className="block text-sm tabular-nums">{savings(finding.dollars)}</strong>
              <small className="text-muted-foreground">
                {finding.users.toLocaleString()} {finding.users === 1 ? "user" : "users"} · {finding.traces.toLocaleString()} {finding.traces === 1 ? "trace" : "traces"}
              </small>
            </span>
            <ChevronRight aria-hidden className="size-4 text-muted-foreground group-open:rotate-90" />
          </summary>
          <div className="space-y-3 px-5 pb-4 text-sm">
            <p>{findings[key]?.detail ?? "Lens classified these traces as routine. The estimate reprices the recorded tokens on this model. Replay a sample to check quality before changing your route."}</p>
            <ul aria-label="Estimated savings by team" className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
              {Object.entries(finding.teams).sort(([, a], [, b]) => b - a).map(([team, amount]) => (
                <li key={team}>{team ? teamDisplayName(data, team) : "Unattributed"} · {savings(amount)}</li>
              ))}
            </ul>
            <Button size="sm" variant="outline" onClick={() => openTraces(key)}>View supporting traces</Button>
          </div>
        </details>
      ))}
    </section>
  );
}
