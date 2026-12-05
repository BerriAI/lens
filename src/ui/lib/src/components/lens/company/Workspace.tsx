"use client";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { parseAsString, parseAsStringLiteral, useQueryState, useQueryStates, parseAsInteger } from "nuqs";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { Tabs } from "@base-ui/react/tabs";
import { Button } from "../../ui/button";
import { useLensHost } from "../../../host/LensHost";
import { apiClient } from "../../../lib/http/requests";
import { LensSidebar } from "../LensSidebar";
import { GatewayFrameNavigation } from "../GatewayFrameNavigation";
import { LensPageActionsContext } from "../ui/LensPageHeader";
import { useLensRoute, LENS_TABS, type LensTab } from "../route";
import { useLensAccessToken } from "../data/LensServices";
import { useTracesApi, TracesApiContext } from "../traces/api";
import { useOpenTraceRouting } from "../traces/routing";
import AgentTracesPage from "../traces/list/AgentTracesPage";
import { FirstBreakdown, UsageCharts, Opportunities } from "./Charts";
import { Categories, ModelSetup, Signals } from "./ConfigPanels";
import { companyTraces } from "./traceService";
import { UserPicker } from "./UserPicker";
import "./company.css";
import { DateRange, dayMs, isoDay, trailingDays, validPeriod } from "./DateRange";
import { companyDemo, demoDashboard } from "./demo";
import {
  defaultConfig,
  type Config,
  type Configuration,
  type Experience,
  type Models,
  type Dashboard,
  type Breakdown,
} from "./types";
import { browserDemoStorage, readDemoState, writeDemoState } from "../data/demo/storage";
import { OnboardingProvider } from "../onboarding/OnboardingContext";

const companyTabs = ["overview", "work", "opportunities", "traces", "signals", "settings"];
const demoModels: Models = { decision: ["GPT Luna"], chat: ["Claude Haiku"] };
const daysParser = parseAsInteger.withDefault(7);
const demoState = parseAsStringLiteral(["on", "off"] as const);
export function CompanyWorkspace({
  experience,
  settings,
  toggle,
}: {
  experience: Experience;
  settings: ReactNode;
  toggle: ReactNode;
}) {
  const token = useLensAccessToken();
  const host = useLensHost();
  const route = useLensRoute();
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
    match: parseAsString,
    from: parseAsInteger,
    to: parseAsInteger,
  });
  const [modelDialog, setModelDialog] = useState(false);
  const [categories, setCategories] = useState(false);
  const [now] = useState(Date.now);
  const [sampleConfig, setSampleConfig] = useState<Config>(() => {
    const saved = readDemoState(browserDemoStorage(), "company-settings") as Config | null;
    return saved?.categories && saved?.signals
      ? saved
      : {
          ...defaultConfig,
          model: "GPT Luna",
          signals: [
            ...defaultConfig.signals,
            {
              id: "routine",
              name: "Routine work",
              kind: "decision",
              question: "Is the work routine and bounded?",
            },
          ],
        };
  });
  const today = isoDay(now);
  const custom = { start: periodQuery.start ?? "", end: periodQuery.end ?? "" };
  const period = validPeriod(custom, today) ? custom : trailingDays(periodQuery.days === 30 ? 30 : 7, today);
  const startMs = Date.parse(period.start),
    endMs = Date.parse(period.end) + dayMs;
  const days = (endMs - startMs) / dayMs;
  const active = trace.trace
    ? "traces"
    : route.tab && companyTabs.includes(route.tab)
      ? route.tab
      : "overview";
  const needsDashboard = active === "overview" || active === "work" || active === "opportunities";
  const cfgKey = ["company-config", token];
  const catalogKey = ["company-models", token];
  const liveConfig = useQuery<Configuration>({
    queryKey: cfgKey,
    refetchInterval: (q) => {
      const progress = q.state.data?.recent_sample;
      if (q.state.data?.analysis_pause) return Math.min(60_000, Math.max(5000, Date.parse(q.state.data.analysis_pause.retry_at) - Date.now()));
      return progress && progress.processed < progress.size ? 5000 : 60_000;
    },
    enabled: !route.demo,
    retry: false,
    queryFn: ({ signal }) =>
      apiClient.get<Configuration>("/lens/company/config", {
        accessToken: token,
        signal, timeoutMs: 20_000,
      }),
  });
  const models = useQuery({
    queryKey: catalogKey,
    enabled: !route.demo,
    retry: false,
    queryFn: ({ signal }) => apiClient.get<Models>("/lens/company/models", { accessToken: token, signal, timeoutMs: 15_000 }),
    refetchInterval: modelDialog ? 5000 : 60000,
  });
  const savedConfig = route.demo
    ? demoStatus === "off"
      ? { ...sampleConfig, model: "" }
      : sampleConfig
    : liveConfig.data?.config;
  const conf = savedConfig ?? (active === "traces" ? { model: "", signals: [], categories: [] } : undefined);
  const catalog = route.demo ? demoModels : models.data;
  const modeled = !!conf?.model && (!catalog || [...catalog.chat, ...catalog.decision].includes(conf.model));
  const recentSample = route.demo ? undefined : liveConfig.data?.recent_sample;
  const recentProcessed = recentSample?.processed;
  useEffect(() => {
    if (recentProcessed) {
      void cache.invalidateQueries({ queryKey: ["company-dashboard", token] });
      void cache.invalidateQueries({ queryKey: ["company-breakdown", token] });
      void cache.invalidateQueries({ queryKey: ["company-work-models", token] });
    }
  }, [cache, token, recentProcessed]);
  const sample = useMemo(() => (route.demo ? companyDemo(now) : null), [route.demo, now]);
  const query = (s: string) => ({
    queryKey: ["company-dashboard", token, s, startMs, endMs, route.demo],
    enabled: !route.demo,
    retry: false,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      apiClient.get<Dashboard>("/lens/company/dashboard", {
        accessToken: token,
        signal, timeoutMs: 30_000,
        query: { scope: s, start: period.start, end: period.end, work_models: false },
      }),
    refetchInterval: 60000,
  });
  const live = useQuery({ ...query(scope), enabled: !route.demo && (needsDashboard || active === "signals" || (active === "traces" && experience.can_scope)) });
  const directory = useQuery({
    ...query("all"),
    enabled: !route.demo && active !== "settings" && experience.can_scope && scope !== "all",
  });
  const demo = useMemo(
    () => (sample && conf ? demoDashboard(sample, scope, startMs, endMs, conf, modeled, now) : null),
    [sample, scope, startMs, endMs, conf, modeled, now],
  );
  const data = demo?.dashboard ?? live.data;
  const range = { scope, start: period.start, end: period.end };
  const first = useQuery({
    queryKey: ["company-breakdown", token, range],
    enabled: !route.demo && (active === "overview" || active === "work") && !data,
    retry: false,
    staleTime: 15_000,
    queryFn: ({ signal }) => apiClient.get<Breakdown>("/lens/company/breakdown", { accessToken: token, signal, timeoutMs: 20_000, query: range }),
  });
  const workModels = useQuery({
    queryKey: ["company-work-models", token, range],
    enabled: !route.demo && active === "work",
    retry: false,
    staleTime: 60_000,
    refetchInterval: 60_000,
    queryFn: ({ signal }) => apiClient.get<Record<string,string>>("/lens/company/work-models", { accessToken: token, signal, timeoutMs: 30_000, query: range }),
  });
  const save = async (next: Config, analyzeRecent = false) => {
    if (route.demo) {
      setSampleConfig(next);
      writeDemoState(browserDemoStorage(), "company-settings", next);
      if (next.model) await setDemoStatus("on");
    } else {
      await apiClient.put("/lens/company/config", {
        accessToken: token,
        body: { config: next, revision: liveConfig.data?.revision, ...(analyzeRecent && { analyze_recent: true }) },
      });
      await cache.invalidateQueries({ queryKey: cfgKey });
      void cache.invalidateQueries({ queryKey: ["company-work-models", token] });
      void cache.invalidateQueries({ queryKey: ["company-breakdown", token] });
      void cache.invalidateQueries({ queryKey: ["company-dashboard", token] });
    }
  };
  const options = useMemo(() => {
    if (!experience.can_scope) return [{ value: "self", label: experience.name ?? "My usage" }];
    const org = scope === "all" ? data : directory.data;
    const teams = sample ? [...new Set(sample.map((r) => r.team))] : Object.keys(org?.groups.teams ?? {});
    const users = sample ? [...new Set(sample.map((r) => r.person))] : Object.keys(org?.groups.users ?? {});
    return [
      {
        value: "all",
        label: "All users",
        caption: (sample || org) ? users.filter((v) => v !== "Unattributed").length + " people" : undefined,
      },
      ...teams
        .filter((v) => v !== "Unattributed")
        .sort()
        .map((v) => ({ value: "team:" + v, label: v })),
      ...users
        .filter((v) => v !== "Unattributed")
        .sort()
        .map((v) => ({
          value: "user:" + v,
          label: v,
          caption:
            v === experience.user_id || (route.demo && v === "Alex Morgan")
              ? "You"
              : (sample?.find((e) => e.person === v)?.team ?? org?.user_teams?.[v]?.join(", ")),
        })),
    ];
  }, [sample, data, scope, directory.data, experience, route.demo]);
  const navigate = (tab: LensTab) => {
    route.setTab(tab);
    if (tab !== "traces") {
      trace.openTrace(null);
      void setParams({ match: null });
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
    <UserPicker value={scope} options={options} change={chooseScope} fixed={!experience.can_scope} />
  );
  const nav = {
    company: {
      label: "User",
      value: scope,
      options,
      onSelect: chooseScope,
      picker,
    },
    activity: "idle" as const,
    workers: null,
    canViewAlerts: false,
    canViewInvestigations: false,
    onNavigate: navigate,
  };
  const [kind, ...rest] = (params.match ?? "").split(":");
  const filter = rest.join(":");
  const openMatches = (kind: string, key: string) => {
    trace.openTrace(null);
    void setParams({ match: kind + ":" + key, from: null, to: null });
    route.setTab("traces");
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
  const openOp = (key: string) => openMatches("opportunity", key);
  const traceCache = useMemo(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    [token, scope, params.match, route.demo],
  );
  useEffect(() => () => traceCache.clear(), [traceCache]);
  const loading = !conf || (needsDashboard && !data);
  const failed = !route.demo && ((!conf && liveConfig.isError) || (needsDashboard && !data && live.isError));
  return (
    <OnboardingProvider
      value={{
        readOnly: !experience.can_manage,
        canViewInvestigations: false,
        canInvestigate: experience.can_manage,
        canMintTracingKey: false,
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
                <h1 className="text-base font-semibold">{LENS_TABS[active]}</h1>
                <div className="lens-company-controls">
                  {active !== "settings" && (
                    <>
                      {host.gatewayFrameNavigation && picker}
                      <DateRange period={period} today={today} apply={choosePeriod} />
                    </>
                  )}
                  {toggle}
                </div>
              </header>
              <div className="lens-page-toolbar"><div ref={setPageActions} className="ml-auto" /></div>
              <div className="flex min-h-0 flex-1 flex-col overflow-auto bg-card">
                {(failed || loading) && (active === "overview" || active === "work") && first.data?.rows?.length ? (
                  <div className="mx-auto w-full max-w-[1500px] px-[var(--lens-page-gutter)] pt-5">
                    <FirstBreakdown data={first.data} openWork={(name) => openMatches("work", name)} />
                  </div>
                ) : null}
                {failed ? (
                  <div role="alert" className="p-5">
                    {conf ? "Company usage could not be loaded for this date range." : "Analysis settings could not be loaded."}{" "}
                    <Button variant="outline" onClick={refresh}>
                      Retry
                    </Button>
                    {conf && needsDashboard && days > 7 && (
                      <Button variant="link" onClick={() => choosePeriod(trailingDays(7, today))}>View last 7 days</Button>
                    )}
                    {conf && needsDashboard && (
                      <Button variant="link" onClick={() => navigate("traces")}>Open traces</Button>
                    )}
                  </div>
                ) : loading ? (
                  <p role="status" className="p-5 text-sm text-muted-foreground">
                    {first.data?.rows?.length && (active === "overview" || active === "work") ? "Loading usage details…" : "Loading company usage…"}
                  </p>
                ) : (
                  <>
                    {active === "traces" && traceApi ? (
                      <>
                        <div className="px-[var(--lens-page-gutter)]">
                          {params.match && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => void setParams({ match: null })}
                            >
                              {kind === "signal"
                                ? (conf.signals.find((s) => s.id === filter)?.name ?? filter)
                                : filter}{" "}
                              · Clear filter ×
                            </Button>
                          )}
                        </div>
                        <QueryClientProvider client={traceCache}>
                          <TracesApiContext.Provider value={traceApi}>
                            <AgentTracesPage
                              accessToken={token}
                              canDeleteTraces={!route.demo && experience.can_manage && scope === "all"}
                              companyRange={{
                                hours: days * 24,
                                anchorMs: endMs,
                              }}
                              isActive
                              canViewFindings={false}
                              companySignals={{
                                threshold: 0.9,
                                model: conf.model,
                                signals: conf.signals.map((s) => ({
                                  id: s.id,
                                  name: s.name,
                                  question: s.kind === "decision" ? s.question : s.name,
                                  ...(s.kind === "decision" ? { threshold: s.threshold, answer: s.answer } : {}),
                                })),
                              }}
                              readOnly
                            />
                          </TracesApiContext.Provider>
                        </QueryClientProvider>
                      </>
                    ) : (
                      <div className="mx-auto w-full max-w-[1500px] space-y-4 px-[var(--lens-page-gutter)] py-5">
                        {data && (active === "overview" || active === "work") && (
                          <UsageCharts
                            data={workModels.data && active === "work" ? { ...data, work_top_models: workModels.data } : data}
                            workModelsStatus={route.demo || workModels.data || Object.keys(data.work_top_models ?? {}).length > 0 ? undefined : workModels.isError ? "failed" : "loading"}
                            retryWorkModels={() => void workModels.refetch()}
                            analysisPause={liveConfig.data?.analysis_pause}
                            recentSample={scope === "all" ? recentSample : undefined}
                            canSample={!!liveConfig.data?.sample_limit && scope === "all" && experience.can_manage}
                            workOnly={active === "work"}
                            days={days}
                            startMs={startMs}
                            modeled={modeled}
                            scope={scope}
                            navigate={navigate}
                            onModel={(m) => openMatches("model", m)}
                            onTrace={(s) => {
                              navigate("traces");
                              trace.openTrace({
                                traceId: s.id,
                                traceRef: s.ref,
                              });
                            }}
                            canScope={experience.can_scope}
                            openSetup={showModels}
                            onTeam={chooseScope}
                            onWork={(w) => openMatches("work", w)}
                            openTraces={openOp}
                            onEdit={experience.can_manage ? () => setCategories(true) : undefined}
                          />
                        )}
                        {data && active === "opportunities" && (
                          <Opportunities
                            data={data}
                            modeled={modeled}
                            openSetup={showModels}
                            openTraces={openOp}
                          />
                        )}
                        {active === "signals" && traceApi && (
                          <TracesApiContext.Provider value={traceApi}>
                            <Signals
                              config={conf}
                              counts={data?.signals}
                              analyzed={data && Object.entries(data.groups.work ?? {}).reduce((sum, [name, row]) =>
                                ["Gateway only", "Awaiting analysis", "Not classified"].includes(name) ? sum : sum + (row.traces ?? row.sessions), 0)}
                              openSetup={showModels}
                              save={save}
                              demo={route.demo}
                              manage={experience.can_manage}
                              openTraces={(s) => openMatches("signal", s)}
                            />
                          </TracesApiContext.Provider>
                        )}
                        {active === "settings" && (
                          <>
                            {settings}
                            {(experience.can_manage || route.demo) && (
                            <section className="space-y-3 rounded-lg border p-5">
                              <h2 className="font-semibold">Analysis models</h2>
                              <p className="text-sm text-muted-foreground">
                                {modeled ? conf.model : "No decision model configured"}
                              </p>
                              <Button variant="outline" size="sm" onClick={showModels}>
                                Configure models
                              </Button>
                              {route.demo && modeled && (
                                <Button variant="ghost" size="sm" onClick={() => void setDemoStatus("off")}>
                                  Preview without models
                                </Button>
                              )}
                            </section>
                            )}
                          </>
                        )}
                      </div>
                    )}
                    {categories && (
                      <Categories config={conf} save={save} close={() => setCategories(false)} />
                    )}
                    {modelDialog && (
                      <ModelSetup
                        config={conf}
                        models={catalog ?? { decision: [], chat: [] }}
                        catalogState={catalog ? "ready" : models.isError ? "failed" : "loading"}
                        sampleLimit={!recentSample?.size ? liveConfig.data?.sample_limit : undefined}
                        save={save}
                        demo={route.demo}
                        canManage={experience.can_manage}
                        close={() => setModelDialog(false)}
                        refresh={() => void models.refetch()}
                      />
                    )}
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
