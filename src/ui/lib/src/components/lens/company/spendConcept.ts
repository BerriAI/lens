export const conceptScopes = [
  "company",
  "engineering",
  "platform",
  "maya",
] as const;
export type ConceptScope = (typeof conceptScopes)[number];
export const workKinds = [
  "Coding",
  "Incident debugging",
  "Support investigation",
  "Design & docs",
  "Unclassified",
] as const;
export type WorkKind = (typeof workKinds)[number];
export const opportunityKinds = ["cache", "retry", "model"] as const;
export type OpportunityKind = (typeof opportunityKinds)[number];

export const people = [
  { name: "Maya Chen", team: "Platform", org: "Engineering" },
  { name: "Alex Morgan", team: "Platform", org: "Engineering" },
  { name: "Sam Rivera", team: "Product engineering", org: "Engineering" },
  { name: "Jordan Lee", team: "Product engineering", org: "Engineering" },
  { name: "Casey Park", team: "Infrastructure", org: "Engineering" },
  { name: "Taylor Reed", team: "Infrastructure", org: "Engineering" },
  {
    name: "Jamie Ellis",
    team: "Customer engineering",
    org: "Customer success",
  },
  { name: "Robin Shaw", team: "Customer engineering", org: "Customer success" },
] as const;

export const workColors: Record<WorkKind, string> = {
  Coding: "#628567",
  "Incident debugging": "#8e91a1",
  "Support investigation": "#c8a675",
  "Design & docs": "#8badb7",
  Unclassified: "#d4d7cf",
};

const titles: Record<WorkKind, string> = {
  Coding: "Implement session search pagination",
  "Incident debugging": "Investigate elevated worker latency",
  "Support investigation": "Reproduce a customer export failure",
  "Design & docs": "Draft the event pipeline design",
  Unclassified: "Session without enough task context",
};

export const opportunities: Record<
  OpportunityKind,
  {
    title: string;
    detail: string;
    action: string;
    evidence: string;
    ratio: number;
  }
> = {
  cache: {
    title: "Cache repeated instructions",
    detail:
      "The same project instructions are sent repeatedly without a cache hit",
    action:
      "Review prompt caching for recurring instruction prefixes in LiteLLM. Check provider support and cache eligibility before enabling",
    evidence:
      "The same instruction prefix appears in 8 requests with no cache-read tokens",
    ratio: 0.28,
  },
  retry: {
    title: "Stop repeated failure loops",
    detail:
      "Sessions keep retrying the same failed tool call without new context",
    action:
      "Review retry limits and tool-error handling. Add a stop condition after repeated identical failures",
    evidence:
      "The same tool error repeats 6 times before the session changes approach",
    ratio: 0.18,
  },
  model: {
    title: "Use a smaller model for routine work",
    detail:
      "Bounded edits and summaries run on the same model as complex investigations",
    action:
      "Replay a sample on a smaller model, compare quality, then configure routing in LiteLLM if the evaluation passes",
    evidence: "A bounded formatting task uses a high-cost model for every step",
    ratio: 0.35,
  },
};

export type ConceptSession = {
  id: string;
  day: number;
  user: string;
  team: string;
  org: string;
  work: WorkKind;
  title: string;
  project: string;
  cents: number;
  opportunity: OpportunityKind | null;
  savingsCents: number;
};

export const conceptSessions: readonly ConceptSession[] = people.flatMap(
  (person, p) =>
    Array.from({ length: 30 }, (_, d) => {
      const bucket = (d * 7 + p * 11) % 25;
      const work =
        workKinds[
          bucket < 12
            ? 0
            : bucket < 19
              ? 1
              : bucket < 22
                ? 2
                : bucket < 24
                  ? 3
                  : 4
        ];
      const opportunity =
        (d + p) % 4 === 0 ? opportunityKinds[(d + p * 2) % 3] : null;
      const cents = 7500 + ((d * 137 + p * 419) % 19000);
      return {
        id: `sample-${p + 1}-${d + 1}`,
        day: d + 1,
        user: person.name,
        team: person.team,
        org: person.org,
        work,
        title: titles[work],
        project: p < 4 ? "Developer platform" : "Event pipeline",
        cents,
        opportunity,
        savingsCents: opportunity
          ? Math.round(cents * opportunities[opportunity].ratio)
          : 0,
      };
    }),
);

export function selectConceptSessions(
  scope: ConceptScope,
  days: number,
): readonly ConceptSession[] {
  return conceptSessions.filter(
    (s) =>
      s.day > 30 - days &&
      (scope !== "engineering" || s.org === "Engineering") &&
      (scope !== "platform" || s.team === "Platform") &&
      (scope !== "maya" || s.user === "Maya Chen"),
  );
}

export function summarizeConcept(sessions: readonly ConceptSession[]) {
  const cents = sessions.reduce((sum, s) => sum + s.cents, 0);
  const savingsCents = sessions.reduce((sum, s) => sum + s.savingsCents, 0);
  const classifiedCents = sessions
    .filter((s) => s.work !== "Unclassified")
    .reduce((sum, s) => sum + s.cents, 0);
  const work = workKinds.map((kind) => ({
    kind,
    cents: sessions
      .filter((s) => s.work === kind)
      .reduce((sum, s) => sum + s.cents, 0),
    sessions: sessions.filter((s) => s.work === kind).length,
  }));
  return {
    cents,
    savingsCents,
    classifiedCents,
    work,
    users: new Set(sessions.map((s) => s.user)).size,
  };
}

export const conceptMoney = (cents: number) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(cents / 100);
export const conceptPercent = (part: number, total: number) =>
  `${total ? Math.round((part / total) * 100) : 0}%`;
