"use client";

import {
  createParser,
  parseAsBoolean,
  parseAsInteger,
  parseAsNumberLiteral,
  parseAsString,
  parseAsStringLiteral,
  useQueryStates,
} from "nuqs";
import { useCallback } from "react";
import { OPEN_TRACE_PARSERS, RUN_FILTER_PARSERS } from "./traces/routing";
import { TIME_RANGE_PARSERS } from "../shared/timeRange/routing";
import { isRangeHours } from "../shared/timeRange/timeRange";
import { agentConfigLabel } from "./agents/agentConfig";
import views from "./views.json";

export const LENS_TABS = {
  overview: "Overview",
  work: "Work",
  insights: "Insights",
  opportunities: "Potential Skills",
  signals: "Signals",
  home: "Connect agent",
  agents: "Agents",
  prompts: agentConfigLabel,
  traces: "Traces",
  profiles: "Profiles",
  reports: "Reports",
  findings: "Findings",
  investigations: "Investigations",
  datasets: "Datasets",
  evals: "Evals",
  optimizations: "Model optimizations",
  connectors: "Connectors",
  settings: "Settings",
} as const;
export type LensTab = keyof typeof LENS_TABS;
const lensTabs = Object.keys(LENS_TABS) as LensTab[];
const tabLiteral = parseAsStringLiteral(lensTabs);
export const lensTabParser = createParser<LensTab>({
  parse: (value) => value === "alerts" ? "signals" : tabLiteral.parse(value),
  serialize: (tab) => tab,
});
const validPlacements = new Set(["developer", "internal", "both", null]);

if (lensTabs.some((tab) => !Object.hasOwn(views, tab) || !validPlacements.has(views[tab])) ||
    Object.keys(views).some((tab) => !Object.hasOwn(LENS_TABS, tab))) {
  throw new Error("Lens view placements must match the registered tabs");
}

export function tabsForView(view: "developer" | "internal"): LensTab[] {
  return (Object.keys(views) as LensTab[]).filter((tab) => views[tab] === "both" || views[tab] === view);
}

const RESULT_TABS = ["findings", "checks", "runs", "activity"] as const;
export type ResultTab = (typeof RESULT_TABS)[number];
const FINDING_KINDS = ["issue", "pattern"] as const;
export const LENS_DIALOGS = ["new", "edit", "duplicate", "run_now", "monitoring"] as const;
export type LensDialog = (typeof LENS_DIALOGS)[number];

const LENS_PARSERS = {
  tab: lensTabParser,
  lens: parseAsString,
  demo: parseAsBoolean.withDefault(false),
  setup: parseAsStringLiteral(["lens"]),
};

const ISSUE_PARSERS = { issue: parseAsString };
const REPORT_PARSERS = {
  report: parseAsString,
  report_view: parseAsStringLiteral(["generate"]),
  report_template: parseAsString,
};

export function useReportRoute() {
  const [{ report, report_view, report_template }, setParams] = useQueryStates(REPORT_PARSERS, { history: "push" });
  return {
    report,
    generating: report_view === "generate",
    template: report_template,
    choose: (id: string) =>
      void setParams({
        report: null,
        report_view: "generate",
        report_template: id,
      }),
    generate: () =>
      void setParams({
        report: null,
        report_view: "generate",
        report_template: null,
      }),
    select: (id: string | null) => void setParams({ report: id, report_view: null, report_template: null }),
  };
}

const INBOX_PARSERS = {
  inbox_agent: parseAsString.withDefault("all"),
  priority: parseAsStringLiteral(["all", "high", "medium", "low"]).withDefault("all"),
};

const FINDINGS_VIEW_PARSERS = {
  findings_view: parseAsStringLiteral(["investigations"]),
};
const INVESTIGATION_HISTORY_PARSERS = { investigation_history: parseAsString };
export const SETTINGS_SECTIONS = ["analysis", "signals", "categories", "integrations", "access"] as const;
export type SettingsSection = typeof SETTINGS_SECTIONS[number];
const SETTINGS_PARSERS = {
  settings_section: parseAsStringLiteral([...SETTINGS_SECTIONS, "tracing", "general"]).withDefault("analysis"),
  slack_settings: parseAsStringLiteral(["connection", "findings"]),
};

const ALERT_PARSERS = {
  alert_settings: parseAsStringLiteral(["signals", "rules", "slack"]),
  alert_signal: parseAsString.withDefault(""),
  alert_search: parseAsString.withDefault(""),
  alert_hour: parseAsInteger,
};

const DATASET_PARSERS = {
  dataset: parseAsString,
  revision: parseAsInteger,
  case: parseAsString,
};

const EVAL_PARSERS = {
  eval: parseAsString,
  eval_run: parseAsString,
  eval_case: parseAsString,
};

const OPTIMIZATION_PARSERS = {
  optimization: parseAsString,
  optimization_mode: parseAsStringLiteral(["all", "live", "shadow", "offline"]).withDefault("all"),
  optimization_new: parseAsStringLiteral(["live", "shadow", "offline"]),
  optimization_dataset: parseAsString,
  optimization_revision: parseAsInteger,
  optimization_search: parseAsString.withDefault(""),
};

export const CONNECTOR_SECTIONS = ["setup", "usage", "access", "tools"] as const;
export type ConnectorSection = (typeof CONNECTOR_SECTIONS)[number];
const CONNECTOR_PARSERS = {
  connector: parseAsStringLiteral(["mcp"]),
  mcp_section: parseAsStringLiteral(CONNECTOR_SECTIONS).withDefault("setup"),
  mcp_connection: parseAsString,
  mcp_hours: parseAsNumberLiteral([24, 168, 720] as const).withDefault(168),
  mcp_cursor: parseAsString,
  mcp_to: parseAsInteger,
};

const PROMPT_PARSERS = {
  prompt: parseAsString,
  prompt_version: parseAsInteger,
  prompt_view: parseAsStringLiteral(["new", "edit"]),
  prompt_tab: parseAsStringLiteral(["prompt", "config", "traces", "use"]).withDefault("prompt"),
};

export function usePromptRoute() {
  const [state, set] = useQueryStates(PROMPT_PARSERS, { history: "push" });
  return { ...state, set: (next: Partial<typeof state>) => void set(next) };
}

const LEGACY_PARSERS = { dataset_tab: parseAsString };
const GITHUB_PARSERS = {
  github_agent: parseAsString,
  github_authorization: parseAsString,
};

const LIST_PARSERS = { search: parseAsString.withDefault("") };
export const PROFILE_VIEWS = ["breakdown", "similarity", "flow", "export"] as const;
export type ProfileView = (typeof PROFILE_VIEWS)[number];
const PROFILE_PARSERS = {
  profile: parseAsString,
  profile_signal: parseAsString,
  profile_view: parseAsStringLiteral(PROFILE_VIEWS).withDefault("breakdown"),
};
const AGENT_LIST_PARSERS = { agent_search: parseAsString.withDefault("") };
const CONNECT_PROJECT_PARSERS = {
  connect_agent: parseAsString,
  connect_integration: parseAsStringLiteral(["auto", "moyai"]).withDefault("auto"),
  connect_step: parseAsStringLiteral(["instructions", "verify"]),
  connect_endpoint: parseAsString,
};

export interface ProjectConnection {
  readonly name: string;
  readonly integration: "auto" | "moyai";
}

const RESULT_PARSERS = {
  run: parseAsString.withDefault("latest"),
  section: parseAsStringLiteral(RESULT_TABS).withDefault("findings"),
  finding: parseAsString,
  finding_status: parseAsString.withDefault("open"),
  kind: parseAsStringLiteral(FINDING_KINDS).withDefault("issue"),
  evidence: parseAsString,
  evidence_span: parseAsString,
};

/** A dialog opened from a list row names its investigation in `target`; inside a detail view it acts on `lens`. */
const DIALOG_PARSERS = {
  dialog: parseAsStringLiteral(LENS_DIALOGS),
  target: parseAsString,
};
const PROFILE_ROUTE_PARSERS = {
  ...PROFILE_PARSERS,
  agent: RUN_FILTER_PARSERS.agent,
  hours: TIME_RANGE_PARSERS.hours,
  tab: LENS_PARSERS.tab,
  ...DIALOG_PARSERS,
  lens: LENS_PARSERS.lens,
};

const SESSION_PARSERS = {
  agent_view: parseAsStringLiteral(["config"]),
  ...LENS_PARSERS,
  ...OPEN_TRACE_PARSERS,
  ...RUN_FILTER_PARSERS,
  ...ISSUE_PARSERS,
  ...REPORT_PARSERS,
  ...LIST_PARSERS,
  ...PROFILE_PARSERS,
  ...AGENT_LIST_PARSERS,
  ...CONNECT_PROJECT_PARSERS,
  ...INBOX_PARSERS,
  ...FINDINGS_VIEW_PARSERS,
  ...INVESTIGATION_HISTORY_PARSERS,
  ...SETTINGS_PARSERS,
  ...ALERT_PARSERS,
  ...RESULT_PARSERS,
  ...DIALOG_PARSERS,
  ...DATASET_PARSERS,
  ...EVAL_PARSERS,
  ...OPTIMIZATION_PARSERS,
  ...LEGACY_PARSERS,
  ...GITHUB_PARSERS,
  ...CONNECTOR_PARSERS,
};
const nulls = <K extends string>(keys: readonly K[]) =>
  Object.fromEntries(keys.map((key) => [key, null])) as Record<K, null>;
/** Switching the sample session clears every Lens key but the tab so ids never cross between live and sample data. */
const CLEARED_SESSION = nulls(Object.keys(SESSION_PARSERS).filter((key) => key !== "tab"));
const CLEARED_RESULTS = nulls(Object.keys(RESULT_PARSERS));
const CLEARED_AGENT_VIEW = {
  agent_view: null,
  ...nulls(Object.keys(OPEN_TRACE_PARSERS)),
  ...nulls(Object.keys(RESULT_PARSERS)),
  ...nulls(Object.keys(DATASET_PARSERS)),
  ...nulls(Object.keys(EVAL_PARSERS)),
  ...nulls(Object.keys(OPTIMIZATION_PARSERS)),
  ...nulls(Object.keys(LEGACY_PARSERS)),
  ...nulls(Object.keys(DIALOG_PARSERS)),
  ...nulls(Object.keys(INBOX_PARSERS)),
  ...nulls(Object.keys(FINDINGS_VIEW_PARSERS)),
  ...nulls(Object.keys(INVESTIGATION_HISTORY_PARSERS)),
  ...nulls(Object.keys(GITHUB_PARSERS)),
  lens: null,
  issue: null,
  setup: null,
  search: null,
  q: null,
  status: null,
  profile: null,
} as const;

export interface LensRoute {
  readonly agentView: "config" | null;
  setAgentView(view: "config" | null): void;
  readonly tab: LensTab | null;
  readonly defaultTab: LensTab;
  readonly lensId: string | null;
  readonly demo: boolean;
  readonly settingUp: boolean;
  setTab(tab: LensTab): void;
  openAgent(agent: string, page?: LensTab): void;
  setLensId(lensId: string | null): void;
  setDemo(demo: boolean): void;
  setSetup(settingUp: boolean): void;
}

const preserveInvestigationTab = (tab: LensTab | null, lens: string | null) =>
  tab === null && lens ? { tab: "investigations" as const } : {};

/** Lens navigation lives in the URL, sample session included, so any view is a shareable link. */
export function useLensRoute(): LensRoute {
  const [
    { tab, lens, demo, setup, issue, report, report_view, dataset, eval: evaluation, eval_run, findings_view, agent_view },
    setParams,
  ] = useQueryStates(SESSION_PARSERS, { history: "push" });
  const defaultTab: LensTab = lens
    ? "investigations"
    : issue
      ? "findings"
      : evaluation || eval_run
        ? "evals"
        : dataset
          ? "datasets"
          : report || report_view
            ? "reports"
            : "traces";
  const setTab = useCallback((next: LensTab) => void setParams({ tab: next, findings_view: null, agent_view: null }), [setParams]);
  const setAgentView = useCallback(
    (view: "config" | null) => void setParams({ ...nulls(Object.keys(OPEN_TRACE_PARSERS)), agent_view: view, tab: view ? "prompts" : "traces" }),
    [setParams],
  );
  const openAgent = useCallback(
    (agent: string, page: LensTab = "traces") => void setParams({ ...CLEARED_AGENT_VIEW, agent, tab: page }),
    [setParams],
  );
  const setLensId = useCallback(
    (next: string | null) =>
      void setParams({
        ...CLEARED_RESULTS,
        ...preserveInvestigationTab(tab, lens),
        lens: next,
        issue: null,
      }),
    [lens, setParams, tab],
  );
  const setDemo = useCallback(
    (next: boolean) => void setParams(next ? { ...CLEARED_SESSION, demo: true } : CLEARED_SESSION),
    [setParams],
  );
  const setSetup = useCallback((next: boolean) => void setParams({ setup: next ? "lens" : null }), [setParams]);
  return {
    agentView: agent_view,
    setAgentView,
    tab: findings_view === "investigations" && (tab === "findings" || tab === null) ? "investigations" : tab,
    defaultTab,
    lensId: lens,
    demo,
    settingUp: setup === "lens",
    setTab,
    openAgent,
    setLensId,
    setDemo,
    setSetup,
  };
}

export function useAgentSearchRoute(): [string, (search: string) => void] {
  const [{ agent_search }, setParams] = useQueryStates(AGENT_LIST_PARSERS);
  return [agent_search, useCallback((next: string) => void setParams({ agent_search: next }), [setParams])];
}

export function useSettingsRoute() {
  const [{ settings_section, slack_settings }, setParams] = useQueryStates(SETTINGS_PARSERS, { history: "push" });
  const section: SettingsSection =
    settings_section === "tracing"
      ? "access"
      : settings_section === "general"
        ? "analysis"
        : settings_section;
  return {
    section,
    slack: slack_settings,
    select: (next: SettingsSection) =>
      void setParams({ settings_section: next, slack_settings: null }),
    configureSlack: (next: "connection" | "findings" | null) => void setParams({ slack_settings: next }),
  };
}

export function useInvestigationHistoryRoute() {
  const [{ investigation_history }, setParams] = useQueryStates(
    {
      ...INVESTIGATION_HISTORY_PARSERS,
      ...RESULT_PARSERS,
      ...ISSUE_PARSERS,
      tab: LENS_PARSERS.tab,
      lens: LENS_PARSERS.lens,
    },
    { history: "push" },
  );
  return {
    lensId: investigation_history,
    open: (lensId: string | null) => void setParams({ investigation_history: lensId }),
    openRun: (lensId: string, runId: string) =>
      void setParams({
        ...CLEARED_RESULTS,
        investigation_history: null,
        tab: "findings",
        lens: lensId,
        run: runId,
        issue: null,
      }),
  };
}

export function useGitHubRoute() {
  const [{ github_agent, github_authorization }, setParams] = useQueryStates(GITHUB_PARSERS);
  return {
    agent: github_agent,
    authorizationId: github_authorization,
    open: useCallback(
      (agent: string) => void setParams({ github_agent: agent, github_authorization: null }),
      [setParams],
    ),
    close: useCallback(() => void setParams({ github_agent: null, github_authorization: null }), [setParams]),
    complete: useCallback(() => void setParams({ github_authorization: null }), [setParams]),
  };
}

export function useConnectProjectRoute(): [ProjectConnection | null, (project: ProjectConnection | null) => void] {
  const [{ connect_agent, connect_integration }, setParams] = useQueryStates(CONNECT_PROJECT_PARSERS, {
    history: "push",
  });
  const project = connect_agent?.trim() ? { name: connect_agent.trim(), integration: connect_integration } : null;
  const setProject = useCallback(
    (next: ProjectConnection | null) =>
      void setParams({
        connect_agent: next?.name ?? null,
        connect_integration: next?.integration ?? null,
        connect_step: null,
        connect_endpoint: null,
      }),
    [setParams],
  );
  return [project, setProject];
}

export function useProjectSetupRoute() {
  const [{ connect_step, connect_endpoint }, setParams] = useQueryStates(CONNECT_PROJECT_PARSERS);
  return {
    showInstructions: connect_step === "instructions" || connect_step === "verify",
    verifying: connect_step === "verify",
    endpoint: connect_endpoint,
    setInstructions: useCallback(
      (show: boolean) => void setParams({ connect_step: show ? "instructions" : null }),
      [setParams],
    ),
    setVerifying: useCallback(
      (verifying: boolean) => void setParams({ connect_step: verifying ? "verify" : "instructions" }),
      [setParams],
    ),
    setEndpoint: useCallback(
      (endpoint: string | null) => void setParams({ connect_endpoint: endpoint }, { history: "replace" }),
      [setParams],
    ),
  };
}

const ISSUE_ROUTE_PARSERS = {
  ...ISSUE_PARSERS,
  tab: LENS_PARSERS.tab,
  lens: LENS_PARSERS.lens,
  ...RESULT_PARSERS,
};

/** A peeked finding takes the panel over from any open investigation and starts from its summary. */
export function useIssueRoute() {
  const [{ issue, lens, tab }, setParams] = useQueryStates(ISSUE_ROUTE_PARSERS);
  return {
    issueKey: issue,
    setIssueKey: useCallback(
      (next: string | null) =>
        void setParams(
          {
            ...CLEARED_RESULTS,
            ...preserveInvestigationTab(tab, lens),
            lens: null,
            issue: next,
          },
          { history: "push" },
        ),
      [lens, setParams, tab],
    ),
  };
}

export function useListSearchRoute(): [string, (search: string) => void] {
  const [{ search }, setParams] = useQueryStates(LIST_PARSERS);
  return [search, useCallback((next: string) => void setParams({ search: next }), [setParams])];
}

export function useDialogRoute() {
  const [{ dialog, target }, setParams] = useQueryStates(DIALOG_PARSERS, {
    history: "push",
  });
  const openDialog = useCallback(
    (next: LensDialog, targetId: string | null = null) => void setParams({ dialog: next, target: targetId }),
    [setParams],
  );
  const closeDialog = useCallback(() => void setParams({ dialog: null, target: null }), [setParams]);
  return { dialog, target, openDialog, closeDialog };
}

export function useProfileRoute() {
  const [{ profile, profile_signal, profile_view, agent, hours }, setParams] = useQueryStates(PROFILE_ROUTE_PARSERS, {
    history: "push",
  });
  return {
    profile,
    signalId: profile_signal,
    selectSignal: (next: string | null) => void setParams({ profile_signal: next, profile: null }),
    view: profile_view,
    agent,
    hours,
    selectProfile: (next: string | null) => void setParams({ profile: next }),
    setView: (next: ProfileView) =>
      void setParams({ profile_view: next === "breakdown" ? null : next }, { history: "replace" }),
    investigate: (next: string | null, selectedAgent: string, lookbackHours: number, signalId: string | null = null) =>
      void setParams({
        profile: next,
        profile_signal: signalId,
        agent: selectedAgent,
        hours: isRangeHours(lookbackHours) ? lookbackHours : 24,
        tab: "findings",
        dialog: "new",
        target: null,
        lens: null,
      }),
  };
}

const isResultTab = (tab: string): tab is ResultTab => (RESULT_TABS as readonly string[]).includes(tab);

type FindingKind = (typeof FINDING_KINDS)[number];

export interface EvidenceRef {
  readonly id: string;
  readonly span: string;
}

const NO_RESULT_OPEN = {
  finding: null,
  evidence: null,
  evidence_span: null,
} as const;

export function useRunRoute() {
  const [{ run }, setParams] = useQueryStates(RESULT_PARSERS);
  const selectRun = useCallback((id: string) => void setParams({ run: id, ...NO_RESULT_OPEN }), [setParams]);
  const openRun = useCallback(
    (id: string) => void setParams({ run: id, section: null, ...NO_RESULT_OPEN }),
    [setParams],
  );
  return { batchId: run, selectRun, openRun };
}

export function useSectionRoute() {
  const [{ section }, setParams] = useQueryStates(RESULT_PARSERS);
  const setSection = useCallback(
    (next: string) => void (isResultTab(next) && setParams({ section: next })),
    [setParams],
  );
  return { section, setSection };
}

/** Picking a finding starts from its summary, so any evidence stacked over the previous one is dropped. */
export function useFindingRoute() {
  const [{ finding }, setParams] = useQueryStates(RESULT_PARSERS);
  const setFindingId = useCallback(
    (next: string | null) =>
      void setParams({ finding: next, evidence: null, evidence_span: null }, { history: "push" }),
    [setParams],
  );
  return { findingId: finding, setFindingId };
}

/** A run opened from the Runs tab is evidence on its own, outside any finding. */
export function useRunEvidenceRoute() {
  const [{ finding, evidence }, setParams] = useQueryStates(RESULT_PARSERS);
  const selectRun = useCallback(
    (id: string | null) => void setParams({ finding: null, evidence: id, evidence_span: null }, { history: "push" }),
    [setParams],
  );
  return { runId: finding === null ? evidence : null, selectRun };
}

export function useFindingFilters() {
  const [{ kind, finding_status }, setParams] = useQueryStates(RESULT_PARSERS);
  const setKind = useCallback((next: FindingKind) => void setParams({ kind: next }), [setParams]);
  const setStatus = useCallback((next: string) => void setParams({ finding_status: next }), [setParams]);
  return { kind, setKind, status: finding_status, setStatus };
}

export function useEvidenceRoute() {
  const [{ evidence, evidence_span }, setParams] = useQueryStates(RESULT_PARSERS);
  const setEvidence = useCallback(
    (next: EvidenceRef | null) =>
      void setParams({ evidence: next?.id ?? null, evidence_span: next?.span || null }, { history: "push" }),
    [setParams],
  );
  const current: EvidenceRef | null = evidence === null ? null : { id: evidence, span: evidence_span ?? "" };
  return { evidence: current, setEvidence };
}

export function useInboxFilters() {
  const [{ inbox_agent, priority }, setParams] = useQueryStates(INBOX_PARSERS);
  return {
    agent: inbox_agent,
    priority,
    setAgent: (agent: string) => void setParams({ inbox_agent: agent }),
    setPriority: (priority: "all" | "high" | "medium" | "low") => void setParams({ priority }),
  };
}

export function useAlertsRoute() {
  const [{ alert_settings, alert_signal, alert_search, alert_hour }, setParams] = useQueryStates(ALERT_PARSERS);
  return {
    settings: alert_settings,
    signal: alert_signal,
    search: alert_search,
    hour: alert_hour,
    setSettings: (settings: "signals" | "rules" | "slack" | null) =>
      void setParams({ alert_settings: settings }, { history: "push" }),
    setSignal: (signal: string) => void setParams({ alert_signal: signal }),
    setSearch: (search: string) => void setParams({ alert_search: search }),
    setHour: (hour: number | null) => void setParams({ alert_hour: hour }),
    clearFilters: () =>
      void setParams({
        alert_signal: null,
        alert_search: null,
        alert_hour: null,
      }),
  };
}

const FRESH_DATASET = { revision: null, case: null } as const;

/** `revision` null means the latest revision, so a dataset link keeps following new saves. */
export function useDatasetRoute() {
  const [{ dataset, revision, case: caseId }, setParams] = useQueryStates(DATASET_PARSERS, { history: "push" });
  const openDataset = useCallback(
    (next: string | null) => void setParams({ ...FRESH_DATASET, dataset: next }),
    [setParams],
  );
  const setRevision = useCallback(
    (next: number | null) => void setParams({ revision: next }, { history: "replace" }),
    [setParams],
  );
  const setCaseId = useCallback((next: string | null) => void setParams({ case: next }), [setParams]);
  return {
    datasetId: dataset,
    revision,
    caseId,
    openDataset,
    setRevision,
    setCaseId,
  };
}

const EVAL_ROUTE_PARSERS = {
  tab: LENS_PARSERS.tab,
  agent: RUN_FILTER_PARSERS.agent,
  ...EVAL_PARSERS,
};

export function useEvalRunRoute() {
  const [{ eval: evalName, eval_run, eval_case }, setParams] = useQueryStates(EVAL_ROUTE_PARSERS, { history: "push" });
  const openEval = useCallback(
    (next: string | null) =>
      void setParams({
        tab: "evals",
        eval: next,
        eval_run: null,
        eval_case: null,
      }),
    [setParams],
  );
  const openRun = useCallback(
    (next: string | null) => void setParams({ tab: "evals", eval_run: next, eval_case: null }),
    [setParams],
  );
  const openCase = useCallback((next: string | null) => void setParams({ eval_case: next }), [setParams]);
  const openAgentRun = useCallback(
    (agent: string, name: string, runId: string) =>
      void setParams({
        tab: "evals",
        agent,
        eval: name,
        eval_run: runId,
        eval_case: null,
      }),
    [setParams],
  );
  return {
    evalName,
    runId: eval_run,
    caseId: eval_case,
    openEval,
    openRun,
    openCase,
    openAgentRun,
  };
}

const SOURCE_TRACE_PARSERS = {
  tab: LENS_PARSERS.tab,
  agent: RUN_FILTER_PARSERS.agent,
  ...OPEN_TRACE_PARSERS,
};

export function useOptimizationRoute() {
  const [state, set] = useQueryStates({ ...OPTIMIZATION_PARSERS, tab: LENS_PARSERS.tab }, { history: "push" });
  return {
    id: state.optimization,
    mode: state.optimization_mode,
    newMode: state.optimization_new,
    datasetId: state.optimization_dataset,
    revision: state.optimization_revision,
    search: state.optimization_search,
    open: (id: string | null) =>
      void set({
        tab: "optimizations",
        optimization: id,
        optimization_new: null,
        optimization_dataset: null,
        optimization_revision: null,
      }),
    filter: (mode: "all" | "live" | "shadow" | "offline") => void set({ optimization_mode: mode, optimization: null }),
    create: (mode: "live" | "shadow" | "offline", datasetId?: string, revision?: number) =>
      void set({
        tab: "optimizations",
        ...(datasetId ? { optimization: null } : {}),
        optimization_new: mode,
        optimization_dataset: datasetId ?? null,
        optimization_revision: revision ?? null,
      }),
    closeCreate: () =>
      void set({
        optimization_new: null,
        optimization_dataset: null,
        optimization_revision: null,
      }),
    setSearch: (search: string) => void set({ optimization_search: search }, { history: "replace" }),
  };
}

export interface SourceTrace {
  readonly agent?: string;
  readonly traceId: string;
  readonly traceRef: string;
  readonly spanId: string;
}

const FRESH_TRACE_VIEW = {
  view: null,
  span_tab: null,
  steps_q: null,
  errors: null,
} as const;

export function useOpenSourceTrace() {
  const [, setParams] = useQueryStates(SOURCE_TRACE_PARSERS, {
    history: "push",
  });
  return useCallback(
    (source: SourceTrace) => {
      const opened = {
        ...FRESH_TRACE_VIEW,
        ...(source.agent === undefined ? {} : { agent: source.agent }),
        tab: "traces" as const,
        trace: source.traceId,
        trace_ref: source.traceRef || null,
        span: source.spanId || null,
      };
      void setParams(opened);
    },
    [setParams],
  );
}

export function useConnectorRoute() {
  const [state, set] = useQueryStates(CONNECTOR_PARSERS, { history: "push" });
  const first = { mcp_cursor: null, mcp_to: null };
  return {
    detail: state.connector === "mcp",
    section: state.mcp_section,
    connection: state.mcp_connection,
    hours: state.mcp_hours,
    cursor: state.mcp_cursor,
    toMs: state.mcp_to,
    open: () => void set({ connector: "mcp" }),
    close: () => void set({ connector: null }),
    sectionTo: (section: ConnectorSection) => void set({ mcp_section: section, ...first }),
    setup: (id: string | null) =>
      void set({
        connector: "mcp",
        mcp_section: "setup",
        mcp_connection: id,
        ...first,
      }),
    activity: (id: string | null) => void set({ mcp_section: "usage", mcp_connection: id, ...first }),
    window: (hours: number) =>
      void set({
        mcp_hours: hours === 24 || hours === 720 ? hours : 168,
        ...first,
      }),
    next: (cursor: string | null, toMs: number) => void set({ mcp_cursor: cursor, mcp_to: toMs }),
    first: () => void set(first),
  };
}
