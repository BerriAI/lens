import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  Code2,
  FileText,
  Flame,
  Search,
  Settings2,
  Sparkles,
  Users,
  Wrench,
} from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import "./approvals.css";

type Recommendation = "optimize" | "approve";
type FilterMode = "all" | Recommendation;
type DecisionState = "pending" | "autorouter" | "approved" | "denied";

interface OrgPeerPoint {
  readonly id: string;
  readonly label: string;
  readonly costPerPr: number;
}

interface UsageMix {
  readonly coding: number;
  readonly research: number;
  readonly troubleshooting: number;
  readonly docs: number;
  readonly admin: number;
}

interface WasteDriver {
  readonly title: string;
  readonly detail: string;
  readonly savings: number;
}

interface SpikeSession {
  readonly title: string;
  readonly when: string;
  readonly harness: string;
  readonly turns: number;
  readonly breakdown: readonly string[];
  readonly outcome: string;
  readonly spend: number;
}

export interface ApprovalRequest {
  readonly id: string;
  readonly initials: string;
  readonly name: string;
  readonly role: string;
  readonly manager: string;
  readonly team: string;
  readonly spent: number;
  readonly cap: number;
  readonly requestedCap: number;
  readonly utilizationScore: number;
  readonly mergedPrs: number;
  readonly spendPerPr: number;
  readonly orgMedianPerPr: number;
  readonly percentileLabel: string;
  readonly wasteAmount: number;
  readonly wastePct: number;
  readonly recommendation: Recommendation;
  readonly verdictTitle: string;
  readonly verdictBody: string;
  readonly nextStepPrimary: string;
  readonly archetype: string;
  readonly primaryModel: string;
  readonly avgDifficulty: string;
  readonly cacheHitRate: string;
  readonly usageMix: UsageMix;
  readonly wasteDrivers: readonly WasteDriver[];
  readonly topSession: SpikeSession;
}

const ORG_BASE_PEERS: readonly OrgPeerPoint[] = [
  { id: "maya-lin", label: "Maya", costPerPr: 25.5 },
  { id: "devon-park", label: "Devon", costPerPr: 31.8 },
  { id: "sam-chen", label: "Sam", costPerPr: 38.4 },
  { id: "priya-nair", label: "Priya", costPerPr: 46.0 },
  { id: "elena-ortiz", label: "Elena", costPerPr: 54.2 },
  { id: "jordan-lee", label: "Jordan", costPerPr: 71.7 },
  { id: "alex-rivera", label: "Alex", costPerPr: 118.0 },
];

export const APPROVAL_REQUESTS: readonly ApprovalRequest[] = [
  {
    id: "alex-rivera",
    initials: "AR",
    name: "Alex Rivera",
    role: "Senior Engineer",
    manager: "Paul Chen",
    team: "Checkout & Payments",
    spent: 472,
    cap: 500,
    requestedCap: 750,
    utilizationScore: 2,
    mergedPrs: 4,
    spendPerPr: 118.0,
    orgMedianPerPr: 38.4,
    percentileLabel: "3.1x org median (top 5% highest)",
    wasteAmount: 246,
    wastePct: 52,
    recommendation: "optimize",
    verdictTitle: "Assign Autorouter before raising budget",
    verdictBody:
      "$246 (52%) is avoidable waste from running Opus on routine codebase research and bash exploration (1.8 / 5 difficulty). Routing routine tasks to Sonnet saves ~$142/mo without raising the cap.",
    nextStepPrimary: "Assign Autorouter",
    archetype: "Heavy explorer",
    primaryModel: "Opus 4.6 (89%)",
    avgDifficulty: "1.8 / 5",
    cacheHitRate: "41%",
    usageMix: { coding: 22, research: 41, troubleshooting: 21, docs: 11, admin: 5 },
    wasteDrivers: [
      {
        title: "Opus on routine work (difficulty 1 to 2)",
        detail: "28 sessions of codebase research and bash loops",
        savings: 142,
      },
      {
        title: "Prompt cache misses (5-min expiry)",
        detail: "41% cache hit rate vs 78% org average",
        savings: 58,
      },
      {
        title: "Oversized tool outputs and billed errors",
        detail: "Full log dumps and 11 retried Opus calls",
        savings: 46,
      },
    ],
    topSession: {
      title: "Explore auth middleware and grep logs",
      when: "Today 5:04 PM",
      harness: "Claude Code",
      turns: 64,
      breakdown: ["Research 64%", "Bash 26%", "Read 10%"],
      outcome: "No PR",
      spend: 52.4,
    },
  },
  {
    id: "jordan-lee",
    initials: "JL",
    name: "Jordan Lee",
    role: "Staff Infrastructure Engineer",
    manager: "Paul Chen",
    team: "Checkout & Payments",
    spent: 430,
    cap: 500,
    requestedCap: 650,
    utilizationScore: 3,
    mergedPrs: 6,
    spendPerPr: 71.7,
    orgMedianPerPr: 38.4,
    percentileLabel: "1.9x org median",
    wasteAmount: 168,
    wastePct: 39,
    recommendation: "optimize",
    verdictTitle: "Assign Autorouter before raising budget",
    verdictBody:
      "6 merged PRs at $71.70/PR. $168 (39%) is avoidable waste from routine documentation edits and Terraform diff loops running on Opus.",
    nextStepPrimary: "Assign Autorouter",
    archetype: "Ops explorer",
    primaryModel: "Opus 4.6 (77%)",
    avgDifficulty: "2.1 / 5",
    cacheHitRate: "52%",
    usageMix: { coding: 26, research: 34, troubleshooting: 19, docs: 15, admin: 6 },
    wasteDrivers: [
      {
        title: "Opus on doc edits and Terraform diffs",
        detail: "19 low-difficulty sessions routed to Opus",
        savings: 96,
      },
      {
        title: "Repeated uncached system prompts",
        detail: "52% cache hit rate across long CLI loops",
        savings: 72,
      },
    ],
    topSession: {
      title: "Inspect Kubernetes ingress manifests and diff helm values",
      when: "Today 11:20 AM",
      harness: "Claude Code",
      turns: 51,
      breakdown: ["Research 48%", "Docs 30%", "Bash 22%"],
      outcome: "No PR",
      spend: 41.6,
    },
  },
  {
    id: "maya-lin",
    initials: "ML",
    name: "Maya Lin",
    role: "Staff Backend Engineer",
    manager: "Sarah Kim",
    team: "Core Platform",
    spent: 485,
    cap: 500,
    requestedCap: 750,
    utilizationScore: 5,
    mergedPrs: 19,
    spendPerPr: 25.5,
    orgMedianPerPr: 38.4,
    percentileLabel: "34% below org median (most efficient)",
    wasteAmount: 28,
    wastePct: 6,
    recommendation: "approve",
    verdictTitle: "Approve $750 monthly limit",
    verdictBody:
      "19 merged PRs at $25.50/PR (lowest in the org). Opus spend matches high-difficulty architecture work (4.4 / 5) with 84% cache hit rate and only $28 (6%) avoidable waste.",
    nextStepPrimary: "Approve $750 limit",
    archetype: "High-leverage builder",
    primaryModel: "Opus 64% / Sonnet 36%",
    avgDifficulty: "4.4 / 5",
    cacheHitRate: "84%",
    usageMix: { coding: 58, research: 14, troubleshooting: 18, docs: 7, admin: 3 },
    wasteDrivers: [
      {
        title: "Occasional 5-min cache expiry",
        detail: "84% cache hit rate (above 78% org avg)",
        savings: 16,
      },
      {
        title: "Large test output snapshots",
        detail: "4 sessions with verbose integration logs",
        savings: 12,
      },
    ],
    topSession: {
      title: "Migrate OAuth token refresh and add failover tests",
      when: "Yesterday 2:15 PM",
      harness: "Claude Code",
      turns: 42,
      breakdown: ["Coding 71%", "Testing 21%", "Read 8%"],
      outcome: "PR #4812 merged",
      spend: 29.8,
    },
  },
  {
    id: "devon-park",
    initials: "DP",
    name: "Devon Park",
    role: "Senior Security Engineer",
    manager: "Sarah Kim",
    team: "Core Platform",
    spent: 445,
    cap: 500,
    requestedCap: 700,
    utilizationScore: 4,
    mergedPrs: 14,
    spendPerPr: 31.8,
    orgMedianPerPr: 38.4,
    percentileLabel: "17% below org median",
    wasteAmount: 44,
    wastePct: 10,
    recommendation: "approve",
    verdictTitle: "Approve $700 monthly limit",
    verdictBody:
      "14 merged PRs at $31.80/PR (17% below org median). Already splits routine edits to Sonnet with 79% cache hit rate and low waste.",
    nextStepPrimary: "Approve $700 limit",
    archetype: "Steady builder",
    primaryModel: "Sonnet 52% / Opus 48%",
    avgDifficulty: "3.9 / 5",
    cacheHitRate: "79%",
    usageMix: { coding: 50, research: 17, troubleshooting: 22, docs: 8, admin: 3 },
    wasteDrivers: [
      {
        title: "Verbose CI log pastes",
        detail: "6 sessions with full build logs in context",
        savings: 26,
      },
      {
        title: "Minor cache window misses",
        detail: "79% cache hit rate on multi-file refactors",
        savings: 18,
      },
    ],
    topSession: {
      title: "SAML claim mapping and tenant isolation fix",
      when: "Yesterday 4:40 PM",
      harness: "Cursor",
      turns: 38,
      breakdown: ["Coding 62%", "Troubleshooting 28%", "Docs 10%"],
      outcome: "PR #4799 merged",
      spend: 24.1,
    },
  },
];

function SignalBars({ score }: { score: number }) {
  const activeColor =
    score >= 4 ? "var(--lens-cyan)" : score === 3 ? "var(--lens-amber)" : "var(--lens-rose)";
  return (
    <span className="sm-bars" aria-hidden="true">
      {[4, 6, 8, 10, 12].map((h, idx) => (
        <span
          key={h}
          style={{
            height: `${h}px`,
            background: idx < score ? activeColor : undefined,
          }}
        />
      ))}
    </span>
  );
}

export function Approvals({
  selectedId,
  onSelectId,
  onPendingCountChange,
  onInspectTraces,
}: {
  selectedId?: string | null;
  onSelectId?: (id: string | null) => void;
  onPendingCountChange?: (count: number) => void;
  onInspectTraces?: (req: ApprovalRequest) => void;
}) {
  const [filter, setFilter] = useState<FilterMode>("all");
  const [teamFilter, setTeamFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [localOpenId, setLocalOpenId] = useState<string | null>(null);
  const [decisions, setDecisions] = useState<Record<string, DecisionState>>({});
  const [toast, setToast] = useState<string | null>(null);

  const openId = selectedId !== undefined
    ? (selectedId && APPROVAL_REQUESTS.some((r) => r.id === selectedId) ? selectedId : null)
    : localOpenId;

  function setOpenId(next: string | null) {
    setToast(null);
    if (onSelectId) {
      onSelectId(next);
    } else {
      setLocalOpenId(next);
    }
  }

  const pendingTotal = useMemo(
    () => APPROVAL_REQUESTS.filter((r) => (decisions[r.id] ?? "pending") === "pending").length,
    [decisions],
  );

  useEffect(() => {
    onPendingCountChange?.(pendingTotal);
  }, [onPendingCountChange, pendingTotal]);

  const scopedRequests = useMemo(
    () => APPROVAL_REQUESTS.filter((r) => teamFilter === "all" || r.team === teamFilter),
    [teamFilter],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return scopedRequests.filter((r) => {
      if (filter !== "all" && r.recommendation !== filter) return false;
      if (!q) return true;
      return (
        r.name.toLowerCase().includes(q) ||
        r.team.toLowerCase().includes(q) ||
        r.manager.toLowerCase().includes(q)
      );
    });
  }, [filter, scopedRequests, query]);

  const grouped = useMemo(() => {
    const map = new Map<string, { team: string; manager: string; items: ApprovalRequest[] }>();
    for (const req of filtered) {
      const existing = map.get(req.team);
      if (existing) {
        existing.items.push(req);
      } else {
        map.set(req.team, { team: req.team, manager: req.manager, items: [req] });
      }
    }
    return [...map.values()];
  }, [filtered]);

  const selected = useMemo(
    () => (openId ? APPROVAL_REQUESTS.find((r) => r.id === openId) ?? null : null),
    [openId],
  );

  const optimizeCount = scopedRequests.filter((r) => r.recommendation === "optimize").length;
  const approveCount = scopedRequests.filter((r) => r.recommendation === "approve").length;

  function recordDecision(req: ApprovalRequest, next: DecisionState, message: string) {
    setDecisions((prev) => ({ ...prev, [req.id]: next }));
    setToast(message);
  }

  function undoDecision(req: ApprovalRequest) {
    setDecisions((prev) => {
      const copy = { ...prev };
      delete copy[req.id];
      return copy;
    });
    setToast(`Reopened approval request for ${req.name}.`);
  }

  function decisionLabel(req: ApprovalRequest, state: DecisionState): string {
    if (state === "approved") return `Approved $${req.requestedCap}`;
    if (state === "autorouter") return "Autorouter assigned";
    if (state === "denied") return "Denied";
    return req.recommendation === "approve" ? "Approve increase" : "Optimize first";
  }

  function handlePrimaryAction(req: ApprovalRequest) {
    if (req.recommendation === "optimize") {
      recordDecision(
        req,
        "autorouter",
        `Assigned Autorouter policy to ${req.name} (routine tasks routed to Sonnet).`,
      );
      return;
    }
    recordDecision(req, "approved", `Approved $${req.requestedCap}/mo budget cap for ${req.name}.`);
  }

  // VIEW 2: Focused Approval Report for one teammate
  if (selected) {
    const decision = decisions[selected.id] ?? "pending";
    const usageSegments = [
      {
        key: "research",
        label: "Codebase research",
        sub: "Read, Grep, exploration loops",
        pct: selected.usageMix.research,
        color: "var(--lens-amber)",
        Icon: Search,
      },
      {
        key: "coding",
        label: "Coding",
        sub: "Write, Edit, PR implementation",
        pct: selected.usageMix.coding,
        color: "var(--lens-brand)",
        Icon: Code2,
      },
      {
        key: "troubleshooting",
        label: "Troubleshooting",
        sub: "Debugging, test & CI fixes",
        pct: selected.usageMix.troubleshooting,
        color: "var(--lens-rose)",
        Icon: Wrench,
      },
      {
        key: "docs",
        label: "Doc generation",
        sub: "Specs, READMEs, runbooks",
        pct: selected.usageMix.docs,
        color: "var(--lens-cyan)",
        Icon: FileText,
      },
      {
        key: "admin",
        label: "Admin & ops",
        sub: "Config, scripts, summaries",
        pct: selected.usageMix.admin,
        color: "var(--muted-foreground)",
        Icon: Settings2,
      },
    ].sort((a, b) => b.pct - a.pct);

    return (
      <div className="sm-page">
        {toast && (
          <div className="sm-toast" role="status">
            <span>{toast}</span>
            <button type="button" className="sm-btn" onClick={() => setToast(null)}>
              Dismiss
            </button>
          </div>
        )}

        <div className="sm-crumb-bar">
          <button type="button" className="sm-back-btn" onClick={() => setOpenId(null)}>
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            All approval requests
          </button>
          <div className="sm-crumb-path">
            <span>{selected.team}</span>
            <span>/</span>
            <span>Manager: {selected.manager}</span>
            <span>/</span>
            <span className="sm-stat-strong">{selected.name}</span>
          </div>
        </div>

        {/* Decision Header + 4 KPIs */}
        <section className="sm-surface" aria-label={`Approval report for ${selected.name}`}>
          <div className="sm-report-hero">
            <div className="sm-report-head">
              <div className="sm-person-id">
                <span className="sm-avatar" aria-hidden="true">
                  {selected.initials}
                </span>
                <div>
                  <div className="sm-person-name">{selected.name}</div>
                  <div className="sm-person-sub">
                    {selected.role} · {selected.team} · Requested ${selected.cap} to $
                    {selected.requestedCap}/mo
                  </div>
                </div>
              </div>

              <div className="sm-report-actions">
                {decision !== "pending" ? (
                  <>
                    <span
                      className={`sm-pill ${
                        decision === "denied" ? "is-denied" : "is-done"
                      }`}
                    >
                      <Check className="size-3.5" aria-hidden="true" />
                      {decisionLabel(selected, decision)}
                    </span>
                    <button
                      type="button"
                      className="sm-btn"
                      onClick={() => undoDecision(selected)}
                    >
                      Undo
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="sm-btn"
                      onClick={() =>
                        recordDecision(
                          selected,
                          "denied",
                          `Denied budget increase request for ${selected.name}.`,
                        )
                      }
                    >
                      Deny
                    </button>
                    {selected.recommendation === "optimize" ? (
                      <button
                        type="button"
                        className="sm-btn"
                        onClick={() =>
                          recordDecision(
                            selected,
                            "approved",
                            `Approved $${selected.requestedCap}/mo budget cap for ${selected.name}.`,
                          )
                        }
                      >
                        Approve ${selected.requestedCap} instead
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="sm-btn"
                        onClick={() =>
                          recordDecision(
                            selected,
                            "autorouter",
                            `Assigned Autorouter policy to ${selected.name}.`,
                          )
                        }
                      >
                        Assign Autorouter
                      </button>
                    )}

                    <button
                      type="button"
                      className="sm-btn sm-btn-primary"
                      onClick={() => handlePrimaryAction(selected)}
                    >
                      {selected.nextStepPrimary}
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="sm-rec-banner">
              <div>
                <span className="sm-rec-k">
                  <Sparkles className="size-3.5" aria-hidden="true" />
                  LiteLLM recommendation
                </span>
                <div className="sm-rec-title">{selected.verdictTitle}</div>
                <div className="sm-rec-body">{selected.verdictBody}</div>
              </div>
              <span
                className={`sm-pill ${
                  selected.recommendation === "approve" ? "is-approve" : "is-optimize"
                }`}
              >
                {selected.recommendation === "approve" ? "Approve increase" : "Optimize first"}
              </span>
            </div>
          </div>

          <div className="sm-report-kpis">
            <div className="sm-report-kpi">
              <div className="sm-kpi-label">Budget used</div>
              <div className="sm-kpi-value">${selected.spent}</div>
              <div className="sm-kpi-note">
                {Math.round((selected.spent / selected.cap) * 100)}% of ${selected.cap} cap
              </div>
            </div>
            <div className="sm-report-kpi">
              <div className="sm-kpi-label">AI utilization score</div>
              <div
                className={`sm-kpi-value ${
                  selected.utilizationScore >= 4 ? "sm-val-good" : "sm-val-bad"
                }`}
              >
                {selected.utilizationScore} / 5
              </div>
              <div className="sm-kpi-note">{selected.mergedPrs} merged PRs in 30d</div>
            </div>
            <div className="sm-report-kpi">
              <div className="sm-kpi-label">Cost per PR</div>
              <div
                className={`sm-kpi-value ${
                  selected.spendPerPr > selected.orgMedianPerPr ? "sm-val-bad" : "sm-val-good"
                }`}
              >
                ${selected.spendPerPr.toFixed(2)}
              </div>
              <div className="sm-kpi-note">Org median ${selected.orgMedianPerPr.toFixed(2)}</div>
            </div>
            <div className="sm-report-kpi">
              <div className="sm-kpi-label">Avoidable waste</div>
              <div
                className={`sm-kpi-value ${
                  selected.wastePct >= 30 ? "sm-val-warn" : "sm-val-good"
                }`}
              >
                ${selected.wasteAmount}
              </div>
              <div className="sm-kpi-note">{selected.wastePct}% of monthly spend</div>
            </div>
          </div>
        </section>

        {/* Two focused report cards: Cost per PR vs base + Usage Profile */}
        <div className="sm-report-grid">
          <section className="sm-surface sm-card" aria-label="Cost per PR compared to engineering base">
            <div className="sm-card-head">
              <div>
                <h2 className="sm-card-title">Cost per PR vs. engineering base</h2>
                <p className="sm-card-sub">{selected.percentileLabel}</p>
              </div>
              <span
                className={`sm-pill ${
                  selected.recommendation === "approve" ? "is-approve" : "is-optimize"
                }`}
              >
                ${selected.spendPerPr.toFixed(2)} / PR
              </span>
            </div>

            <div className="sm-chart-box">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={[...ORG_BASE_PEERS]} margin={{ top: 14, right: 8, left: -12, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                  <XAxis
                    dataKey="label"
                    tick={{ fontSize: 12, fill: "var(--muted-foreground)" }}
                    axisLine={{ stroke: "var(--border)" }}
                    tickLine={false}
                  />
                  <YAxis
                    tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
                    axisLine={false}
                    tickLine={false}
                    tickFormatter={(v) => `$${v}`}
                    ticks={[0, 30, 60, 90, 120]}
                    domain={[0, 130]}
                  />
                  <Tooltip
                    formatter={(v) => [`$${Number(v ?? 0).toFixed(2)} / PR`, "Cost per PR"]}
                    contentStyle={{
                      fontSize: 12,
                      borderRadius: 8,
                      border: "1px solid var(--border)",
                      background: "var(--background)",
                    }}
                  />
                  <ReferenceLine
                    y={selected.orgMedianPerPr}
                    stroke="var(--lens-brand)"
                    strokeDasharray="4 4"
                    label={{
                      value: `Org median $${selected.orgMedianPerPr.toFixed(2)}`,
                      position: "top",
                      fill: "var(--lens-brand)",
                      fontSize: 11,
                    }}
                  />
                  <Bar dataKey="costPerPr" radius={[5, 5, 0, 0]} maxBarSize={40} isAnimationActive={false}>
                    {ORG_BASE_PEERS.map((entry) => {
                      const isSel = entry.id === selected.id;
                      const fill = isSel
                        ? selected.recommendation === "optimize"
                          ? "var(--lens-rose)"
                          : "var(--lens-brand)"
                        : "color-mix(in srgb, var(--muted-foreground) 34%, transparent)";
                      return <Cell key={entry.id} fill={fill} />;
                    })}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          </section>

          <section className="sm-surface sm-card" aria-label="Usage profile">
            <div className="sm-card-head">
              <div>
                <h2 className="sm-card-title">Usage profile</h2>
                <p className="sm-card-sub">What {selected.name.split(" ")[0]} uses AI for</p>
              </div>
              <span className="sm-pill is-brand">{selected.archetype}</span>
            </div>

            <div className="sm-mix-bar" aria-label="Usage mix distribution">
              {usageSegments.map((seg) => (
                <div
                  key={seg.key}
                  style={{ width: `${seg.pct}%`, background: seg.color }}
                  title={`${seg.label}: ${seg.pct}%`}
                />
              ))}
            </div>

            <div className="sm-list">
              {usageSegments.map(({ key, label, sub, pct, Icon }) => (
                <div key={key} className="sm-list-row">
                  <div className="sm-list-left">
                    <span className="sm-icon-box" aria-hidden="true">
                      <Icon className="size-3.5" />
                    </span>
                    <div>
                      <div className="sm-list-title">{label}</div>
                      <div className="sm-list-sub">{sub}</div>
                    </div>
                  </div>
                  <div className="sm-list-right">
                    <div className="sm-list-pct">{pct}%</div>
                    <div className="sm-list-sub">${Math.round((selected.spent * pct) / 100)}</div>
                  </div>
                </div>
              ))}
            </div>

            <div className="sm-profile-foot">
              <span>Model: {selected.primaryModel}</span>
              <span>Difficulty: {selected.avgDifficulty}</span>
              <span>Cache: {selected.cacheHitRate}</span>
            </div>
          </section>
        </div>

        {/* Supporting evidence: Waste drivers + Top spike session */}
        <section className="sm-surface sm-evidence-grid" aria-label="Supporting spend evidence">
          <div className="sm-evidence-col">
            <div className="sm-card-head">
              <h2 className="sm-card-title">Avoidable waste drivers</h2>
              <span className="sm-list-pct sm-val-bad">${selected.wasteAmount} recoverable</span>
            </div>
            <div className="sm-list">
              {selected.wasteDrivers.map((w) => (
                <div key={w.title} className="sm-list-row">
                  <div className="sm-list-left">
                    <span className="sm-icon-box" aria-hidden="true">
                      <Flame className="size-3.5" />
                    </span>
                    <div>
                      <div className="sm-list-title">{w.title}</div>
                      <div className="sm-list-sub">{w.detail}</div>
                    </div>
                  </div>
                  <span className="sm-list-pct sm-val-bad">${w.savings}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="sm-evidence-col">
            <div className="sm-card-head">
              <h2 className="sm-card-title">Highest-spend session</h2>
              {onInspectTraces && (
                <button type="button" className="sm-btn" onClick={() => onInspectTraces(selected)}>
                  Inspect trace
                  <ArrowUpRight className="size-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="sm-spike-card">
              <div className="sm-card-head">
                <span className="sm-list-title">{selected.topSession.title}</span>
                <span className="sm-list-pct sm-val-bad">
                  ${selected.topSession.spend.toFixed(2)}
                </span>
              </div>
              <div className="sm-list-sub">
                {selected.topSession.when} · {selected.topSession.harness} ·{" "}
                {selected.topSession.turns} turns
              </div>
              <div className="sm-spike-tags">
                <span
                  className={`sm-pill ${
                    selected.topSession.outcome.includes("merged") ? "is-approve" : ""
                  }`}
                >
                  {selected.topSession.outcome}
                </span>
                {selected.topSession.breakdown.map((b) => (
                  <span key={b} className="sm-pill">
                    {b}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </section>
      </div>
    );
  }

  // VIEW 1: Manager's Approval Requests Queue (grouped by team hierarchy)
  return (
    <div className="sm-page">
      {toast && (
        <div className="sm-toast" role="status">
          <span>{toast}</span>
          <button type="button" className="sm-btn" onClick={() => setToast(null)}>
            Dismiss
          </button>
        </div>
      )}

      <div className="sm-queue-bar">
        <div className="sm-role-bar">
          <span className="sm-pill is-brand">Org Admin</span>
          <span>Signed in as Paul Chen</span>
          <select
            className="sm-select"
            aria-label="Filter by org team or key"
            value={teamFilter}
            onChange={(e) => setTeamFilter(e.target.value)}
          >
            <option value="all">All org teams &amp; keys</option>
            <option value="Checkout & Payments">Team: Checkout &amp; Payments</option>
            <option value="Core Platform">Team: Core Platform</option>
          </select>
        </div>

        <div className="sm-queue-controls">
          <div className="sm-search-wrap">
            <Search className="sm-search-icon size-3.5" aria-hidden="true" />
            <input
              id="approvals-search"
              name="approvals-search"
              type="search"
              className="sm-search"
              placeholder="Search teammate or manager"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search approval requests"
            />
          </div>

          <div
            className="sm-seg"
            role="tablist"
            aria-label="Filter approval requests"
            onKeyDown={(e) => {
              const order: FilterMode[] = ["all", "optimize", "approve"];
              const idx = order.indexOf(filter);
              if (e.key === "ArrowRight") {
                e.preventDefault();
                setFilter(order[(idx + 1) % order.length]);
              } else if (e.key === "ArrowLeft") {
                e.preventDefault();
                setFilter(order[(idx - 1 + order.length) % order.length]);
              }
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={filter === "all"}
              className={`sm-seg-btn ${filter === "all" ? "is-active" : ""}`}
              onClick={() => setFilter("all")}
            >
              All ({scopedRequests.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === "optimize"}
              className={`sm-seg-btn ${filter === "optimize" ? "is-active" : ""}`}
              onClick={() => setFilter("optimize")}
            >
              Optimize ({optimizeCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === "approve"}
              className={`sm-seg-btn ${filter === "approve" ? "is-active" : ""}`}
              onClick={() => setFilter("approve")}
            >
              Approve ({approveCount})
            </button>
          </div>
        </div>
      </div>

      <div className="sm-groups">
        {grouped.length === 0 ? (
          <section className="sm-surface sm-empty" aria-label="No matching approval requests">
            <div className="sm-empty-title">No matching approval requests</div>
            <div className="sm-empty-sub">
              Try clearing your search query or switching the team or recommendation filter.
            </div>
            <button
              type="button"
              className="sm-btn"
              onClick={() => {
                setQuery("");
                setFilter("all");
                setTeamFilter("all");
              }}
            >
              Clear filters
            </button>
          </section>
        ) : (
          grouped.map((group) => {
            const pendingInGroup = group.items.filter(
              (item) => (decisions[item.id] ?? "pending") === "pending",
            ).length;
            return (
              <section key={group.team} className="sm-surface" aria-label={`${group.team} requests`}>
                <div className="sm-group-head">
                  <div className="sm-group-title">
                    <Users className="size-4 text-muted-foreground" aria-hidden="true" />
                    <span>{group.team}</span>
                    <span className="sm-pill">
                      {pendingInGroup > 0 ? `${pendingInGroup} pending` : "All resolved"}
                    </span>
                  </div>
                  <span className="sm-group-meta">Manager: {group.manager}</span>
                </div>

            <div className="sm-table-wrap">
              <table className="sm-table">
                <colgroup>
                  <col style={{ width: "28%" }} />
                  <col style={{ width: "17%" }} />
                  <col style={{ width: "13%" }} />
                  <col style={{ width: "13%" }} />
                  <col style={{ width: "15%" }} />
                  <col style={{ width: "14%" }} />
                </colgroup>
                <thead>
                  <tr>
                    <th>Teammate</th>
                    <th>Budget Request</th>
                    <th>AI Utilization</th>
                    <th>Cost / PR</th>
                    <th>LiteLLM Recommendation</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {group.items.map((req) => {
                    const pct = Math.round((req.spent / req.cap) * 100);
                    const state = decisions[req.id] ?? "pending";
                    return (
                      <tr key={req.id} onClick={() => setOpenId(req.id)}>
                        <td>
                          <div className="sm-person-id">
                            <span className="sm-avatar" aria-hidden="true">
                              {req.initials}
                            </span>
                            <div>
                              <div className="sm-person-name">{req.name}</div>
                              <div className="sm-person-sub">
                                {req.role} · {req.archetype}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td>
                          <div className="sm-budget-nums">
                            ${req.cap} → ${req.requestedCap}/mo
                          </div>
                          <div className="sm-person-sub">
                            ${req.spent} spent ({pct}%)
                          </div>
                        </td>
                        <td>
                          <span className="sm-score-cell">
                            <SignalBars score={req.utilizationScore} />
                            <span>{req.utilizationScore} / 5</span>
                          </span>
                        </td>
                        <td>
                          <div className="sm-budget-nums">${req.spendPerPr.toFixed(2)}</div>
                          <div className="sm-person-sub">{req.mergedPrs} merged PRs</div>
                        </td>
                        <td>
                          <span
                            className={`sm-pill ${
                              state === "denied"
                                ? "is-denied"
                                : state !== "pending"
                                  ? "is-done"
                                  : req.recommendation === "approve"
                                    ? "is-approve"
                                    : "is-optimize"
                            }`}
                          >
                            {decisionLabel(req, state)}
                          </span>
                        </td>
                        <td style={{ textAlign: "right" }}>
                          <button
                            type="button"
                            className="sm-btn sm-btn-review"
                            onClick={(e) => {
                              e.stopPropagation();
                              setOpenId(req.id);
                            }}
                          >
                            Review report
                            <ArrowRight className="size-3.5" aria-hidden="true" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
            );
          })
        )}
      </div>
    </div>
  );
}
