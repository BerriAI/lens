import type { Finding, FindingHistory, Lens, Sample } from "./types";

type Execution = Sample["executions"][number];

export interface DayCount {
  readonly day: string;
  readonly affected: number;
  readonly unaffected: number;
}

export interface Frequency {
  readonly affected: number;
  readonly total: number | null;
  readonly days: readonly DayCount[];
}

const DAY_MS = 86_400_000;
export const FREQUENCY_WINDOW_DAYS = 14;

const dayKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function dayRange(first: number, last: number): string[] {
  const end = Date.parse(dayKey(last));
  const start = Math.min(Date.parse(dayKey(first)), end - (FREQUENCY_WINDOW_DAYS - 1) * DAY_MS);
  const span = Math.round((end - start) / DAY_MS);
  return Array.from({ length: span + 1 }, (_, i) => dayKey(start + i * DAY_MS));
}

/**
 * How many sampled traces a finding hit, overall and per UTC day. Days run back at least two weeks from the latest
 * sample, empty ones included, so bars sit on a stable time axis.
 */
export function findingFrequency(occurrences: readonly string[], executions: readonly Execution[]): Frequency {
  const sampled = [...new Map(executions.map((run) => [run.id, run] as const)).values()];
  const hit = new Set(occurrences);
  const dated = sampled
    .map((run) => ({
      affected: hit.has(run.id),
      ms: Date.parse(run.start_time),
    }))
    .filter(({ ms }) => Number.isFinite(ms));
  const stamps = dated.map(({ ms }) => ms);
  const days = dated.length ? dayRange(Math.min(...stamps), Math.max(...stamps)) : [];
  return {
    affected: sampled.filter((run) => hit.has(run.id)).length,
    total: sampled.length,
    days: days.map((day) => {
      const onDay = dated.filter(({ ms }) => dayKey(ms) === day);
      const affected = onDay.filter((run) => run.affected).length;
      return { day, affected, unaffected: onDay.length - affected };
    }),
  };
}

type FindingIdentity = Pick<Finding, "id" | "existing_finding_id" | "merged_finding_ids">;

export function hasImportedEvidence(finding: FindingIdentity): boolean {
  return [finding.id, finding.existing_finding_id, ...(finding.merged_finding_ids ?? [])].some(
    (id) => id != null && /^agent-[a-f0-9]{64}$/.test(id),
  );
}

export function findingTraceFrequency(
  finding: FindingIdentity & Pick<Finding, "occurrences">,
  executions: readonly Execution[],
): Frequency {
  if (hasImportedEvidence(finding)) return { affected: new Set(finding.occurrences).size, total: null, days: [] };
  return findingFrequency(finding.occurrences, executions);
}

export interface FindingSource {
  readonly lensId: string;
  readonly finding: FindingIdentity & Pick<Finding, "occurrences">;
}

const tally = (rows: readonly { day: string; traces: number }[]) =>
  rows.reduce((days, { day, traces }) => days.set(day, (days.get(day) ?? 0) + traces), new Map<string, number>());

const sum = (counts: Iterable<number>) => [...counts].reduce((total, count) => total + count, 0);

/**
 * Affected over investigated across every completed run of each investigation a finding came from. Sources in
 * several investigations add up, so a consolidated finding is measured against everything investigated for it.
 */
export function findingHistoryFrequency(
  sources: readonly FindingSource[],
  histories: ReadonlyMap<string, FindingHistory>,
): Frequency {
  const cited = new Set(sources.flatMap(({ finding }) => finding.occurrences)).size;
  const unscoped = { affected: cited, total: null, days: [] };
  const lensIds = [...new Set(sources.map(({ lensId }) => lensId))];
  const known = lensIds.flatMap((id) => histories.get(id) ?? []);
  if (known.length < lensIds.length || sources.some(({ finding }) => hasImportedEvidence(finding))) return unscoped;
  const investigated = tally(known.flatMap((history) => history.investigated));
  const affected = tally(
    lensIds.flatMap((lensId) => {
      const ids = new Set(sources.filter((source) => source.lensId === lensId).map(({ finding }) => finding.id));
      return (histories.get(lensId)?.affected ?? []).filter((row) => row.finding_ids.some((id) => ids.has(id)));
    }),
  );
  const total = sum(investigated.values());
  if (!total || (cited > 0 && !affected.size)) return unscoped;
  const stamps = [...investigated.keys()].map((day) => Date.parse(day)).filter(Number.isFinite);
  const days = stamps.length ? dayRange(Math.min(...stamps), Math.max(...stamps)) : [];
  return {
    affected: sum(affected.values()),
    total,
    days: days.map((day) => {
      const hit = affected.get(day) ?? 0;
      return { day, affected: hit, unaffected: (investigated.get(day) ?? 0) - hit };
    }),
  };
}

export function recordedHistory(lens: Pick<Lens, "jobs" | "findings">): FindingHistory {
  const day = (start: string) => (Number.isFinite(Date.parse(start)) ? dayKey(Date.parse(start)) : "");
  const sampled = new Map(
    lens.jobs
      .filter((job) => job.status === "completed")
      .flatMap((job) => job.sample?.executions ?? [])
      .map((run) => [run.id, day(run.start_time)] as const),
  );
  const rows = (days: readonly string[]) =>
    [...tally(days.map((day) => ({ day, traces: 1 })))]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, traces]) => ({ day, traces }));
  const citing = [...sampled].flatMap(([id, day]) => {
    const ids = lens.findings.filter((finding) => finding.occurrences.includes(id)).map((finding) => finding.id);
    return ids.length ? [{ ids: ids.sort(), day }] : [];
  });
  return {
    investigated: rows([...sampled.values()]),
    affected: [...new Set(citing.map(({ ids }) => ids.join("\0")))].sort().flatMap((key) =>
      rows(citing.filter(({ ids }) => ids.join("\0") === key).map(({ day }) => day)).map((row) => ({
        finding_ids: key.split("\0"),
        ...row,
      })),
    ),
  };
}

export function percentLabel(affected: number, total: number | null): string | null {
  if (total === null || total <= 0) return null;
  return `${Number(((affected / total) * 100).toFixed(1))}%`;
}

export const dayLabel = (day: string): string =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
