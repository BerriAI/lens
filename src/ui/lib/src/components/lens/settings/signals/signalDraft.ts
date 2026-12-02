import type { SignalConfig } from "../../model/types";
import { DEFAULT_SIGNAL_THRESHOLD, SIGNAL_LIBRARY } from "../../model/signals";

const MAX_ID = 64;

export const ANSWER_LIMITS = { choice: 20, score: 10 } as const;

export type DraftAnswer =
  | { type: "choice"; options: { label: string; alert: boolean }[] }
  | { type: "score"; levels: string[]; min?: number; max?: number };

export interface SignalRow {
  readonly key: string;
  readonly id: string;
  readonly name: string;
  readonly question: string;
  readonly model?: string;
  readonly thresholdPercent?: number;
  readonly enabled: boolean;
  readonly answer?: DraftAnswer;
}

export interface SignalDraft {
  readonly model: string;
  readonly thresholdPercent: number;
  readonly rows: readonly SignalRow[];
}

export interface RowProblems {
  readonly name?: string;
  readonly question?: string;
  readonly threshold?: string;
  readonly answer?: string;
}

export interface DraftProblems {
  readonly threshold?: string;
  readonly rows: ReadonlyMap<string, RowProblems>;
  readonly any: boolean;
}

export const draftFrom = (config: SignalConfig): SignalDraft => ({
  model: config.model ?? "",
  thresholdPercent: Math.round((config.threshold ?? DEFAULT_SIGNAL_THRESHOLD) * 100),
  rows: (config.signals ?? []).map((signal) => ({
    key: signal.id,
    id: signal.id,
    name: signal.name,
    question: signal.question,
    model: signal.model || undefined,
    thresholdPercent: signal.threshold == null ? undefined : Number((signal.threshold * 100).toPrecision(15)),
    enabled: signal.enabled !== false,
    answer:
      signal.answer?.type === "choice"
        ? {
            type: "choice",
            options: signal.answer.options.map((label) => ({
              label,
              alert: signal.answer?.type === "choice" && !!signal.answer.alert_on?.includes(label),
            })),
          }
        : signal.answer?.type === "score"
          ? {
              type: "score",
              levels: signal.answer.levels,
              min: signal.answer.alert_on?.min ?? undefined,
              max: signal.answer.alert_on?.max ?? undefined,
            }
          : undefined,
  })),
});

export const newRow = (key: string): SignalRow => ({
  key,
  id: "",
  name: "",
  question: "",
  enabled: true,
});

const slug = (name: string): string => {
  const words = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const lettered = /^[a-z]/.test(words) ? words : `signal_${words}`.replace(/_+$/, "");
  return lettered.slice(0, MAX_ID);
};

const uniqueId = (base: string, taken: ReadonlySet<string>, attempt = 1): string => {
  const suffix = attempt === 1 ? "" : `_${attempt}`;
  const id = `${base.slice(0, MAX_ID - suffix.length)}${suffix}`;
  return taken.has(id) ? uniqueId(base, taken, attempt + 1) : id;
};

export const signalIds = (rows: readonly SignalRow[]): string[] => {
  const savedIds: ReadonlySet<string> = new Set(rows.flatMap((row) => (row.id ? [row.id] : [])));
  return rows.reduce<string[]>((ids, row) => {
    if (row.id) return [...ids, row.id];
    const librarySignal = row.answer ? undefined : SIGNAL_LIBRARY.find((signal) => signal.question === row.question);
    const libraryIds = new Set(
      SIGNAL_LIBRARY.filter((signal) => signal.id !== librarySignal?.id).map((signal) => signal.id),
    );
    const taken = new Set([...savedIds, ...ids, ...libraryIds]);
    return [...ids, uniqueId(librarySignal?.id ?? slug(row.name), taken)];
  }, []);
};

const answerProblem = (answer: DraftAnswer): string | undefined => {
  const labels = (answer.type === "choice" ? answer.options.map(({ label }) => label) : answer.levels).map((label) =>
    label.trim(),
  );
  const limit = ANSWER_LIMITS[answer.type];
  if (labels.length < 2 || labels.length > limit)
    return `Use 2 to ${limit} ${answer.type === "choice" ? "options" : "levels"}`;
  if (labels.some((label) => !label || [...label].length > 80) || new Set(labels).size !== labels.length)
    return "Use unique labels of 1 to 80 characters";
  if (answer.type === "score") {
    const { min, max } = answer;
    const valid = (value?: number) => value === undefined || (value >= 0 && value <= labels.length - 1);
    if (!valid(min) || !valid(max) || (min !== undefined && max !== undefined && min > max))
      return `Use an ordered range from 0 to ${labels.length - 1}`;
  }
};

const rowProblems = (row: SignalRow, duplicateName: boolean): RowProblems => {
  const name = row.name.trim();
  const question = row.question.trim();
  const nameProblem = [
    !name ? "Name the signal" : undefined,
    duplicateName ? "Another signal has this name" : undefined,
  ].find((problem) => problem !== undefined);
  const questionProblem =
    [...question].length < 3
      ? row.answer
        ? "Ask a question about the run"
        : "Ask a yes or no question about the run"
      : undefined;
  if (!row.answer && row.thresholdPercent != null && !(row.thresholdPercent >= 5 && row.thresholdPercent <= 95)) {
    return {
      name: nameProblem,
      question: questionProblem,
      threshold: "Use a number from 5 to 95",
    };
  }
  return {
    name: nameProblem,
    question: questionProblem,
    answer: row.answer && answerProblem(row.answer),
  };
};

export function draftProblems(draft: SignalDraft): DraftProblems {
  const names = draft.rows.map((row) => row.name.trim().toLowerCase());
  const rows = new Map(
    draft.rows
      .map((row, index): [string, RowProblems] => [
        row.key,
        rowProblems(row, names[index] !== "" && names.indexOf(names[index]) !== index),
      ])
      .filter(([, problems]) => problems.name || problems.question || problems.threshold || problems.answer),
  );
  const { thresholdPercent } = draft;
  const threshold =
    Number.isInteger(thresholdPercent) && thresholdPercent >= 5 && thresholdPercent <= 95
      ? undefined
      : "Use a whole number from 5 to 95";
  return { threshold, rows, any: Boolean(threshold || rows.size) };
}

export function configFrom(draft: SignalDraft): SignalConfig {
  const ids = signalIds(draft.rows);
  return {
    model: draft.model,
    threshold: draft.thresholdPercent / 100,
    signals: draft.rows.map((row, index) => ({
      id: ids[index],
      name: row.name.trim(),
      question: row.question.trim(),
      ...(row.model ? { model: row.model } : {}),
      ...(row.answer || row.thresholdPercent == null ? {} : { threshold: row.thresholdPercent / 100 }),
      ...(row.answer?.type === "choice"
        ? {
            answer: {
              type: "choice" as const,
              options: row.answer.options.map(({ label }) => label.trim()),
              alert_on: row.answer.options.filter(({ alert }) => alert).map(({ label }) => label.trim()),
            },
          }
        : {}),
      ...(row.answer?.type === "score"
        ? {
            answer: {
              type: "score" as const,
              levels: row.answer.levels.map((label) => label.trim()),
              alert_on: { min: row.answer.min, max: row.answer.max },
            },
          }
        : {}),
      ...(row.enabled ? {} : { enabled: false }),
    })),
  };
}
