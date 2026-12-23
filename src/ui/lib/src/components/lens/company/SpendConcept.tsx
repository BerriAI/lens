"use client";

import { useState, type ReactNode } from "react";
import {
  ArrowDownToLine,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  FileText,
  Fingerprint,
  GitPullRequest,
  Lightbulb,
  MessageSquare,
  Play,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import {
  createSerializer,
  parseAsNumberLiteral,
  parseAsStringLiteral,
  useQueryStates,
} from "nuqs";
import { Button } from "../../ui/button";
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
  type ConceptSession,
  type WorkKind,
} from "./spendConcept";
import {
  harnessLabel,
  liveMoney,
  livePercent,
  useLiveOutcomes,
  type LiveOutcomes,
} from "./liveOutcomes";
import "./spendConcept.css";

const versions = ["v1", "v2", "v3", "10x"] as const;
const editions = {
  v1: {
    name: "Explain",
    title: "Know where the money went.",
    subtitle:
      "The smallest useful product: one spend brief, with the evidence underneath.",
    role: "Engineer, manager or finance lead",
    steps: ["Understand the spend", "Inspect the waste", "Act on the evidence"],
    job: "I want to know what people are using AI for, without reading their session logs.",
    boundary:
      "No ROI integrations. No budgets to configure. Just task mix, savings and the sessions behind them.",
    next: "Add decision context when someone asks for more budget.",
  },
  v2: {
    name: "Decide",
    title: "Make the budget call informed.",
    subtitle:
      "The same brief, opened at the moment a manager needs to make a decision.",
    role: "Manager reviewing a budget request",
    steps: [
      "Receive a request",
      "Understand the person’s work",
      "Prepare a decision",
    ],
    job: "Should I give this person more budget, or is there waste they could fix first?",
    boundary:
      "Lens supplies the context. The existing approval workflow and enforcement stay in LiteLLM.",
    next: "Add outcome evidence when the question becomes whether the work is worth it.",
  },
  v3: {
    name: "Prove",
    title: "Put spend beside the work it moved.",
    subtitle:
      "Connect only the outcome sources that matter. Compare each kind of work to its own baseline.",
    role: "Team lead making an investment case",
    steps: [
      "Link outcome sources",
      "Compare like with like",
      "Make an investment case",
    ],
    job: "Our AI bill grew, but code output is flat. What other work did that money support?",
    boundary:
      "Linked records and a comparison period are evidence, not proof that AI caused an improvement.",
    next: "Turn a report people pull into a brief that finds the next useful decision.",
  },
  "10x": {
    name: "Anticipate",
    title: "Less dashboard. Better decisions.",
    subtitle:
      "A weekly brief that notices what changed, tests a better approach, and brings you a decision.",
    role: "Leader who should not need to check a dashboard",
    steps: [
      "Read the weekly brief",
      "Inspect a small experiment",
      "Review a reversible rollout",
    ],
    job: "Tell me what changed, what we can improve, and what you need me to decide.",
    boundary:
      "Experiments need quality checks. Rollouts need approval, limits and a rollback. LiteLLM still enforces.",
    next: "The destination: an evidence-backed decision, not another notification to investigate.",
  },
} as const;
const scopeLabels: Record<ConceptScope, string> = {
  company: "Whole company",
  engineering: "Engineering org",
  platform: "Platform team",
  maya: "Maya Chen",
};
const parsers = {
  journey: parseAsStringLiteral(versions).withDefault("v1"),
  step: parseAsNumberLiteral([0, 1, 2] as const).withDefault(0),
  insight_scope: parseAsStringLiteral(conceptScopes).withDefault("company"),
  insight_days: parseAsNumberLiteral([7, 30] as const).withDefault(30),
  finding: parseAsStringLiteral([...workKinds, ...opportunityKinds] as const),
  decision: parseAsStringLiteral(["approve", "discuss"] as const).withDefault(
    "approve",
  ),
};
const urlKeys = { finding: "insight_finding", decision: "insight_decision" };
const serialize = createSerializer(parsers, { urlKeys });

function Label({ children }: { children: ReactNode }) {
  return <p className="jr-label">{children}</p>;
}
function Action({
  children,
  onClick,
  secondary = false,
}: {
  children: ReactNode;
  onClick: () => void;
  secondary?: boolean;
}) {
  return (
    <Button
      className={secondary ? "jr-secondary" : "jr-primary"}
      variant={secondary ? "outline" : "default"}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}
function Mix({
  sessions,
  inspect,
}: {
  sessions: readonly ConceptSession[];
  inspect?: (work: WorkKind) => void;
}) {
  const summary = summarizeConcept(sessions);
  return (
    <section className="jr-mix" aria-label="Task spend breakdown">
      <div className="jr-stack" aria-label="Spend distribution">
        {summary.work.map((w) => (
          <span
            key={w.kind}
            style={{
              width: `${summary.cents ? (w.cents / summary.cents) * 100 : 0}%`,
              background: workColors[w.kind],
            }}
            title={`${w.kind}: ${money(w.cents)}`}
          />
        ))}
      </div>
      {summary.work.map((w) => (
        <button
          key={w.kind}
          className="jr-work-row"
          disabled={!inspect}
          onClick={() => inspect?.(w.kind)}
        >
          <i style={{ background: workColors[w.kind] }} />
          <span>{w.kind}</span>
          <strong>{money(w.cents)}</strong>
          <span>{percent(w.cents, summary.cents)}</span>
          {inspect && <ChevronRight size={14} />}
        </button>
      ))}
    </section>
  );
}

function LivePrOutcomes({ live }: { live: LiveOutcomes }) {
  const t = live.totals;
  return (
    <section className="jr-live" aria-label="Live PR outcomes from LiteLLM">
      <Label>Live from LiteLLM / last {live.days} days</Label>
      <div className="jr-live-tiles">
        <div>
          <small>Agent spend linked to a PR</small>
          <strong>{livePercent(t.linked_spend, t.spend)}</strong>
          <span>
            {liveMoney(t.linked_spend)} of {liveMoney(t.spend)}
          </span>
        </div>
        <div>
          <small>Merged PRs</small>
          <strong>{t.merged_prs}</strong>
          <span>
            {t.prs} PRs from {t.sessions} sessions
          </span>
        </div>
        <div>
          <small>Cost per merged PR</small>
          <strong>{liveMoney(t.cost_per_merged_pr)}</strong>
          <span>linked spend / merged PRs</span>
        </div>
      </div>
      <div className="jr-outcomes">
        <table>
          <caption>
            Each session links to the PR whose head is a branch it pushed
          </caption>
          <thead>
            <tr>
              <th>Pull request</th>
              <th>Agents</th>
              <th>Sessions</th>
              <th>AI spend</th>
            </tr>
          </thead>
          <tbody>
            {live.prs.slice(0, 8).map((pr) => (
              <tr key={pr.pr}>
                <th>
                  {pr.title}
                  <small>
                    {pr.pr} / {pr.state}
                    {pr.tickets.length ? ` / ${pr.tickets.join(", ")}` : ""}
                  </small>
                </th>
                <td>{pr.harnesses.map(harnessLabel).join(", ")}</td>
                <td>{pr.sessions}</td>
                <td>{liveMoney(pr.spend)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {live.unlinked_sessions.length > 0 && (
        <p className="jr-fine">
          {live.unlinked_sessions.length} session
          {live.unlinked_sessions.length === 1 ? "" : "s"} ({liveMoney(t.unlinked_spend)})
          pushed no branch with a PR yet. A PR opened later links them on the
          next sync.
        </p>
      )}
    </section>
  );
}

export function SpendConcept({ exit }: { exit?: () => void }) {
  const [state, setState] = useQueryStates(parsers, {
    history: "push",
    urlKeys,
  });
  const [feedback, setFeedback] = useState("");
  const decision =
    state.decision === "approve"
      ? "Approve the additional $200"
      : "Discuss the savings opportunities first";
  const edition = editions[state.journey];
  const scope =
    state.journey === "v2"
      ? "maya"
      : state.journey === "v1"
        ? state.insight_scope
        : "engineering";
  const days = state.journey === "v1" ? state.insight_days : 30;
  const sessions = selectConceptSessions(scope, days);
  const liveQuery = useLiveOutcomes(30, state.journey === "v3");
  const live: LiveOutcomes | null =
    liveQuery.data && liveQuery.data.totals.sessions > 0 ? liveQuery.data : null;
  const summary = summarizeConcept(sessions);
  const beyondCoding = summary.work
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
  const selectedOpportunity = ranked.find((r) => r.key === state.finding);
  const evidence = sessions.filter(
    (s) => s.work === state.finding || s.opportunity === state.finding,
  );
  const report = `Lens concept: ${state.journey.toUpperCase()} / ${edition.steps[state.step]}\nFictional sample data. Nothing is applied.\n${scopeLabels[scope]} / ${days} days ending Dec 17, 2026\nSpend: ${money(summary.cents)}\n${summary.work.map((w) => `${w.kind}: ${money(w.cents)} (${percent(w.cents, summary.cents)})`).join("\n")}\nEstimated savings: ${money(summary.savingsCents)}. Illustrative assumptions, not guaranteed.\n${ranked.map((r) => `${r.title}: ${money(r.cents)}. ${r.action}`).join("\n")}\n${state.journey === "v2" ? `Draft budget decision: ${decision}. Request: additional $200. Savings alone do not determine approval.` : ""}\n${state.journey === "v3" ? "Example linked outcomes: 42 vs 36 merged PRs; incident mitigation 46 vs 63 minutes; support resolution 7 vs 11 hours. These are fictional comparisons, not causal ROI." : ""}\n${state.journey === "10x" ? "Example caching replay: $100 baseline vs $72 candidate; 92/100 accepted outputs in each arm. No replay was actually run. Proposed rollout: 10% of Platform traffic, stop if quality drops >1 percentage point, manual rollback available. No rollout applied." : ""}`;
  const move = (step: 0 | 1 | 2) => {
    setFeedback("");
    void setState({ step, finding: null });
  };
  const chooseVersion = (journey: typeof state.journey) => {
    setFeedback("");
    void setState({ journey, step: 0, finding: null });
  };
  const inspect = (finding: NonNullable<typeof state.finding>) => {
    setFeedback("");
    void setState({ finding });
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([report], { type: "text/plain" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `lens-${state.journey}-brief.txt`;
    anchor.click();
    URL.revokeObjectURL(url);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(
        `${report}\n\nReview: ${serialize(window.location.href, state)}`,
      );
      setFeedback("Brief copied. No approval or gateway change was applied.");
    } catch {
      setFeedback("Clipboard access was blocked. Use Download brief instead.");
    }
  };
  const evidencePanel = state.finding && (
    <section className="jr-evidence" aria-label="Session evidence">
      <div className="jr-section-head">
        <div>
          <Label>Under the surface</Label>
          <h3>{selectedOpportunity?.title ?? state.finding}</h3>
        </div>
        <button
          aria-label="Close session evidence"
          onClick={() => void setState({ finding: null })}
        >
          Close
        </button>
      </div>
      <p>
        {evidence.length} matching sample sessions ·{" "}
        {money(evidence.reduce((sum, s) => sum + s.cents, 0))} recorded spend
      </p>
      {evidence.slice(0, 3).map((s) => (
        <details key={s.id}>
          <summary>
            <Terminal size={14} />
            <span>
              {s.title}
              <small>
                {s.user} / {s.team} / {s.project}
              </small>
            </span>
            <strong>{money(s.cents)}</strong>
          </summary>
          <p>
            {selectedOpportunity
              ? selectedOpportunity.evidence
              : `The stated session goal suggests ${s.work.toLowerCase()}. The classification is illustrative and can be wrong.`}
          </p>
          <code>{s.id}</code>
        </details>
      ))}
      {evidence.length > 3 && (
        <small>Showing 3 of {evidence.length} matching sample sessions</small>
      )}
      <p className="jr-fine">
        These are fictional session examples, not live traces. Recommendations
        need validation before use.
      </p>
    </section>
  );
  const next = (label: string) => (
    <Action onClick={() => move((state.step + 1) as 1 | 2)}>
      {label}
      <ArrowRight size={15} />
    </Action>
  );
  const briefActions = (
    <div className="jr-actions">
      <Action onClick={() => void copy()}>
        <Copy size={14} />
        Copy{" "}
        {state.journey === "v2"
          ? "decision context"
          : state.journey === "10x"
            ? "rollout brief"
            : "brief"}
      </Action>
      <Action onClick={download} secondary>
        <ArrowDownToLine size={14} />
        Download brief
      </Action>
    </div>
  );
  return (
    <div className="lens-journey">
      <header className="jr-top">
        <button
          onClick={() => chooseVersion("v1")}
          className="jr-brand"
          aria-label="Lens, return to V1"
        >
          <span className="jr-mark">
            <Fingerprint size={20} />
          </span>
          lens<span className="jr-brand-note">/ a product exploration</span>
        </button>
        <span className="jr-demo">Interactive prototype · Fictional data</span>
        {exit && (
          <button className="jr-exit" onClick={exit}>
            Exit concept <ArrowUpRight size={13} />
          </button>
        )}
      </header>
      <nav className="jr-versions" aria-label="Product version">
        {versions.map((v, i) => (
          <button
            key={v}
            aria-label={`${v === "10x" ? "10×" : v.toUpperCase()}: ${editions[v].name}`}
            aria-pressed={state.journey === v}
            onClick={() => chooseVersion(v)}
          >
            <span>{v === "10x" ? "10×" : v.toUpperCase()}</span>
            <strong>{editions[v].name}</strong>
            <small>
              {
                [
                  "The useful minimum",
                  "At the decision",
                  "With outcome evidence",
                  "The destination",
                ][i]
              }
            </small>
          </button>
        ))}
      </nav>
      <div className="jr-intro">
        <Label>
          {state.journey === "10x"
            ? "The 10× experience"
            : `Iteration ${versions.indexOf(state.journey) + 1} / ${state.journey.toUpperCase()}`}
        </Label>
        <h1>{edition.title}</h1>
        <p>{edition.subtitle}</p>
      </div>
      <div className="jr-layout">
        <main
          className="jr-product"
          aria-label={`${state.journey.toUpperCase()} product prototype`}
        >
          <div className="jr-product-top">
            <span>
              <span className="jr-live-dot" />
              {state.journey === "v2"
                ? "Budget context"
                : state.journey === "v3"
                  ? "Investment brief"
                  : state.journey === "10x"
                    ? "Your Monday brief"
                    : "Your spend brief"}
            </span>
            <span>{days === 7 ? "Dec 11–17" : "Nov 18 – Dec 17"}, 2026</span>
          </div>
          {state.journey === "v1" && (
            <>
              <div className="jr-scope">
                <select
                  aria-label="Insight scope"
                  value={scope}
                  onChange={(e) => {
                    setFeedback("");
                    void setState({
                      insight_scope: e.target.value as ConceptScope,
                      finding: null,
                    });
                  }}
                >
                  {conceptScopes.map((s) => (
                    <option key={s} value={s}>
                      {scopeLabels[s]}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Insight date range"
                  value={days}
                  onChange={(e) =>
                    void setState({
                      insight_days: Number(e.target.value) as 7 | 30,
                      finding: null,
                    })
                  }
                >
                  <option value={30}>Last 30 days</option>
                  <option value={7}>Last 7 days</option>
                </select>
              </div>
              {state.step === 0 && (
                <>
                  <div className="jr-answer">
                    <Label>What did the money go toward?</Label>
                    <h2>
                      <em>{percent(beyondCoding, summary.cents)}</em> went to
                      work
                      <br />
                      beyond coding.
                    </h2>
                    <p>
                      Incident investigations, support and design work explain
                      part of the bill that PR counts miss.
                    </p>
                  </div>
                  <div className="jr-total">
                    <span>
                      {money(summary.cents)}
                      <small>Total AI spend</small>
                    </span>
                    <p>
                      {sessions.length} sessions · {summary.users}{" "}
                      {summary.users === 1 ? "person" : "people"}
                      <br />
                      {percent(summary.classifiedCents, summary.cents)} of spend
                      classified from session content
                    </p>
                  </div>
                  <Mix sessions={sessions} inspect={inspect} />
                  {evidencePanel}
                  <div className="jr-callout">
                    <Lightbulb size={19} />
                    <p>
                      <strong>
                        {money(summary.savingsCents)} in potential savings
                      </strong>
                      <span>
                        {ranked.length} patterns worth checking, with session
                        evidence
                      </span>
                    </p>
                    {next("Inspect savings")}
                  </div>
                </>
              )}
              {state.step === 1 && (
                <>
                  <div className="jr-answer">
                    <Label>How could we spend less?</Label>
                    <h2>
                      Start with the
                      <br />
                      <em>avoidable</em> spend.
                    </h2>
                    <p>
                      {money(summary.savingsCents)} in illustrative savings.
                      Inspect a pattern before deciding what to change.
                    </p>
                  </div>
                  <div className="jr-savings">
                    {ranked.map((r, i) => (
                      <button
                        key={r.key}
                        onClick={() => inspect(r.key)}
                        aria-expanded={state.finding === r.key}
                      >
                        <span className="jr-number">0{i + 1}</span>
                        <span>
                          <strong>{r.title}</strong>
                          <small>
                            {r.sessions.length} sample sessions · validate
                            before applying
                          </small>
                        </span>
                        <b>
                          {money(r.cents)}
                          <small>potential savings</small>
                        </b>
                        <ChevronRight size={15} />
                      </button>
                    ))}
                  </div>
                  {evidencePanel}
                  <div className="jr-bottom">
                    {next("Prepare an action brief")}
                    <small>Savings are estimates, not guarantees</small>
                  </div>
                </>
              )}
              {state.step === 2 && (
                <>
                  <div className="jr-answer">
                    <Label>From insight to action</Label>
                    <h2>
                      The evidence.
                      <br />
                      <em>Not another control panel.</em>
                    </h2>
                    <p>
                      Take a clear recommendation to the tools you already use.
                    </p>
                  </div>
                  <div className="jr-note">
                    <Label>Suggested next check</Label>
                    <h3>
                      {ranked[0]?.title ??
                        "No savings pattern in this selection"}
                    </h3>
                    <p>
                      {ranked[0]?.action ??
                        "Broaden the date range to inspect more sessions."}
                    </p>
                    <span className="jr-annotation">
                      Up to {money(ranked[0]?.cents ?? 0)} in sample savings ·
                      quality check required
                    </span>
                  </div>
                  {briefActions}
                  <div className="jr-principle">
                    <ShieldCheck size={17} />
                    <p>
                      Lens explains. LiteLLM enforces.
                      <small>No settings or budgets are changed here.</small>
                    </p>
                  </div>
                </>
              )}
            </>
          )}
          {state.journey === "v2" && (
            <>
              {state.step === 0 && (
                <>
                  <div className="jr-answer">
                    <Label>A decision, in context</Label>
                    <h2>
                      A budget request
                      <br />
                      shouldn’t mean
                      <br />
                      <em>reading 30 logs.</em>
                    </h2>
                  </div>
                  <article className="jr-request">
                    <div className="jr-avatar">MC</div>
                    <div>
                      <strong>Maya Chen</strong>
                      <small>Platform team / Engineering</small>
                    </div>
                    <span className="jr-request-amount">
                      +$200<small>requested</small>
                    </span>
                    <blockquote>
                      “I’m investigating the worker latency issue and expect to
                      need more AI budget this month.”
                    </blockquote>
                    <p>
                      Illustrative request from your existing approval workflow
                    </p>
                  </article>
                  <div className="jr-bottom">
                    {next("Open Maya’s spend context")}
                    <small>No new approval inbox required</small>
                  </div>
                </>
              )}
              {state.step === 1 && (
                <>
                  <div className="jr-person">
                    <div className="jr-avatar">MC</div>
                    <div>
                      <Label>Maya Chen / Platform</Label>
                      <h2>
                        Understand the work
                        <br />
                        before the request.
                      </h2>
                    </div>
                  </div>
                  <div className="jr-mini-stats">
                    <div>
                      <strong>{money(summary.cents)}</strong>
                      <span>spent in the last 30 days</span>
                    </div>
                    <div>
                      <strong>{percent(beyondCoding, summary.cents)}</strong>
                      <span>beyond coding</span>
                    </div>
                    <div>
                      <strong>{money(summary.savingsCents)}</strong>
                      <span>potential savings</span>
                    </div>
                  </div>
                  <Mix sessions={sessions} inspect={inspect} />
                  {evidencePanel}
                  <div className="jr-note jr-note-compact">
                    <h3>Useful context, not an automatic verdict</h3>
                    <p>
                      Look at the work and inspect the savings opportunities.
                      Potential savings alone do not tell you whether to
                      approve.
                    </p>
                    <button
                      className="jr-text-action"
                      onClick={() => inspect(ranked[0]?.key ?? "cache")}
                    >
                      Inspect Maya’s largest savings pattern{" "}
                      <ArrowUpRight size={14} />
                    </button>
                  </div>
                  <div className="jr-bottom">
                    {next("Prepare the decision")}
                  </div>
                </>
              )}
              {state.step === 2 && (
                <>
                  <div className="jr-answer">
                    <Label>Your call, with the evidence attached</Label>
                    <h2>
                      Make a decision.
                      <br />
                      <em>Keep the context.</em>
                    </h2>
                    <p>
                      Draft a response for the existing LiteLLM approval
                      workflow. This prototype does not submit it.
                    </p>
                  </div>
                  <fieldset className="jr-decisions">
                    <legend>Draft response to Maya’s +$200 request</legend>
                    {[
                      "Approve the additional $200",
                      "Discuss the savings opportunities first",
                    ].map((d) => (
                      <label key={d}>
                        <input
                          type="radio"
                          name="budget-decision"
                          value={d}
                          checked={decision === d}
                          onChange={() => {
                            setFeedback("");
                            void setState({
                              decision:
                                d === "Approve the additional $200"
                                  ? "approve"
                                  : "discuss",
                            });
                          }}
                        />
                        <span>{d}</span>
                      </label>
                    ))}
                  </fieldset>
                  <div className="jr-note">
                    <Label>Context attached</Label>
                    <p>
                      {money(summary.cents)} spent across {sessions.length}{" "}
                      sessions. {percent(beyondCoding, summary.cents)} went to
                      non-coding work. {money(summary.savingsCents)} in
                      potential savings requires validation.
                    </p>
                  </div>
                  {briefActions}
                  <p className="jr-fine">
                    Draft only. No approval is submitted and no budget is
                    changed.
                  </p>
                </>
              )}
            </>
          )}
          {state.journey === "v3" && (
            <>
              {state.step === 0 && (
                <>
                  <div className="jr-answer">
                    <Label>Engineering / Work and outcomes</Label>
                    <h2>
                      Different work.
                      <br />
                      <em>Different measures of value.</em>
                    </h2>
                    <p>
                      Start with what the spend went toward, then bring the
                      right outcome records.
                    </p>
                  </div>
                  <div className="jr-connections">
                    <div>
                      <GitPullRequest size={19} />
                      <span>
                        <strong>Coding</strong>
                        <small>
                          {live
                            ? `LiteLLM gateway / ${live.totals.sessions} agent sessions linked by git push`
                            : "GitHub / Merged PRs and cycle time"}
                        </small>
                      </span>
                      <b className={live ? "jr-live-on" : undefined}>
                        {live
                          ? `Connected / ${live.totals.prs} PRs`
                          : "Not connected"}
                      </b>
                    </div>
                    <div>
                      <Terminal size={19} />
                      <span>
                        <strong>Incident debugging</strong>
                        <small>Incident system / Time to mitigation</small>
                      </span>
                      <b>Not connected</b>
                    </div>
                    <div>
                      <MessageSquare size={19} />
                      <span>
                        <strong>Support investigation</strong>
                        <small>Ticket system / Resolution time</small>
                      </span>
                      <b>Not connected</b>
                    </div>
                  </div>
                  <div className="jr-bottom">
                    {next(
                      live
                        ? "Show live PR outcomes"
                        : "Load example outcome records",
                    )}
                    <small>
                      {live
                        ? "Coding is live from the LiteLLM gateway. Incident and support stay simulated."
                        : "Simulated connection. No account access requested."}
                    </small>
                  </div>
                </>
              )}
              {state.step === 1 && (
                <>
                  <div className="jr-answer">
                    <Label>
                      Example linked records / Prior vs current 30 days
                    </Label>
                    <h2>
                      Compare the work.
                      <br />
                      <em>Not just the bill.</em>
                    </h2>
                    <p>
                      The same Engineering spend, paired with fictional outcome
                      records to show the future experience.
                    </p>
                  </div>
                  {live && <LivePrOutcomes live={live} />}
                  <div className="jr-outcomes">
                    <table>
                      <caption>
                        Illustrative outcome comparison, not live metrics
                      </caption>
                      <thead>
                        <tr>
                          <th>Work / AI spend</th>
                          <th>Prior period</th>
                          <th>Current period</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <th>
                            Coding
                            <small>
                              {money(
                                summary.work.find((w) => w.kind === "Coding")
                                  ?.cents ?? 0,
                              )}
                            </small>
                          </th>
                          <td>36 PRs</td>
                          <td>
                            42 PRs<small>merged</small>
                          </td>
                        </tr>
                        <tr>
                          <th>
                            Incident debugging
                            <small>
                              {money(
                                summary.work.find(
                                  (w) => w.kind === "Incident debugging",
                                )?.cents ?? 0,
                              )}
                            </small>
                          </th>
                          <td>63 min</td>
                          <td>
                            46 min<small>median mitigation</small>
                          </td>
                        </tr>
                        <tr>
                          <th>
                            Support investigation
                            <small>
                              {money(
                                summary.work.find(
                                  (w) => w.kind === "Support investigation",
                                )?.cents ?? 0,
                              )}
                            </small>
                          </th>
                          <td>11 hours</td>
                          <td>
                            7 hours<small>median resolution</small>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <p className="jr-fine">
                    Example records are fictional. Correlation does not prove AI
                    caused an improvement. Team size, workload and severity can
                    also change.
                  </p>
                  <div className="jr-bottom">
                    {next("Build the investment brief")}
                  </div>
                </>
              )}
              {state.step === 2 && (
                <>
                  <div className="jr-answer">
                    <Label>A better conversation with finance</Label>
                    <h2>
                      “The value isn’t
                      <br />
                      <em>only in the code.”</em>
                    </h2>
                  </div>
                  <div className="jr-letter">
                    <Label>Engineering / Investment brief</Label>
                    <p>
                      Of {money(summary.cents)} in AI spend,{" "}
                      <strong>
                        {percent(beyondCoding, summary.cents)} supported
                        non-coding work.
                      </strong>{" "}
                      Comparing the entire bill with PR output leaves that work
                      out.
                    </p>
                    <p>
                      In the example outcome records, median incident mitigation
                      moved from 63 to 46 minutes and support resolution from 11
                      to 7 hours.
                    </p>
                    <p>
                      These comparisons justify investigation, not a causal ROI
                      claim. Before raising spend, compare equivalent workloads
                      and validate the {money(summary.savingsCents)} in
                      potential savings.
                    </p>
                  </div>
                  {briefActions}
                </>
              )}
            </>
          )}
          {state.journey === "10x" && (
            <>
              {state.step === 0 && (
                <>
                  <div className="jr-answer">
                    <Label>Monday, 9:00 am / Engineering</Label>
                    <h2>
                      Three things changed.
                      <br />
                      <em>One needs your call.</em>
                    </h2>
                    <p>
                      A brief delivered where you work, with an evidence trail
                      when you need it.
                    </p>
                  </div>
                  <div className="jr-brief-item">
                    <span>01</span>
                    <div>
                      <h3>Your spend story changed</h3>
                      <p>
                        {percent(beyondCoding, summary.cents)} of this period’s
                        spend supported non-coding work. Bring incident and
                        support outcomes into the conversation.
                      </p>
                    </div>
                    <FileText size={17} />
                  </div>
                  <div className="jr-brief-item">
                    <span>02</span>
                    <div>
                      <h3>A caching experiment is ready to inspect</h3>
                      <p>
                        Compare cost and quality on a small replay before
                        changing real traffic.
                      </p>
                    </div>
                    <Play size={17} />
                  </div>
                  <div className="jr-brief-item">
                    <span>03</span>
                    <div>
                      <h3>Maya’s request has context attached</h3>
                      <p>
                        Her task mix, session evidence and savings patterns
                        travel with the decision.
                      </p>
                    </div>
                    <MessageSquare size={17} />
                  </div>
                  <div className="jr-bottom">
                    {next("Inspect the example experiment")}
                    <small>Future concept, not a scheduled notification</small>
                  </div>
                </>
              )}
              {state.step === 1 && (
                <>
                  <div className="jr-answer">
                    <Label>
                      Illustrative replay / 100 requests in each arm
                    </Label>
                    <h2>
                      Prove the saving
                      <br />
                      <em>before the switch.</em>
                    </h2>
                    <p>
                      Same tasks, same review criteria. Show the trade-off
                      instead of promising that cheaper is better.
                    </p>
                  </div>
                  <div className="jr-experiment">
                    <div>
                      <span>Baseline</span>
                      <strong>$100</strong>
                      <small>92 / 100 outputs accepted</small>
                    </div>
                    <ArrowRight size={23} />
                    <div>
                      <span>Prompt caching candidate</span>
                      <strong>$72</strong>
                      <small>92 / 100 outputs accepted</small>
                    </div>
                  </div>
                  <div className="jr-note">
                    <Label>Example result</Label>
                    <h3>28% lower cost. No observed quality drop.</h3>
                    <p>
                      A small replay is not a guarantee. Review the criteria,
                      rejected outputs and traffic coverage before a pilot.
                    </p>
                    <p className="jr-fine">
                      Fictional replay results. No experiment has actually been
                      run.
                    </p>
                  </div>
                  <div className="jr-bottom">
                    {next("Review a limited rollout")}
                  </div>
                </>
              )}
              {state.step === 2 && (
                <>
                  <div className="jr-answer">
                    <Label>Human approval / Reversible by design</Label>
                    <h2>
                      A small change.
                      <br />
                      <em>A clear way back.</em>
                    </h2>
                    <p>
                      Turn validated evidence into a bounded proposal for
                      LiteLLM, never a silent production change.
                    </p>
                  </div>
                  <div className="jr-rollout">
                    <div>
                      <span>Proposed change</span>
                      <strong>Enable eligible prompt caching</strong>
                    </div>
                    <div>
                      <span>Initial traffic</span>
                      <strong>10% of Platform traffic</strong>
                    </div>
                    <div>
                      <span>Quality stop</span>
                      <strong>Drop above 1 percentage point</strong>
                    </div>
                    <div>
                      <span>Fallback</span>
                      <strong>Return to previous settings</strong>
                    </div>
                    <div>
                      <span>Owner</span>
                      <strong>Team lead approves in LiteLLM</strong>
                    </div>
                  </div>
                  {briefActions}
                  <div className="jr-principle">
                    <ShieldCheck size={18} />
                    <p>
                      You approve the change. You keep the controls.
                      <small>
                        Proposal only. Nothing is executed by this prototype.
                      </small>
                    </p>
                  </div>
                </>
              )}
            </>
          )}
          {feedback && (
            <p role="status" className="jr-feedback">
              <Check size={14} />
              {feedback}
            </p>
          )}
          <footer className="jr-product-foot">
            <Fingerprint size={14} />
            <span>
              Fictional sessions and metrics · No budgets or settings changed
            </span>
          </footer>
        </main>
        <aside className="jr-journey" aria-label="User journey">
          <Label>The user journey</Label>
          <p className="jr-role">{edition.role}</p>
          <blockquote>“{edition.job}”</blockquote>
          <ol>
            {edition.steps.map((step, i) => (
              <li key={step}>
                <button
                  aria-current={state.step === i ? "step" : undefined}
                  onClick={() => move(i as 0 | 1 | 2)}
                >
                  <span>{i < state.step ? <Check size={13} /> : i + 1}</span>
                  <strong>{step}</strong>
                </button>
              </li>
            ))}
          </ol>
          <div className="jr-boundary">
            <Label>Keep it this simple</Label>
            <p>{edition.boundary}</p>
          </div>
          <div className="jr-next">
            <Label>
              {state.journey === "10x"
                ? "The experience to aim for"
                : "Only then add"}
            </Label>
            <p>{edition.next}</p>
            {state.journey !== "10x" && (
              <button
                onClick={() =>
                  chooseVersion(versions[versions.indexOf(state.journey) + 1])
                }
              >
                Explore{" "}
                {state.journey === "v3"
                  ? "10×"
                  : versions[versions.indexOf(state.journey) + 1].toUpperCase()}
                <ArrowUpRight size={14} />
              </button>
            )}
          </div>
        </aside>
      </div>
      <footer className="jr-footer">
        <p>A clearer explanation of AI spend, before another feature.</p>
        <span>Start with V1. Earn the next layer.</span>
      </footer>
    </div>
  );
}
