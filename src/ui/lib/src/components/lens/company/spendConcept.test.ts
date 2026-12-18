import { describe, expect, it } from "vitest";
import {
  conceptScopes,
  conceptSessions,
  opportunityKinds,
  selectConceptSessions,
  summarizeConcept,
} from "./spendConcept";

describe("spend concept aggregation", () => {
  it("keeps work shares and non-overlapping savings reconciled at every scope and range", () => {
    for (const scope of conceptScopes) {
      for (const days of [7, 30]) {
        const selected = selectConceptSessions(scope, days);
        const summary = summarizeConcept(selected);
        expect(summary.cents).toBe(
          selected.reduce((sum, s) => sum + s.cents, 0),
        );
        expect(summary.work.reduce((sum, w) => sum + w.cents, 0)).toBe(
          summary.cents,
        );
        expect(summary.work.reduce((sum, w) => sum + w.sessions, 0)).toBe(
          selected.length,
        );
        expect(
          summary.classifiedCents +
            summary.work
              .filter((w) => w.kind === "Unclassified")
              .reduce((sum, w) => sum + w.cents, 0),
        ).toBe(summary.cents);
        expect(
          opportunityKinds
            .flatMap((kind) => selected.filter((s) => s.opportunity === kind))
            .reduce((sum, s) => sum + s.savingsCents, 0),
        ).toBe(summary.savingsCents);
        expect(summary.savingsCents).toBeLessThan(summary.cents);
      }
    }
  });

  it("narrows company to org, team, and individual without mixing unrelated sessions", () => {
    const org = selectConceptSessions("engineering", 30);
    const team = selectConceptSessions("platform", 30);
    const individual = selectConceptSessions("maya", 7);
    expect(org).toEqual(conceptSessions.filter((s) => s.org === "Engineering"));
    expect(team).toEqual(org.filter((s) => s.team === "Platform"));
    expect(individual).toEqual(
      team.filter((s) => s.user === "Maya Chen" && s.day > 23),
    );
    expect(summarizeConcept(individual).cents).toBeLessThan(
      summarizeConcept(team).cents,
    );
    expect(summarizeConcept(team).cents).toBeLessThan(
      summarizeConcept(org).cents,
    );
  });

  it("does not manufacture classified spend or savings for an empty selection", () => {
    expect(summarizeConcept([])).toMatchObject({
      cents: 0,
      savingsCents: 0,
      classifiedCents: 0,
      users: 0,
    });
  });
});
