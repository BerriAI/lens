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
import { UsageCharts, Opportunities } from "./Charts";
import { Categories, ModelSetup, Signals, ModelBanner } from "./ConfigPanels";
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
} from "./types";
import { browserDemoStorage, readDemoState, writeDemoState } from "../data/demo/storage";
import { OnboardingProvider } from "../onboarding/OnboardingContext";

const companyTabs = ["overview", "work", "opportunities", "traces", "signals", "settings"];
const demoModels: Models = { decision: ["GPT Luna"], chat: ["Claude Haiku"] };
const daysParser = parseAsInteger.withDefault(30);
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
  const period = validPeriod(custom, today) ? custom : trailingDays(periodQuery.days === 7 ? 7 : 30, today);
  const startMs = Date.parse(period.start),
    endMs = Date.parse(period.end) + dayMs;
  const days = (endMs - startMs) / dayMs;
  const cfgKey = ["company-config", token];
  const catalogKey = ["company-models", token];
  const liveConfig = useQuery({
    queryKey: cfgKey,
    enabled: !route.demo,
    queryFn: () =>
      apiClient.get<Configuration>("/lens/company/config", {
        accessToken: token,
      }),
  });
  const models = useQuery({
    queryKey: catalogKey,
    enabled: !route.demo,
    queryFn: () => apiClient.get<Models>("/lens/company/models", { accessToken: token }),
    refetchInterval: modelDialog ? 5000 : 60000,
  });
  const conf = route.demo
    ? demoStatus === "off"
      ? { ...sampleConfig, model: "" }
      : sampleConfig
    : liveConfig.data?.config;
  const catalog = route.demo ? demoModels : models.data;
  const modeled = !!conf?.model && !!catalog && [...catalog.chat, ...catalog.decision].includes(conf.model);
  const sample = useMemo(() => (route.demo ? companyDemo(now) : null), [route.demo, now]);
  const query = (s: string) => ({
    queryKey: ["company-dashboard", token, s, startMs, endMs, route.demo],
    enabled: !route.demo,
    queryFn: () =>
      apiClient.get<Dashboard>("/lens/company/dashboard", {
        accessToken: token,
        query: { scope: s, start: period.start, end: period.end },
      }),
    refetchInterval: 60000,
  });
  const live = useQuery(query(scope));
  const directory = useQuery({
    ...query("all"),
    enabled: !route.demo && experience.can_scope && scope !== "all",
  });
  const demo = useMemo(
    () => (sample && conf ? demoDashboard(sample, scope, startMs, endMs, conf, modeled, now) : null),
    [sample, scope, startMs, endMs, conf, modeled, now],
  );
  const data = demo?.dashboard ?? live.data;
  const active = trace.trace
    ? "traces"
    : route.tab && companyTabs.includes(route.tab)
      ? route.tab
      : "overview";
  const save = async (next: Config) => {
    if (route.demo) {
      setSampleConfig(next);
      writeDemoState(browserDemoStorage(), "company-settings", next);
      if (next.model) await setDemoStatus("on");
    } else {
      await apiClient.put("/lens/company/config", {
        accessToken: token,
        body: { config: next, revision: liveConfig.data?.revision },
      });
      await Promise.all([
        cache.invalidateQueries({ queryKey: cfgKey }),
        cache.invalidateQueries({ queryKey: ["company-dashboard", token] }),
      ]);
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
        caption: users.filter((v) => v !== "Unattributed").length + " people",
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
  const ready = !!data;
  const traceApi = useMemo(
    () =>
      ready && conf
        ? companyTraces(
            base,
            token,
            { scope, start: period.start, end: period.end, match: params.match, updated },
            sample && demo ? { rows: sample, index: demo.index } : null,
            conf,
          )
        : null,
    [base, token, scope, period.start, period.end, params.match, updated, sample, demo, conf, ready],
  );
  const [pageActions, setPageActions] = useState<HTMLDivElement | null>(null);
  const refresh = () => void Promise.all([live.refetch(), liveConfig.refetch(), models.refetch()]);
  const showModels = () => setModelDialog(true);
  const openOp = (key: string) => openMatches("opportunity", key);
  const traceCache = useMemo(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    [token, scope, params.match, route.demo],
  );
  useEffect(() => () => traceCache.clear(), [traceCache]);
  const loading = !data || !conf || !catalog;
  const failed = !route.demo && (live.isError || liveConfig.isError || models.isError);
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
                {toggle}
              </header>
              <div className="lens-page-toolbar" data-scoped="true">
                <div className="flex items-center gap-3 text-xs text-muted-foreground">
                  {active !== "settings" && (
                    <>
                      {host.gatewayFrameNavigation && picker}
                      <DateRange
                        period={period}
                        today={today}
                        apply={(next) => {
                          void setPeriod({ ...next, days: null });
                          void setParams({ from: null, to: null });
                          trace.openTrace(null);
                        }}
                      />
                    </>
                  )}
                  {!!data?.updated && (
                    <span>
                      Updated{" "}
                      {new Date(data.updated).toLocaleString(undefined, {
                        month: "short",
                        day: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                      })}
                    </span>
                  )}
                </div>
                <div ref={setPageActions} className="ml-auto" />
              </div>
              <div className="flex min-h-0 flex-1 flex-col overflow-auto bg-card">
                {failed ? (
                  <div role="alert" className="p-5">
                    Company usage could not be loaded.{" "}
                    <Button variant="outline" onClick={refresh}>
                      Retry
                    </Button>
                  </div>
                ) : loading ? (
                  <p role="status" className="p-5 text-sm text-muted-foreground">
                    Loading company usage…
                  </p>
                ) : (
                  <>
                    {!modeled && (
                      <div className="px-[var(--lens-page-gutter)] pt-3">
                        <ModelBanner open={showModels} manage={experience.can_manage} />
                      </div>
                    )}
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
                        {(active === "overview" || active === "work") && (
                          <UsageCharts
                            data={data}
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
                        {active === "opportunities" && (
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
                              counts={data.signals}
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
                        models={catalog}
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
