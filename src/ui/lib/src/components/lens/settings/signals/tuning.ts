import { ApiError } from "../../../../lib/http/client";
import { apiClient } from "../../../../lib/http/requests";
import type { Signal } from "../../model/types";

export type Definition = {
  id: string;
  name: string;
  model: string;
  question: string;
  answer: NonNullable<Signal["answer"]>;
  surface: "alerts" | "company" | "company_demo";
};
export type Example = { trace_id: string; trace_ref: string; label: string; sample?: string };
export type Observation = { score?: number; choice?: string; partial?: boolean };
export type Judged = Example & { prediction: string; correct: boolean; verified: boolean; score?: number };
export type Candidate = { question: string; threshold?: number; results: Judged[]; correct: number };

export const labelsFor = (answer: Definition["answer"]) =>
  answer.type === "choice" ? answer.options : answer.type === "score" ? answer.levels : ["Yes", "No"];

function chooseThreshold(examples: Example[], observations: Observation[], previous: number) {
  const points = [
    ...new Set([
      0.05,
      0.95,
      ...observations.flatMap((o) =>
        !o.partial && o.score !== undefined && o.score >= 0.05 && o.score <= 0.95 ? [o.score] : [],
      ),
    ]),
  ].sort((a, b) => a - b);
  const thresholds = [previous, ...points, ...points.slice(1).map((p, i) => (points[i] + p) / 2)];
  let best = { threshold: previous, correct: -1, margin: -1 };
  for (const threshold of thresholds) {
    let correct = 0;
    let margin = 1;
    observations.forEach(({ partial, score }, i) => {
      if (partial || score === undefined) return;
      if (score >= threshold === (examples[i].label === "Yes")) correct++;
      margin = Math.min(margin, Math.abs(score - threshold));
    });
    if (correct > best.correct || (correct === best.correct && margin > best.margin))
      best = { threshold, correct, margin };
  }
  return best.threshold;
}

export function evaluate(
  definition: Definition,
  examples: Example[],
  observations: Observation[],
  previous: number,
  fixed = false,
): Candidate {
  const answer = definition.answer;
  const threshold =
    answer.type === "yes_no"
      ? fixed
        ? previous
        : chooseThreshold(examples, observations, previous)
      : undefined;
  const results = examples.map((example, i) => {
    const { choice, score, partial } = observations[i];
    let predicted: string | undefined;
    let detail = "";
    let alertAgrees = true;
    if (!partial) {
      if (answer.type === "choice") predicted = choice;
      else if (score !== undefined && answer.type === "score") {
        predicted = answer.levels[Math.round(score)];
        detail = " · " + Number(score.toFixed(2));
        const inRange = (v: number) =>
          (answer.alert_on?.min == null || v >= answer.alert_on.min) &&
          (answer.alert_on?.max == null || v <= answer.alert_on.max);
        alertAgrees = inRange(score) === inRange(answer.levels.indexOf(example.label));
        if (!alertAgrees) detail += " · alert differs";
      } else if (score !== undefined && threshold !== undefined) {
        predicted = score >= threshold ? "Yes" : "No";
        detail = " · " + Number((score * 100).toFixed(2)) + "%";
      }
    }
    return {
      ...example,
      score: partial ? undefined : score,
      prediction: predicted ? predicted + detail : "Unverified",
      verified: predicted !== undefined,
      correct: predicted === example.label && alertAgrees,
    };
  });
  return {
    question: definition.question,
    threshold,
    results,
    correct: results.filter((r) => r.correct).length,
  };
}

export function tuningApi(accessToken: string, signal: AbortSignal) {
  return {
    write: (definition: Definition, examples: Example[], previous?: Judged[]) =>
      apiClient.post<{ question: string }>("/lens/admin/signals/tune/question", {
        accessToken,
        signal,
        body: {
          definition,
          examples: examples.map((e, i) => ({ ...e, prediction: previous?.[i]?.prediction })),
        },
      }),
    score: (definition: Definition, example: Example) =>
      apiClient.post<Observation>("/lens/admin/signals/tune/score", {
        accessToken,
        signal,
        body: { definition, trace_id: example.trace_id, trace_ref: example.trace_ref, sample: example.sample },
      }),
  };
}

export async function runTuning(
  api: ReturnType<typeof tuningApi>,
  definition: Definition,
  examples: Example[],
  threshold: number,
  signal: AbortSignal,
  progress: (message: string) => void,
  fresh = false,
) {
  let best: Candidate | undefined;
  let previous: Candidate | undefined;
  for (let round = 1; round <= (fresh ? 1 : 3); round++) {
    signal.throwIfAborted();
    if (!fresh)
      progress(
        round === 1 ? "Writing the signal question…" : `Refining the question · attempt ${round} of 3`,
      );
    const proposal = fresh
      ? definition
      : await api.write(
          { ...definition, question: previous?.question ?? definition.question },
          examples,
          previous?.results,
        );
    const candidate = { ...definition, question: proposal.question };
    const observations: Observation[] = [];
    for (let i = 0; i < examples.length; i += 3) {
      signal.throwIfAborted();
      progress(`Checking traces · ${i} of ${examples.length}${fresh ? "" : " · attempt " + round + " of 3"}`);
      const batch = await Promise.all(
        examples.slice(i, i + 3).map(async (e) => {
          try {
            return await api.score(candidate, e);
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof ApiError && error.status === 429) throw error;
            return { partial: true };
          }
        }),
      );
      observations.push(...batch);
    }
    previous = evaluate(candidate, examples, observations, threshold, fresh);
    if (!previous.results.some((row) => row.verified)) {
      if (best) return best;
      throw new Error("The judge could not score these traces. Your labels are kept. Try tuning again.");
    }
    if (
      !best ||
      previous.correct > best.correct ||
      (previous.correct === best.correct &&
        previous.results.filter((r) => r.verified).length > best.results.filter((r) => r.verified).length)
    )
      best = previous;
    if (previous.correct === examples.length) break;
  }
  if (!best) throw new Error("No question was evaluated.");
  return best;
}
