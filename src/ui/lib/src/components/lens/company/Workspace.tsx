"use client";
import { useEffect, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { parseAsBoolean, parseAsString, parseAsStringLiteral, useQueryState, useQueryStates, parseAsInteger } from "nuqs";
import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Tabs } from "@base-ui/react/tabs";
import { isEqual } from "es-toolkit";
import { Button } from "../../ui/button";
import { useLensHost } from "../../../host/LensHost";
import { useNow } from "../../../hooks/useNow";
import { apiClient } from "../../../lib/http/requests";
import { ApiError } from "../../../lib/http/client";
import { LensSidebar } from "../LensSidebar";
import { GatewayFrameNavigation } from "../GatewayFrameNavigation";
import { LensPageActionsContext, LensPageHelp } from "../ui/LensPageHeader";
import { useLensRoute, useSettingsRoute, LENS_TABS, tabsForView, type LensTab } from "../route";
import { useLensAccessToken, useLensApi } from "../data/LensServices";
import { useTracesApi, TracesApiContext } from "../traces/api";
import { RUN_FILTER_PARSERS, useOpenTraceRouting } from "../traces/routing";
import AgentTracesPage from "../traces/list/AgentTracesPage";
import { accessDenied, WorkspaceReadError, workspaceRetryInterval } from "./WorkspaceReadError";
import { SetupOverview } from "./SetupOverview";
import { missingModels, noModels, requiresModels } from "./modelSetup";
import { PotentialSkills } from "./PotentialSkills";
import { Insights, insightTitle } from "./Insights";
import { DecisionModelPause, FirstBreakdown, UsageCharts } from "./Charts";
import { Categories, ModelSetup, Signals } from "./ConfigPanels";
import { companyTraces } from "./traceService";
import { UserPicker } from "./UserPicker";
import "./company.css";
import { useLensView, ViewSwitch } from "./ViewSwitch";
import { ConnectorsView } from "../connectors/ConnectorsView";
import { Switch } from "../../ui/switch";
import { DateRange, dayMs, isoDay, trailingDays, validPeriod } from "./DateRange";
import { AutorouterExport } from "./AutorouterExport";
import { averageDifficulty } from "./autorouter";
import { isWorkCategory, teamDisplayName, userContext, userDisplayName } from "./types";
import { companyDemo, demoDashboard } from "./demo";
import {
  defaultConfig,
  hasModelBreakdown,
  type Config,
  type Configuration,
  type WorkspaceExperience,
  type Models,
  completedDashboard,
  preparationStatus,
  type DashboardResponse,
  type Breakdown,
} from "./types";
import { browserDemoStorage, readDemoState, writeDemoState } from "../data/demo/storage";
import { OnboardingProvider } from "../onboarding/OnboardingContext";
import { LensSettings } from "../settings/LensSettings";
import { GatewayConnection } from "../settings/GatewayConnection";
import { SlackIntegration } from "../settings/SlackIntegration";
import { SignalSettings } from "../settings/signals/SignalSettings";
import { SignalsPage } from "../signals/SignalsPage";
import { AlertRuleSettings } from "../alerts/AlertRuleSettings";
import { SpendConcept } from "./SpendConcept";

const companyTabs = tabsForView("internal");
const demoModels: Models = { decision: ["Demo decision"], chat: ["gpt-6-luna", "gpt-6.2-astra"], embedding: ["Demo embedding"] };
const demoSelection = { model: "Demo decision", embedding_model: "Demo embedding", efficient_model: "gpt-6-luna", smart_model: "gpt-6.2-astra" };
const traceOnlyConfig: Config = { model: "", signals: [], categories: [] };
const daysParser = parseAsInteger.withDefault(7);
const demoState = parseAsStringLiteral(["on", "off"] as const);
function configPollInterval(config?: Configuration): number | false {
  if (!config) return false;
  if (config.config?.background_analysis === false) return 60_000;
  if (config.analysis_pause) return Math.min(60_000, Math.max(5000, Date.parse(config.analysis_pause.retry_at) - Date.now()));
  const progress = config.recent_sample;
  return progress && progress.processed < progress.size ? 5000 : 60_000;
}

export function CompanyWorkspace({
  experience,
  panel,
  toggle,
  onExitDemo,
}: {
  experience: WorkspaceExperience;
  panel?: { tab: "signals" } | {
    tab: "settings";
    options: Pick<ComponentProps<typeof LensSettings>, "tracingEnabled" | "onConnectProject" | "onSetup">;
  };
  toggle: ReactNode;
  onExitDemo: () => void;
}) {
  const settingsOnly = panel?.tab === "settings" ? panel.options : undefined;
  const view = useLensView();
  const token = useLensAccessToken();
  const api = useLensApi();
  const host = useLensHost();
  const route = useLensRoute();
  const [spendConcept, setSpendConcept] = useQueryState("spend_concept", parseAsBoolean.withDefault(false));
  const showingSpendConcept = route.demo && spendConcept && route.tab === "overview" && !panel;
  const settingsRoute = useSettingsRoute();
  const trace = useOpenTraceRouting();
  const cache = useQueryClient();
  const [scopeParam, setScope] = useQueryState("company_scope", parseAsString);
  const scope = experience.can_scope ? (scopeParam ?? "all") : "self";
  const [periodQuery, setPeriod] = useQueryStates({
    start: parseAsString,
    end: parseAsString,
    days: daysParser,
  });
  const [demoStatus, setDemoStatus] = useQueryState("demo_models", demoState);
  const [params, setParams] = useQueryStates({
    ...RUN_FILTER_PARSERS,
    group_by: parseAsStringLiteral(["work", "models"] as const),
  });
  const [modelDialog, setModelDialog] = useState(false);
  const [demoBackground, setDemoBackground] = useState(() => readDemoState(browserDemoStorage(), "company-background") !== false);
  const [categories, setCategories] = useState(false);
  const [autorouter, setAutorouter] = useState(false);
  const now = useNow(60_000);
  const [sampleConfig, setSampleConfig] = useState<Config>(() => {
    const saved = readDemoState(browserDemoStorage(), "company-settings") as Config | null;
    if (!saved?.categories || !saved.signals) return { ...defaultConfig, ...demoSelection };
    return {
      ...demoSelection,
      ...saved,
      signals: saved.signals.filter((s) => !(
        (s.kind === "metadata" && (
          (s.id === "tool-errors" && s.name === "Repeated step errors" && s.field === "tool_errors" && s.minimum === 2) ||
          (s.id === "large-context" && s.name === "Large input context" && s.field === "input_tokens" && s.minimum === 100000)
        )) || (s.kind === "decision" && s.id === "routine" && s.name === "Routine work" &&
          s.question === "Is the work routine and bounded?" && !s.answer && s.threshold == null)
      )),
    };
  });
  const today = isoDay(now);
  const [selectedSkillDate, setSkillDate] = useQueryState("skill_date", parseAsString);
  const skillDate = selectedSkillDate && validPeriod({ start: selectedSkillDate, end: selectedSkillDate }, today) ? selectedSkillDate : today;
  const custom = { start: periodQuery.start ?? "", end: periodQuery.end ?? "" };
  const period = validPeriod(custom, today) ? custom : trailingDays(periodQuery.days === 30 ? 30 : 7, today);
  const startMs = Date.parse(period.start),
    endMs = Date.parse(period.end) + dayMs;
  const days = (endMs - startMs) / dayMs;
  const requested = panel?.tab ?? (trace.trace
    ? "traces"
    : route.tab && companyTabs.includes(route.tab)
      ? route.tab
      : "overview");
  const cfgKey = ["company-config", token];
  const catalogKey = ["company-models", token];
  const liveConfig = useQuery<Configuration>({
    queryKey: cfgKey,
    refetchInterval: (q) => workspaceRetryInterval(q.state.error, configPollInterval(q.state.data)),
    enabled: !route.demo && (!settingsOnly || experience.can_manage),
    retry: false,
    queryFn: ({ signal }) =>
      apiClient.get<Configuration>("/lens/company/config", {
        accessToken: token,
        signal, timeoutMs: 20_000,
      }),
  });
  const models = useQuery({
    queryKey: catalogKey,
    enabled: !route.demo && (!settingsOnly || experience.can_manage),
    retry: false,
    queryFn: ({ signal }) => apiClient.get<Models>("/lens/company/models", { accessToken: token, signal, timeoutMs: 15_000 }),
    refetchInterval: (q) => modelDialog || q.state.data?.status === "loading" ? 5000 : 60000,
  });
  const settingsData = accessDenied(liveConfig.error) ? undefined : liveConfig.data;
  const savedConfig = route.demo
    ? demoStatus === "off"
      ? { ...sampleConfig, model: "", embedding_model: "", efficient_model: "", smart_model: "" }
      : sampleConfig
    : settingsData?.config;
  const background = route.demo ? demoBackground : savedConfig?.background_analysis !== false;
  const catalog = route.demo ? demoModels : models.data;
  const missing = missingModels(savedConfig ?? traceOnlyConfig, catalog);
  const modeled = !!savedConfig && !missing.length;
  const modelsLocked = !!savedConfig && missing.length > 0;
  const active = modelsLocked && requiresModels(requested) ? "overview" : requested;
  const conf = savedConfig ?? (active === "traces" ? traceOnlyConfig : undefined);
  const showsCharts = active === "overview" || active === "work";
  const needsDashboard = modeled && (showsCharts || active === "insights");
  const recentSample = route.demo ? undefined : settingsData?.recent_sample;
  const supportsHistory = settingsData?.analysis_since_ms !== undefined;
  const analysisSince = savedConfig?.include_past_sessions ? 0 : settingsData?.analysis_since_ms;
  const recentProcessed = recentSample?.processed;
  useEffect(() => {
    if (recentProcessed) {
      void cache.invalidateQueries({ queryKey: ["company-dashboard", token] });
      void cache.invalidateQueries({ queryKey: ["company-breakdown", token] });
      void cache.invalidateQueries({ queryKey: ["company-work-models", token] });
      void cache.invalidateQueries({ queryKey: ["company-work-pending", token] });
    }
  }, [cache, token, recentProcessed]);
  const sample = useMemo(() => (route.demo ? companyDemo(now) : null), [route.demo, now]);
  const query = (s: string) => ({
    queryKey: ["company-dashboard", token, s, startMs, endMs, route.demo],
    enabled: !route.demo,
    retry: false,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      apiClient.get<DashboardResponse>("/lens/company/dashboard", {
        accessToken: token,
        signal, timeoutMs: 30_000,
        query: { scope: s, start: period.start, end: period.end, work_models: false },
      }),
    refetchInterval: (q: { state: { data?: DashboardResponse; error: unknown } }) =>
      workspaceRetryInterval(q.state.error, q.state.data?.exact?.ready === false ? 5000 : q.state.data ? 60_000 : false),
  });
  const needsSignalCounts = active === "signals" && !!conf?.signals.length;
  const live = useQuery({ ...query(scope), enabled: !route.demo && (needsDashboard || needsSignalCounts) });
  const demo = useMemo(
    () => (sample && conf ? demoDashboard(sample, scope, startMs, endMs, conf, modeled, now) : null),
    [sample, scope, startMs, endMs, conf, modeled, now],
  );
  const usageDenied = accessDenied(liveConfig.error) || accessDenied(live.error);
  const dashboard = usageDenied ? undefined : live.data;
  const data = demo?.dashboard ?? completedDashboard(dashboard);
  const range = { scope, start: period.start, end: period.end };
  const first = useQuery<Breakdown>({
    queryKey: ["company-breakdown", token, range],
    enabled: !route.demo && modeled && showsCharts && !data && !usageDenied,
    retry: false,
    staleTime: 15_000,
    refetchInterval: (q) => dashboard?.exact?.ready === false && !q.state.data?.billing ? 15_000 : false,
    queryFn: ({ signal }) => apiClient.get<Breakdown>("/lens/company/breakdown", { accessToken: token, signal, timeoutMs: 20_000, query: range }),
  });
  const showingWorkTypes = !route.demo && active === "work" && !!data && (params.group_by === "work" || (!params.group_by && !hasModelBreakdown(data)));
  const pendingWork = useQuery({
    queryKey: ["company-work-pending", token, range],
    enabled: showingWorkTypes,
    staleTime: 60_000,
    refetchInterval: 60_000,
    queryFn: ({ signal }) => apiClient.get<{ sessions: number }>("/lens/company/work-pending", { accessToken: token, signal, timeoutMs: 30_000, query: range }),
  });
  const workModels = useQuery({
    queryKey: ["company-work-models", token, range],
    enabled: showingWorkTypes,
    retry: false,
    staleTime: 60_000,
    refetchInterval: 60_000,
    queryFn: ({ signal }) => apiClient.get<Record<string,string>>("/lens/company/work-models", { accessToken: token, signal, timeoutMs: 30_000, query: range }),
  });
  const save = async (next: Config, analyzeRecent = false) => {
    if (route.demo) {
      setSampleConfig(next);
      writeDemoState(browserDemoStorage(), "company-settings", next);
    } else {
      const revision = settingsData?.revision;
      const confirmed = await apiClient.put<Configuration | undefined>("/lens/company/config", {
        accessToken: token,
        timeoutMs: 30_000,
        body: { config: next, revision, return_config: true, ...(analyzeRecent && { analyze_recent: true }) },
      }).catch(async (error: unknown) => {
        if (error instanceof ApiError && error.status < 500 && error.status !== 409) throw error;
        const check = await liveConfig.refetch();
        if (check.isSuccess && revision !== undefined && check.data.revision > revision
          && isEqual(check.data.config, next) && (!analyzeRecent || check.data.recent_sample)) return check.data;
        if (error instanceof ApiError) throw error;
        throw new Error("Could not confirm the save. Check your selections and try again.");
      });
      if (confirmed) {
        await cache.cancelQueries({ queryKey: cfgKey });
        cache.setQueryData<Configuration>(cfgKey, (previous) => ({ ...previous, ...confirmed }));
      }
      const refreshSettings = Promise.all([cache.invalidateQueries({ queryKey: cfgKey }), cache.invalidateQueries({ queryKey: ["workspace-experience", token] })]);
      if (!confirmed) await refreshSettings;
      void cache.invalidateQueries({ queryKey: ["company-work-models", token] });
      void cache.invalidateQueries({ queryKey: ["company-work-pending", token] });
      void cache.invalidateQueries({ queryKey: ["company-breakdown", token] });
      void cache.invalidateQueries({ queryKey: ["company-dashboard", token] });
    }
  };
  const saveBackground = useMutation({
    mutationFn: (next: Config) => save(next),
    onSuccess: () => { void cache.invalidateQueries({ queryKey: ["company-skills", token] }); },
  });
  const options = useMemo(() => {
    if (!experience.can_scope) return [{ value: "self", label: experience.name ?? "My usage" }];
    const org = scope === "all" ? data : undefined;
    const teams = sample ? [...new Set(sample.map((r) => r.team))] : Object.keys(org?.groups.teams ?? {});
    const users = sample ? [...new Set(sample.map((r) => r.person))] : Object.keys(org?.groups.users ?? {});
    return [
      {
        value: "all",
        label: active === "opportunities" ? "Everyone" : "All users",
        caption: (sample || org) ? users.filter((v) => v !== "Unattributed").length + " people" : undefined,
      },
      ...teams
        .filter((v) => v !== "Unattributed")
        .map((v) => ({
          value: "team:" + v,
          label: teamDisplayName(org, v),
          caption: org?.team_orgs?.[v],
        }))
        .sort((a, b) => a.label.localeCompare(b.label)),
      ...users
        .filter((v) => v !== "Unattributed")
        .map((v) => ({
          value: "user:" + v,
          label: userDisplayName(org, v),
          caption:
            v === experience.user_id || (route.demo && v === "Alex Morgan")
              ? "You"
              : (sample?.find((e) => e.person === v)?.team ?? (userContext(org, v) || undefined)),
        }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    ];
  }, [sample, data, scope, experience, route.demo, active]);
  const navigate = (tab: LensTab) => {
    if (modelsLocked && requiresModels(tab)) return;
    route.setTab(tab);
    if (tab !== "traces") {
      trace.openTrace(null);
      if (params.match) void setParams({ match: null, internal: null, chats_only: null });
    }
    host.navigation?.onNavigate();
  };
  const choosePeriod = (next: { start: string; end: string }) => {
    void setPeriod({ ...next, days: null });
    void setParams({ from: null, to: null });
    trace.openTrace(null);
  };
  const chooseScope = (s: string) => {
    if (!experience.can_scope) return;
    trace.openTrace(null);
    void setScope(s);
  };
  const picker = (
    <UserPicker value={scope} options={options} change={chooseScope} fixed={!experience.can_scope}
      label={active === "opportunities" ? "Skill audience" : undefined}
      lookup={route.demo ? undefined : active === "opportunities"
        ? { token, path: "/lens/admin/company/skills/audiences", query: { date: skillDate } }
        : { token, path: "/lens/admin/company/directory", query: { start: period.start, end: period.end, gateway: active !== "traces" } }} />
  );
  const nav = {
    company: {
      modelsLocked,
      label: "User",
      value: scope,
      options,
      onSelect: chooseScope,
      picker: !showingSpendConcept && active !== "signals" && (modeled || active === "traces" || scope !== "all") ? picker : null,
    },
    activity: "idle" as const,
    workers: null,
    canViewSignals: true,
    canViewInvestigations: false,
    onNavigate: navigate,
  };
  const [kind, ...rest] = (params.match ?? "").split(":");
  const filter = rest.join(":");
  const openMatches = (kind: string, key: string) => {
    view?.openTraces("company");
    trace.openTrace(null);
    void setParams({ match: kind + ":" + key, from: null, to: null, q: null, agent: null, status: null, internal: null, chats_only: null });
  };
  const openTrace = (id: string, ref: string) => {
    navigate("traces");
    trace.openTrace({ traceId: id, traceRef: ref });
  };
  const base = useTracesApi(token);
  const updated = data?.updated ?? 0;
  const traceApi = useMemo(
    () =>
      conf
        ? companyTraces(
            base,
            token,
            { scope, start: period.start, end: period.end, match: params.match, updated },
            sample && demo ? { rows: sample, index: demo.index } : null,
            conf,
          )
        : null,
    [base, token, scope, period.start, period.end, params.match, updated, sample, demo, conf],
  );
  const [pageActions, setPageActions] = useState<HTMLDivElement | null>(null);
  const refresh = () => (conf ? void live.refetch() : void liveConfig.refetch());
  const showModels = () => setModelDialog(true);
  const traceCache = useMemo(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    [token, scope, params.match, route.demo],
  );
  useEffect(() => () => traceCache.clear(), [traceCache]);
  const loading = !conf || (needsDashboard && !data);
  const failed = !route.demo && ((!conf && liveConfig.errorUpdatedAt > 0) || (needsDashboard && !data && live.errorUpdatedAt > 0 && !live.isSuccess));
  const loadingOverview = active === "overview" && needsDashboard && loading && !failed
    ? { progress: preparationStatus(dashboard), pause: settingsData?.analysis_pause }
    : undefined;
  const canManage = experience.can_manage;
  const configStatus = liveConfig.isError
    ? <WorkspaceReadError title="Lens couldn’t load analysis settings" error={liveConfig.error} admin={canManage} retry={refresh} />
    : <p role="status" className="text-sm text-muted-foreground">Loading workspace settings…</p>;
  const savedSignals = (kind?: "decision" | "metadata") => savedConfig && traceApi ? (
    <TracesApiContext.Provider value={traceApi}>
      <Signals
        config={savedConfig}
        kind={kind}
        counts={data?.signals}
        analyzed={data && Object.entries(data.groups.work ?? {}).reduce((sum, [name, row]) =>
          ["Gateway only", "Awaiting analysis", "Not classified"].includes(name) ? sum : sum + (row.traces ?? row.sessions), 0)}
        openSetup={showModels}
        save={(next) => save({ ...(route.demo ? sampleConfig : savedConfig), signals: next.signals })}
        demo={route.demo}
        manage={canManage}
        openTraces={active === "signals" && !kind ? (id) => openMatches("signal", id) : undefined}
      />
    </TracesApiContext.Provider>
  ) : configStatus;
  const modelSignals = savedConfig?.signals.some((s) => s.kind === "decision") ? savedSignals("decision") : undefined;
  const signalRules = savedConfig && traceApi ? savedSignals("metadata") : <>{liveConfig.isError && <AlertRuleSettings />}{configStatus}</>;
  const settingsPage = active === "settings" && (
    <>
      <LensSettings
        {...settingsOnly}
        canManageAccess={canManage}
        canDeleteTraces={canManage && !route.demo}
        models={canManage && (
          <>
            {!route.demo && <GatewayConnection />}
            {savedConfig ? <>
              <section className="space-y-3 rounded-lg border p-5">
                <h2 className="font-semibold">Analysis models</h2>
                <p className="text-sm text-muted-foreground">
                  {modeled ? "All four model roles are configured." : "Still needed: " + missing.map((role) => role.label).join(", ")}
                </p>
                <Button variant="outline" size="sm" onClick={showModels}>Configure models</Button>
                {route.demo && modeled && (
                  <Button variant="ghost" size="sm" onClick={() => void setDemoStatus("off")}>Preview without models</Button>
                )}
              </section>
              <section className="space-y-2 rounded-lg border p-5">
                <div className="flex items-start justify-between gap-6">
                  <div className="space-y-1">
                    <h2 id="background-analysis" className="font-semibold">Background analysis</h2>
                    <p id="background-analysis-description" className="max-w-2xl text-sm text-muted-foreground">
                      {!modeled
                        ? "Not configured. Set up all four analysis models to use background analysis."
                        : background
                          ? "Lens uses your analysis models to classify Work and discover Potential Skills. Turning this off pauses new analysis without removing existing results."
                          : "Paused. New Work classification and Potential Skills discovery are paused. Existing results stay available."}
                    </p>
                  </div>
                  <Switch
                    aria-labelledby="background-analysis"
                    aria-describedby="background-analysis-description"
                    disabled={!modeled || saveBackground.isPending}
                    checked={modeled && background}
                    onCheckedChange={(next) => {
                      if (route.demo) {
                        setDemoBackground(next);
                        writeDemoState(browserDemoStorage(), "company-background", next);
                      } else {
                        saveBackground.mutate({ ...savedConfig, background_analysis: next });
                      }
                    }}
                  />
                </div>
                {saveBackground.isError && <p role="alert" className="text-sm text-destructive">Could not save background analysis. Try again.</p>}
              </section>
            </> : configStatus}
          </>
        )}
        signals={canManage && (
          <>
            <SignalSettings section="signals" additionalSignals={modelSignals} />
            {signalRules}
            <SlackIntegration />
            <SignalSettings section="slack" />
          </>
        )}
        categories={canManage && (savedConfig ? (
          <section className="space-y-3 rounded-lg border p-5">
            <h2 className="font-semibold">Work categories</h2>
            <p className="text-sm text-muted-foreground">Choose the categories Lens can assign to work.</p>
            <Button variant="outline" size="sm" onClick={() => setCategories(true)}>Edit categories</Button>
          </section>
        ) : configStatus)}
      />
      {categories && savedConfig && <Categories config={savedConfig} save={save} close={() => setCategories(false)} />}
      {modelDialog && savedConfig && modelSetup(savedConfig)}
    </>
  );
  function modelSetup(config: Config) {
    return (
      <ModelSetup
        config={config}
        models={catalog ?? noModels}
        catalogState={catalog?.status ?? (catalog ? "ready" : models.isError ? "failed" : "loading")}
        includeHistory={background && !!analysisSince}
        sampleLimit={background && !supportsHistory && !recentSample?.size ? settingsData?.sample_limit : undefined}
        save={async (next, analyzeRecent) => {
          await save(next, analyzeRecent);
          if (route.demo) await setDemoStatus("on");
        }}
        demo={route.demo}
        canManage={canManage}
        close={() => setModelDialog(false)}
        refresh={async () => {
          await api.refreshGateway();
          await models.refetch({ throwOnError: true });
        }}
      />
    );
  }
  const signalsPage = active === "signals" && (
    <>
      <SignalsPage
        showActivity={experience.canReadGlobalSignals && scope === "all" && !usageDenied}
        canConfigure={canManage}
        showAllUsers={experience.canReadGlobalSignals && scope !== "all" && !usageDenied ? () => chooseScope("all") : undefined}
        savedSignals={savedConfig?.signals.length ? savedSignals() : !savedConfig ? configStatus : undefined}
        modelSignals={modelSignals}
        ruleSettings={signalRules}
        filters={(!!savedConfig?.signals.length || scope !== "all") && (
          <div className="lens-company-controls">{picker}<DateRange period={period} today={today} apply={choosePeriod} /></div>
        )}
      />
      {modelDialog && conf && modelSetup(conf)}
    </>
  );
  if (panel) return panel.tab === "signals" ? signalsPage : settingsPage;
  return (
    <OnboardingProvider
      value={{
        readOnly: !experience.can_manage,
        canViewInvestigations: false,
        canInvestigate: experience.can_manage,
        canMintTracingKey: canManage && !route.demo,
        connect: showModels,
        create: showModels,
        openTrace: (r) => trace.openTrace({ traceId: r.trace_id, traceRef: r.trace_ref }),
      }}
    >
      <main
        className={
          "lens-workspace lens-shell relative flex h-full min-h-0 w-full min-w-0 flex-1 bg-background " +
          (host.surface === "embedded" ? "lens-embedded" : "")
        }
      >
        <LensPageActionsContext.Provider value={{ actionsTarget: pageActions, tab: active }}>
          <Tabs.Root
            value={active}
            orientation="vertical"
            onValueChange={(v) => navigate(v as LensTab)}
            className="@container/lens-frame flex min-h-0 min-w-0 flex-1"
          >
            {host.gatewayFrameNavigation ? (
              <GatewayFrameNavigation {...nav} activeTab={active} />
            ) : (
              <LensSidebar {...nav} />
            )}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <header className="lens-workspace-header lens-mobile-navigation">
                <div className="flex min-w-0 items-center gap-3">
                  <h1 className="truncate text-base font-semibold">{LENS_TABS[active]}</h1>
                  {active === "signals" && <LensPageHelp page="signals" />}
                </div>
                <div className="lens-company-controls">
                  {host.gatewayFrameNavigation && nav.company.picker}
                  {!showingSpendConcept && active !== "signals" && active !== "settings" && active !== "connectors" && active !== "opportunities" && (
                    <DateRange period={period} today={today} apply={choosePeriod} />
                  )}
                  {toggle}
                  <ViewSwitch />
                </div>
              </header>
              <div className="lens-page-toolbar">
                <div ref={setPageActions} data-lens-page-actions role="group" aria-label="Page actions"
                  className="ml-auto flex max-w-full flex-wrap items-center gap-2" />
              </div>
              <div className="flex min-h-0 flex-1 flex-col overflow-auto bg-card">
                {(failed || loading) && !usageDenied && showsCharts && (loadingOverview || first.data?.rows?.length) ? (
                  <div className="mx-auto w-full max-w-[1500px] space-y-4 px-[var(--lens-page-gutter)] pt-5">
                    <FirstBreakdown data={first.data} workPage={active === "work"} groupBy={params.group_by} viewWork={() => navigate("work")}
                      openMatches={openMatches} openTrace={openTrace} loadingOverview={loadingOverview} />
                  </div>
                ) : null}
                {!loadingOverview && active !== "work" && (failed || loading) && needsDashboard && settingsData?.analysis_pause && (
                  <div className="px-[var(--lens-page-gutter)] pt-3 text-sm text-muted-foreground">
                    <DecisionModelPause pause={settingsData.analysis_pause} />
                  </div>
                )}
                {active === "settings" ? settingsPage : active === "signals" ? signalsPage : failed ? (
                  <div className="p-5">
                    <WorkspaceReadError
                      title={conf ? "Usage couldn’t load for this date range" : "Lens couldn’t load analysis settings"}
                      error={conf ? live.error : liveConfig.error}
                      admin={experience.can_manage}
                      retry={refresh}
                    >
                      {conf && needsDashboard && days > 7 && (
                        <Button variant="link" onClick={() => choosePeriod(trailingDays(7, today))}>View last 7 days</Button>
                      )}
                      {active !== "traces" && (
                        <Button variant="link" onClick={() => navigate("traces")}>Open traces</Button>
                      )}
                    </WorkspaceReadError>
                  </div>
                ) : loading ? (
                  !loadingOverview && <p role="status" className="p-5 text-sm text-muted-foreground">
                    {!conf ? "Loading workspace settings…" : preparationStatus(dashboard) ?? (first.data?.rows?.length && needsDashboard ? "Loading usage details…" : "Loading company usage…")}
                  </p>
                ) : (
                  <>
                    {active === "connectors" ? (
                      <ConnectorsView demo={route.demo} onExitDemo={onExitDemo} />
                    ) : active === "traces" && traceApi ? (
                      <>
                        <div className="px-[var(--lens-page-gutter)]">
                          {params.match && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => void setParams({ match: null, internal: null, chats_only: null })}
                            >
                              {kind === "signal"
                                ? (conf.signals.find((s) => s.id === filter)?.name ?? filter)
                                : kind === "opportunity" ? insightTitle(filter) : filter}{" "}
                              · Clear filter ×
                            </Button>
                          )}
                        </div>
                        <QueryClientProvider client={traceCache}>
                          <TracesApiContext.Provider value={traceApi}>
                            <AgentTracesPage
                              accessToken={token}
                              companyRange={{
                                hours: days * 24,
                                anchorMs: endMs,
                              }}
                              isActive
                              canViewFindings={false}
                              companySignals={modeled ? {
                                threshold: 0.9,
                                model: conf.model,
                                signals: conf.signals.map((s) => ({
                                  id: s.id,
                                  name: s.name,
                                  question: s.kind === "decision" ? s.question : s.name,
                                  ...(s.kind === "decision" ? { threshold: s.threshold, answer: s.answer } : {}),
                                })),
                              } : undefined}
                              readOnly
                            />
                          </TracesApiContext.Provider>
                        </QueryClientProvider>
                      </>
                    ) : (
                      <div className="mx-auto w-full max-w-[1500px] space-y-4 px-[var(--lens-page-gutter)] py-5">
                        {route.demo && active === "overview" && !showingSpendConcept && <Button variant="outline" size="sm" onClick={() => void setSpendConcept(true)}>Preview spend insights concept</Button>}
                        {showingSpendConcept && <SpendConcept exit={() => void setSpendConcept(null)} />}
                        {!showingSpendConcept && !modeled && active === "overview" && traceApi && (
                          <SetupOverview missing={missing} canManage={experience.can_manage} openSetup={showModels}
                            openTraces={() => navigate("traces")} openTrace={openTrace} api={traceApi}
                            scopeKey={[token, scope, route.demo]} startMs={startMs} endMs={endMs} />
                        )}
                        {!showingSpendConcept && data && modeled && showsCharts && (
                          <UsageCharts
                            data={workModels.data && active === "work" ? { ...data, work_top_models: workModels.data } : data}
                            pendingSessions={route.demo ? data.groups.work?.["Awaiting analysis"]?.sessions : pendingWork.data?.sessions}
                            workModelsStatus={route.demo || workModels.data || Object.keys(data.work_top_models ?? {}).length > 0 ? undefined : workModels.isError ? "failed" : "loading"}
                            retryWorkModels={() => void workModels.refetch()}
                            analysisPause={settingsData?.analysis_pause}
                            background={background}
                            workOnly={active === "work"}
                            days={days}
                            startMs={startMs}
                            scope={scope}
                            navigate={navigate}
                            onModel={(m) => openMatches("model", m)}
                            onTrace={(s) => openTrace(s.id, s.ref)}
                            canScope={experience.can_scope}
                            onTeam={chooseScope}
                            onWork={(w) => openMatches("work", w)}
                            onEdit={experience.can_manage ? () => {
                              settingsRoute.select("categories");
                              navigate("settings");
                            } : undefined}
                            onExport={route.demo || host.autorouters ? () => setAutorouter(true) : undefined}
                          />
                        )}
                        {active === "insights" && data && (
                          <Insights data={data} openTraces={(key) => openMatches("opportunity", key)} />
                        )}
                        {active === "opportunities" && (
                          <PotentialSkills scope={scope} token={token} today={today} date={skillDate} setDate={setSkillDate} sample={sample} openTrace={openTrace} />
                        )}
                      </div>
                    )}
                    {autorouter && data && (
                      <AutorouterExport
                        rows={Object.entries(data.groups.work ?? {}).flatMap(([work, row]) => {
                          const average = averageDifficulty(row);
                          return average === null || !isWorkCategory(work) || work === "Other" ? [] : [{ work, average, sessions: row.sessions, spend: row.spend, input: row.input, output: row.output, cached: row.cached }];
                        }).sort((a, b) => b.average - a.average)}
                        scope={scope}
                        decisionModel={conf.model}
                        team={scope.startsWith("team:") ? scope.slice(5) : scope.startsWith("user:") && data.user_teams?.[scope.slice(5)]?.length === 1 ? data.user_teams[scope.slice(5)][0] : undefined}
                        gateway={route.demo ? undefined : host.autorouters}
                        close={() => setAutorouter(false)}
                      />
                    )}
                    {modelDialog && modelSetup(conf)}
                  </>
                )}
              </div>
            </div>
          </Tabs.Root>
        </LensPageActionsContext.Provider>
      </main>
    </OnboardingProvider>
  );
}
