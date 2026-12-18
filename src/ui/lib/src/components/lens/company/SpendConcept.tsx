"use client";

import { useState } from "react";
import {
  parseAsNumberLiteral,
  parseAsStringLiteral,
  useQueryStates,
} from "nuqs";
import {
  ArrowDownToLine,
  ArrowUpRight,
  ChevronRight,
  Code2,
  FileText,
  Layers3,
  Link2,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/tabs";
import {
  conceptMoney as money,
  conceptPercent as percent,
  conceptScopes,
  opportunities,
  opportunityKinds,
  selectConceptSessions,
  summarizeConcept,
  workColors,
  workKinds,
  type ConceptScope,
  type WorkKind,
} from "./spendConcept";
import "./spendConcept.css";

const scopeLabels: Record<ConceptScope, string> = {
  company: "Company · All teams",
  engineering: "Org · Engineering",
  platform: "Team · Platform",
  maya: "Individual · Maya Chen",
};
const parsers = {
  insight_scope: parseAsStringLiteral(conceptScopes).withDefault("company"),
  insight_days: parseAsNumberLiteral([7, 30] as const).withDefault(30),
  insight_view: parseAsStringLiteral([
    "spend",
    "savings",
    "outcomes",
  ] as const).withDefault("spend"),
  insight_evidence: parseAsStringLiteral([
    ...workKinds,
    ...opportunityKinds,
    "handoff",
  ] as const),
};

export function SpendConcept({ exit }: { exit: () => void }) {
  const [state, setState] = useQueryStates(parsers);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const sessions = selectConceptSessions(
    state.insight_scope,
    state.insight_days,
  );
  const summary = summarizeConcept(sessions);
  const nonCoding = summary.work
    .filter((w) => w.kind !== "Coding" && w.kind !== "Unclassified")
    .reduce((sum, w) => sum + w.cents, 0);
  const ranked = opportunityKinds
    .map((key) => ({
      key,
      ...opportunities[key],
      sessions: sessions.filter((s) => s.opportunity === key),
      cents: sessions
        .filter((s) => s.opportunity === key)
        .reduce((sum, s) => sum + s.savingsCents, 0),
    }))
    .filter((r) => r.sessions.length > 0)
    .sort((a, b) => b.cents - a.cents);
  const evidence = state.insight_evidence;
  const opportunity = ranked.find((r) => r.key === evidence);
  const matching = sessions.filter(
    (s) => s.work === evidence || s.opportunity === evidence,
  );
  const chooseScope = (scope: ConceptScope) =>
    void setState({ insight_scope: scope, insight_evidence: null });
  const openEvidence = (value: NonNullable<typeof evidence>) => {
    setCopied(false);
    setCopyFailed(false);
    void setState({ insight_evidence: value });
  };
  const report = `${scopeLabels[state.insight_scope]}\nSample data, not a live analysis\n${state.insight_days} days ending Dec 17, 2026\nSpend: ${money(summary.cents)}\nEstimated savings: ${money(summary.savingsCents)} (illustrative assumptions, not guaranteed)\n\n${summary.work.map((w) => `${w.kind}: ${money(w.cents)} (${percent(w.cents, summary.cents)})`).join("\n")}\n\n${ranked.map((r) => `${r.title}: ${money(r.cents)} estimated savings. ${r.action}`).join("\n")}\n\nOutcomes not connected. Spend is not evidence of ROI`;
  const download = () => {
    const url = URL.createObjectURL(new Blob([report], { type: "text/plain" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "lens-spend-brief.txt";
    anchor.click();
    URL.revokeObjectURL(url);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(
        opportunity
          ? `${opportunity.title}\n${opportunity.action}\nSample estimate: ${money(opportunity.cents)}\n${window.location.href}`
          : `${report}\n\nReview: ${window.location.href}`,
      );
      setCopied(true);
    } catch {
      setCopied(false);
      setCopyFailed(true);
    }
  };
  return (
    <div className="spend-concept">
      <div className="spend-concept-notice">
        <span>Interactive concept · Sample data</span>
        <button onClick={exit}>
          Back to current overview <ArrowUpRight size={12} />
        </button>
      </div>
      <header className="spend-concept-heading">
        <div>
          <p className="spend-eyebrow">LENS / SPEND INTELLIGENCE</p>
          <h1>Understand your AI spend</h1>
          <p>What the work is. Where to save. What to invest in next.</p>
        </div>
        <Button variant="outline" size="sm" onClick={download}>
          <ArrowDownToLine /> Export brief
        </Button>
      </header>
      <div className="spend-concept-filters">
        <label>
          <Layers3 size={14} />
          <span className="sr-only">Insight scope</span>
          <select
            aria-label="Insight scope"
            value={state.insight_scope}
            onChange={(e) => chooseScope(e.target.value as ConceptScope)}
          >
            {conceptScopes.map((s) => (
              <option key={s} value={s}>
                {scopeLabels[s]}
              </option>
            ))}
          </select>
        </label>
        <div className="spend-scope-trail">
          <span>Company</span>
          <ChevronRight size={12} />
          <span>
            {state.insight_scope === "company" ? "All teams" : "Engineering"}
          </span>
          {state.insight_scope !== "company" &&
            state.insight_scope !== "engineering" && (
              <>
                <ChevronRight size={12} />
                <span>Platform</span>
              </>
            )}
          {state.insight_scope === "maya" && (
            <>
              <ChevronRight size={12} />
              <span>Maya Chen</span>
            </>
          )}
        </div>
        <select
          aria-label="Insight date range"
          value={state.insight_days}
          onChange={(e) =>
            void setState({
              insight_days: Number(e.target.value) as 7 | 30,
              insight_evidence: null,
            })
          }
        >
          <option value={30}>Nov 18 – Dec 17, 2026</option>
          <option value={7}>Dec 11 – Dec 17, 2026</option>
        </select>
      </div>
      <Tabs
        value={state.insight_view}
        onValueChange={(v) =>
          void setState({ insight_view: v as typeof state.insight_view })
        }
      >
        <TabsList
          variant="line"
          className="mb-4 border-b w-full justify-start rounded-none pb-2"
        >
          <TabsTrigger value="spend">Where spend goes</TabsTrigger>
          <TabsTrigger value="savings">
            Savings opportunities{" "}
            <span className="spend-count">{ranked.length}</span>
          </TabsTrigger>
          <TabsTrigger value="outcomes">
            Outcomes <span className="spend-count">Next</span>
          </TabsTrigger>
        </TabsList>
        <div className="spend-stat-strip" aria-label="Spend summary">
          <div>
            <span>Total AI spend</span>
            <strong>{money(summary.cents)}</strong>
            <small>
              {sessions.length} sessions · {summary.users}{" "}
              {summary.users === 1 ? "person" : "people"}
            </small>
          </div>
          <div>
            <span>Spent beyond coding</span>
            <strong>{percent(nonCoding, summary.cents)}</strong>
            <small>Incidents, support, and design work</small>
          </div>
          <div>
            <span>Potential savings</span>
            <strong>{money(summary.savingsCents)}</strong>
            <small>
              {percent(summary.savingsCents, summary.cents)} of spend ·
              estimates, not guarantees
            </small>
          </div>
          <div>
            <span>Spend classified</span>
            <strong>{percent(summary.classifiedCents, summary.cents)}</strong>
            <small>Remaining spend stays unclassified</small>
          </div>
        </div>
        <TabsContent value="spend" className="space-y-4">
          <div className="spend-main-grid">
            <section className="spend-panel">
              <div className="spend-panel-heading">
                <div>
                  <h2>What are we spending on?</h2>
                  <p>Daily spend by task, across all connected harnesses</p>
                </div>
                <span className="spend-caption">USD</span>
              </div>
              <figure
                className="spend-chart"
                aria-label="Daily AI spend by work type"
              >
                {Array.from({ length: state.insight_days }, (_, i) => {
                  const day = 31 - state.insight_days + i;
                  const daily = summarizeConcept(
                    sessions.filter((s) => s.day === day),
                  );
                  const max = Math.max(
                    ...Array.from({ length: state.insight_days }, (_, j) =>
                      sessions
                        .filter((s) => s.day === 31 - state.insight_days + j)
                        .reduce((sum, s) => sum + s.cents, 0),
                    ),
                  );
                  return (
                    <div
                      className="spend-chart-column"
                      key={day}
                      title={`Day ${i + 1}: ${money(daily.cents)}`}
                    >
                      <div
                        className="spend-chart-stack"
                        style={{
                          height: `${max ? (daily.cents / max) * 100 : 0}%`,
                        }}
                      >
                        {daily.work
                          .filter((w) => w.cents > 0)
                          .map((w) => (
                            <button
                              key={w.kind}
                              style={{
                                background: workColors[w.kind],
                                height: `${(w.cents / daily.cents) * 100}%`,
                              }}
                              aria-label={`Day ${i + 1}, ${w.kind}: ${money(w.cents)}`}
                              onClick={() => openEvidence(w.kind)}
                            />
                          ))}
                      </div>
                    </div>
                  );
                })}
                <figcaption>
                  <span>{state.insight_days === 30 ? "Nov 18" : "Dec 11"}</span>
                  <span>{state.insight_days === 30 ? "Dec 2" : "Dec 14"}</span>
                  <span>Dec 17</span>
                </figcaption>
              </figure>
              <div className="spend-work-list">
                {summary.work.map((w) => (
                  <button key={w.kind} onClick={() => openEvidence(w.kind)}>
                    <span
                      className="spend-dot"
                      style={{ background: workColors[w.kind] }}
                    />
                    <span>{w.kind}</span>
                    <span className="spend-work-track">
                      <span
                        style={{
                          width: percent(w.cents, summary.cents),
                          background: workColors[w.kind],
                        }}
                      />
                    </span>
                    <strong>{money(w.cents)}</strong>
                    <span className="spend-caption">
                      {percent(w.cents, summary.cents)}
                    </span>
                    <ChevronRight size={13} />
                  </button>
                ))}
              </div>
            </section>
            <aside className="spend-panel spend-interpretation">
              <Search size={17} />
              <p className="spend-eyebrow">THE STORY BEHIND THE SPEND</p>
              <h2>Code output only tells part of the story.</h2>
              <p>
                <strong>{percent(nonCoding, summary.cents)}</strong> of this
                spend went to work beyond coding. Comparing the whole AI bill to
                PR output misses that work.
              </p>
              <div className="spend-rule" />
              <h3>Bring the right evidence</h3>
              <p>
                For incident work, look at time to mitigation. For support, look
                at resolution time. Start with the task, then measure the
                outcome.
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void setState({ insight_view: "outcomes" })}
              >
                Map spend to outcomes <ArrowUpRight />
              </Button>
              <small>
                Task labels are inferred from session content. Inspect the
                sample sessions to see why.
              </small>
            </aside>
          </div>
          <div className="spend-support-grid">
            <section className="spend-panel">
              <div className="spend-panel-heading">
                <div>
                  <h2>Where to look next</h2>
                  <p>Drill into the same analysis at every level</p>
                </div>
              </div>
              <div className="spend-drill-list">
                {(state.insight_scope === "maya"
                  ? (["maya"] as const)
                  : state.insight_scope === "platform"
                    ? (["maya"] as const)
                    : state.insight_scope === "engineering"
                      ? (["platform"] as const)
                      : (["engineering", "platform"] as const)
                ).map((scope) => {
                  const scoped = summarizeConcept(
                    selectConceptSessions(scope, state.insight_days),
                  );
                  return (
                    <button
                      key={scope}
                      onClick={() =>
                        state.insight_scope === "maya"
                          ? openEvidence("handoff")
                          : chooseScope(scope)
                      }
                    >
                      <span className="spend-avatar">
                        {scope === "maya" ? "MC" : "EN"}
                      </span>
                      <span>
                        <strong>{scopeLabels[scope]}</strong>
                        <small>
                          {scoped.users}{" "}
                          {scoped.users === 1 ? "person" : "people"} ·{" "}
                          {scope === "maya"
                            ? "Review spend before increasing budget"
                            : "Task mix and savings"}
                        </small>
                      </span>
                      <strong>{money(scoped.cents)}</strong>
                      <ChevronRight size={14} />
                    </button>
                  );
                })}
              </div>
            </section>
            <section className="spend-panel">
              <div className="spend-panel-heading">
                <div>
                  <h2>Start with the largest opportunity</h2>
                  <p>Trace-backed recommendations, enforced in LiteLLM</p>
                </div>
              </div>
              <button
                className="spend-opportunity-preview"
                onClick={() => openEvidence(ranked[0].key)}
              >
                <span>
                  <SlidersHorizontal size={18} />
                  <strong>{ranked[0].title}</strong>
                  <small>
                    {ranked[0].sessions.length} sample sessions · validate
                    before applying
                  </small>
                </span>
                <span>
                  <strong>{money(ranked[0].cents)}</strong>
                  <small>estimated savings</small>
                </span>
                <ChevronRight size={14} />
              </button>
            </section>
          </div>
        </TabsContent>
        <TabsContent value="savings" className="space-y-4">
          <section className="spend-panel">
            <div className="spend-panel-heading">
              <div>
                <h2>Spend less on the same work</h2>
                <p>
                  Inspect the evidence, validate a change, then use the controls
                  already in LiteLLM
                </p>
              </div>
            </div>
            {ranked.map((r, i) => (
              <button
                className="spend-savings-row"
                key={r.key}
                onClick={() => openEvidence(r.key)}
              >
                <span className="spend-avatar">0{i + 1}</span>
                <span>
                  <strong>{r.title}</strong>
                  <small>{r.detail}</small>
                  <small>
                    {r.sessions.length} sample sessions ·{" "}
                    {new Set(r.sessions.map((s) => s.user)).size}{" "}
                    {new Set(r.sessions.map((s) => s.user)).size === 1
                      ? "person"
                      : "people"}
                  </small>
                </span>
                <span>
                  <strong>{money(r.cents)}</strong>
                  <small>potential savings</small>
                </span>
                <ChevronRight size={15} />
              </button>
            ))}
            <p className="spend-method">
              Illustrative estimates apply fixed reductions to flagged session
              spend: caching 28%, retries 18%, smaller models 35%. Each session
              belongs to one opportunity, so totals do not double count. These
              are design assumptions, not measured savings.
            </p>
          </section>
          <section className="spend-panel spend-budget">
            <div>
              <p className="spend-eyebrow">BUDGET DECISIONS, WITH CONTEXT</p>
              <h2>Know what someone is doing before you approve more.</h2>
              <p>
                A Slack budget request can link directly to this scoped
                analysis. Approval and enforcement stay in LiteLLM.
              </p>
            </div>
            <Button
              variant="outline"
              onClick={() => {
                chooseScope("maya");
                openEvidence("handoff");
              }}
            >
              Preview an individual review <ArrowUpRight />
            </Button>
          </section>
        </TabsContent>
        <TabsContent value="outcomes" className="space-y-4">
          <section className="spend-panel">
            <div className="spend-panel-heading">
              <div>
                <h2>Connect the work to the right outcome</h2>
                <p>
                  Next step · No outcome integrations are connected in this
                  concept
                </p>
              </div>
              <Link2 size={16} />
            </div>
            <div className="spend-outcome-table">
              <div className="spend-outcome-row spend-table-heading">
                <span>Work</span>
                <span>AI spend</span>
                <span>Measure alongside</span>
                <span>Evidence</span>
              </div>
              {summary.work
                .filter((w) => w.kind !== "Unclassified")
                .map((w) => (
                  <div className="spend-outcome-row" key={w.kind}>
                    <span>
                      <span
                        className="spend-dot"
                        style={{ background: workColors[w.kind] }}
                      />
                      {w.kind}
                    </span>
                    <strong>{money(w.cents)}</strong>
                    <span>
                      {
                        (
                          {
                            Coding: "Merged PRs · cycle time",
                            "Incident debugging":
                              "Time to mitigation · recurrence",
                            "Support investigation":
                              "Tickets resolved · resolution time",
                            "Design & docs": "Documents accepted · review time",
                          } as Partial<Record<WorkKind, string>>
                        )[w.kind]
                      }
                    </span>
                    <span className="spend-caption">Not connected</span>
                  </div>
                ))}
            </div>
            <p className="spend-method">
              Spend and activity are not ROI. Outcome attribution needs linked
              records and a comparison baseline. Even then, a correlation does
              not prove AI caused an improvement.
            </p>
          </section>
          <div className="spend-support-grid">
            <section className="spend-panel spend-connector">
              <Code2 size={20} />
              <h3>Source control</h3>
              <p>
                Match sessions to repos and merged PRs. Compare coding spend
                with delivery and quality, not lines of code alone.
              </p>
              <span>GitHub integration · Future</span>
            </section>
            <section className="spend-panel spend-connector">
              <FileText size={20} />
              <h3>Issues & incidents</h3>
              <p>
                Match support and debugging sessions to resolved tickets and
                incidents. Choose the metrics your team already trusts.
              </p>
              <span>Jira / incident integration · Future</span>
            </section>
          </div>
        </TabsContent>
      </Tabs>
      <footer className="spend-concept-footer">
        All names, sessions, classifications, and savings shown here are
        fictional. This concept does not change budgets or gateway
        configuration.
      </footer>
      <Dialog
        open={!!evidence}
        onOpenChange={(open) => {
          if (!open) void setState({ insight_evidence: null });
        }}
      >
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <p className="spend-eyebrow">SAMPLE SESSION EVIDENCE</p>
            <DialogTitle>
              {evidence === "handoff"
                ? `Budget review · ${scopeLabels[state.insight_scope]}`
                : (opportunity?.title ?? evidence)}
            </DialogTitle>
            <DialogDescription>
              {evidence === "handoff"
                ? "A budget request links to this context. This preview cannot approve or change a budget."
                : (opportunity?.detail ??
                  "Task inferred from the session’s intent and tool activity. These are fictional examples, not live traces.")}
            </DialogDescription>
          </DialogHeader>
          {evidence === "handoff" ? (
            <div className="space-y-4">
              <div className="spend-review-stats">
                <div>
                  <small>Recorded spend</small>
                  <strong>{money(summary.cents)}</strong>
                </div>
                <div>
                  <small>Potential savings</small>
                  <strong>{money(summary.savingsCents)}</strong>
                </div>
                <div>
                  <small>Sessions reviewed</small>
                  <strong>{sessions.length}</strong>
                </div>
              </div>
              <p className="text-sm text-muted-foreground">
                Review task mix and the flagged savings before deciding on a
                budget increase. No requested amount or approval recommendation
                is inferred from spend alone.
              </p>
              <Button variant="outline" onClick={() => void copy()}>
                {copied
                  ? "Review link copied"
                  : "Copy review context for Slack"}
              </Button>
            </div>
          ) : (
            <>
              <div className="spend-evidence-summary">
                <strong>{matching.length} matching sample sessions</strong>
                <span>
                  {money(matching.reduce((sum, s) => sum + s.cents, 0))}{" "}
                  recorded spend
                </span>
              </div>
              <div className="spend-evidence-list">
                {matching.slice(0, 6).map((s) => (
                  <details key={s.id}>
                    <summary>
                      <span>
                        <strong>{s.title}</strong>
                        <small>
                          {s.user} · {s.team} · {s.project}
                        </small>
                      </span>
                      <strong>{money(s.cents)}</strong>
                      <ChevronRight size={13} />
                    </summary>
                    <p>
                      {opportunity
                        ? opportunity.evidence
                        : `Classified as ${s.work}: the sample session’s stated goal is to ${s.title.toLowerCase()}.`}
                    </p>
                    <p>
                      Sample session {s.id}. Classification is illustrative and
                      can be wrong.
                    </p>
                  </details>
                ))}
              </div>
              {matching.length > 6 && (
                <p className="text-xs text-muted-foreground">
                  Showing 6 of {matching.length} matching sample sessions
                </p>
              )}
              {opportunity && (
                <div className="spend-handoff">
                  <h3>Next action in LiteLLM</h3>
                  <p>{opportunity.action}</p>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void copy()}
                  >
                    {copied
                      ? "Handoff copied"
                      : "Copy recommendation & evidence link"}
                  </Button>
                  <small>No settings are applied by this concept.</small>
                </div>
              )}
            </>
          )}
          {copyFailed && (
            <p role="status" className="text-xs text-muted-foreground">
              Clipboard access was blocked. Close this panel and use Export
              brief to download the context instead.
            </p>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
