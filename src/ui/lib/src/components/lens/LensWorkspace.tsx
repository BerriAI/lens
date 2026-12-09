"use client";

import { useId, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ExperienceBoundary } from "./company/Experience";
import { Tabs } from "@base-ui/react/tabs";
import { ArrowLeft, Github, Loader2, X } from "lucide-react";
import { useLensHost } from "../../host/LensHost";
import AgentTracesPage from "./traces/list/AgentTracesPage";
import { Button } from "../ui/button";
import type { TraceSummary } from "./traces/types";
import { Switch } from "../ui/switch";
import { TabsContent } from "../ui/tabs";
import { LensServicesProvider, useLensAccessToken, useLensApi, useLiveLensServices } from "./data/LensServices";
import { isProxyAdminRole, isProxyAdminTierRole } from "../../utils/roles";
import { DatasetsView } from "./datasets/DatasetsView";
import { EvalsView } from "./evals/EvalsView";
import { LensSettings } from "./settings/LensSettings";
import { GatewayConnection } from "./settings/GatewayConnection";
import { createLensDemo } from "./data/demo/createLensDemo";
import { browserDemoStorage } from "./data/demo/storage";
import { ModelOptimizations } from "./optimizations/ModelOptimizations";
import { lensQueries } from "./data/queries";
import { LensSidebar } from "./LensSidebar";
import { GatewayFrameNavigation } from "./GatewayFrameNavigation";
import { FindingsView } from "./investigations/FindingsView";
import { InvestigationsView } from "./investigations/InvestigationsView";
import { investigationActivity, listPollInterval } from "./model/status";
import { cn } from "../../lib/cva.config";
import { LENS_TABS, useAlertsRoute, useDialogRoute, useGitHubRoute, useLensRoute, type LensTab } from "./route";
import { LensGettingStarted } from "./onboarding/LensGettingStarted";
import { useLensReadiness } from "./hooks/useLensReadiness";
import { OnboardingProvider, type Onboarding } from "./onboarding/OnboardingContext";
import { ALL_AGENTS, traceRefOf, useOpenTraceRouting } from "./traces/routing";
import { useLensAgents } from "./agents/AgentScoped";
import { AgentPicker } from "./agents/AgentPicker";
import { PromptManagement } from "./agents/PromptManagement";
import { agentConfigLabel } from "./agents/agentConfig";
import { AgentsView } from "./agents/AgentsView";
import { ProfilesView } from "./profiles/ProfilesView";
import { ReportsView } from "./reports/ReportsView";
import { LensHome } from "./onboarding/LensHome";
import { AgentGitHubDialog } from "./agents/AgentGitHubDialog";
import { LensPageActionsContext, LensPageHelp } from "./ui/LensPageHeader";
import { ConnectorsView } from "./connectors/ConnectorsView";
import { AlertsView } from "./alerts/AlertsView";
import { inboxRows } from "./model/inbox";
import { isFindingUnread, useFindingReadState } from "./model/readFindings";

type WorkspaceProps = {
  accessToken: string;
  userRole: string;
  readOnly: boolean;
};

export function LensWorkspace(props: WorkspaceProps) {
  const { demo } = useLensRoute();
  return demo ? <SampleSession /> : <LiveSession {...props} />;
}

function LiveSession(props: WorkspaceProps) {
  const services = useLiveLensServices(props.accessToken);
  return (
    <LensServicesProvider services={services}>
      <LensContent userRole={props.userRole} readOnly={props.readOnly} />
    </LensServicesProvider>
  );
}

function SampleSession() {
  const [services] = useState(() => createLensDemo(Date.now(), browserDemoStorage()));
  return (
    <LensServicesProvider services={services}>
      <LensContent userRole="proxy_admin" readOnly={false} />
    </LensServicesProvider>
  );
}

function DemoToggle({ demo, onChange }: { demo: boolean; onChange: (demo: boolean) => void }) {
  const id = useId();
  return (
    <div
      className={cn(
        "flex items-center gap-2 whitespace-nowrap text-xs",
        demo ? "font-medium text-info" : "text-muted-foreground",
      )}
    >
      <label htmlFor={id}>Demo data</label>
      <Switch id={id} size="sm" checked={demo} onCheckedChange={onChange} className="data-checked:bg-info" />
    </div>
  );
}

/** The one always-mounted `/lens` observer; every other reader is a plain cache subscriber. */
function useLensOverview(enabled: boolean, settingsOpen: boolean) {
  const api = useLensApi();
  const { data } = useQuery({
    ...lensQueries.list(api),
    enabled,
    refetchInterval: (query) => listPollInterval(query.state.data, settingsOpen, Date.now()),
  });
  return { activity: investigationActivity(data?.lenses ?? []), list: data };
}

const PANEL = "flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto";

function LensContent(props: Omit<WorkspaceProps, "accessToken">) {
  const route = useLensRoute();
  return (
    <ExperienceBoundary
      admin={isProxyAdminRole(props.userRole) && !props.readOnly}
      readOnly={props.readOnly}
      renderToggle={(onChange) => (
        <DemoToggle demo={route.demo} onChange={onChange} />
      )}
      developer={(settings, onDemo) => (
        <DeveloperContent
          {...props}
          experienceSettings={settings}
          onDemo={onDemo}
        />
      )}
    />
  );
}
function DeveloperContent({
  userRole,
  readOnly,
  experienceSettings,
  onDemo,
}: Omit<WorkspaceProps, "accessToken"> & {
  experienceSettings: ReactNode;
  onDemo: (next: boolean) => void;
}) {
  const host = useLensHost();
  const embedded = host.surface === "embedded";
  const [returnToReport, setReturnToReport] = useState(false);
  const [pageActions, setPageActions] = useState<HTMLDivElement | null>(null);
  const accessToken = useLensAccessToken();
  const {
    tab,
    defaultTab: entryTab,
    agentView,
    setAgentView,
    lensId,
    setLensId,
    demo,
    settingUp,
    setTab,
    setSetup,
  } = useLensRoute();
  const github = useGitHubRoute();
  const alerts = useAlertsRoute();
  const { dialog } = useDialogRoute();
  const { openTrace, openSignal } = useOpenTraceRouting();
  const agents = useLensAgents(accessToken);
  const canViewInvestigations = isProxyAdminTierRole(userRole);
  const canViewAlerts = canViewInvestigations;
  const isAdmin = isProxyAdminRole(userRole);
  const canConfigure = canViewInvestigations && !readOnly;
  const connectGitHub =
    canConfigure && !demo
      ? (name: string) => {
          github.open(name);
        }
      : undefined;
  const allowedEntry = (entryTab === "investigations" || entryTab === "prompts") && !canViewInvestigations ? "findings" : entryTab;
  const defaultTab = embedded && allowedEntry === "home" ? "traces" : allowedEntry;
  const requestedTab =
    (tab === "settings" && !canConfigure && !experienceSettings) ||
    ((tab === "alerts" || tab === "reports" || tab === "prompts") && !canViewAlerts)
      ? defaultTab
      : (tab ?? defaultTab);
  const activeTab =
    requestedTab === "traces" && agentView === "config" && agents.agent && canViewInvestigations && !demo
      ? "prompts"
      : requestedTab === "investigations"
      ? "findings"
      : ["overview", "work", "insights", "opportunities", "signals"].includes(requestedTab)
        ? defaultTab
        : requestedTab;
  const agentScoped =
    ["traces", "profiles", "findings"].includes(activeTab) && !lensId && tab !== "investigations" && !settingUp;
  const setupState = useLensReadiness(canViewInvestigations);
  const showSetup = !demo && settingUp;
  const connectProject = !demo
    ? () => {
        setSetup(false);
        setTab("home");
      }
    : undefined;
  const { activity, list } = useLensOverview(
    canViewInvestigations,
    (canConfigure && activeTab === "settings") || settingUp,
  );
  const [readFindings] = useFindingReadState();
  const counts = {
    findings: inboxRows(list?.lenses ?? []).filter(
      (row) => (!agents.agent || row.agents.includes(agents.agent)) && isFindingUnread(row, readFindings),
    ).length,
  };
  const workers = canConfigure && list ? list.workers : null;
  const leaveSetup = () => {
    setSetup(false);
  };
  const startSetup = () => {
    setSetup(true);
  };
  const exitSetup = (to: LensTab) => {
    leaveSetup();
    setTab(to);
  };
  const showSettings = () => {
    leaveSetup();
    setTab("settings");
  };
  const showFindings = () => {
    leaveSetup();
    setTab("findings");
  };
  const showSentTrace = (trace: TraceSummary) => {
    leaveSetup();
    if (trace.agent_names?.[0]) agents.select(trace.agent_names[0]);
    setTab("traces");
    openTrace(traceRefOf(trace));
  };
  const toggleDemo = (next: boolean) => {
    leaveSetup();
    onDemo(next);
  };
  const onboarding: Onboarding = {
    readOnly,
    canViewInvestigations,
    canInvestigate: isAdmin,
    canMintTracingKey: isAdmin,
    connect: showSettings,
    create: showFindings,
    openTrace: showSentTrace,
  };
  const navigate = (tab: LensTab) => {
    leaveSetup();
    if (tab === "findings") setLensId(null);
    setTab(tab);
    host.navigation?.onNavigate();
  };
  return (
    <OnboardingProvider value={onboarding}>
      <main
        className={cn(
          "lens-workspace lens-shell relative flex h-full min-h-0 w-full min-w-0 flex-1 bg-background",
          embedded && "lens-embedded",
        )}
      >
        <LensPageActionsContext.Provider value={{ actionsTarget: pageActions, tab: activeTab }}>
          <Tabs.Root
            value={activeTab}
            orientation="vertical"
            onValueChange={(value) => navigate(value as LensTab)}
            className="@container/lens-frame flex min-h-0 min-w-0 flex-1 gap-0"
          >
            {host.gatewayFrameNavigation ? (
              <GatewayFrameNavigation
                showSettings={!!experienceSettings}
                counts={counts}
                activeTab={activeTab}
                agents={agents}
                activity={activity}
                workers={workers}
                canViewAlerts={canViewAlerts}
                canViewInvestigations={canViewInvestigations}
                onNavigate={navigate}
              />
            ) : (
              <LensSidebar
                showSettings={!!experienceSettings}
                counts={counts}
                agents={agents}
                activity={activity}
                workers={workers}
                canViewAlerts={canViewAlerts}
                canViewInvestigations={canViewInvestigations}
                onNavigate={navigate}
              />
            )}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <header
                aria-label="Lens actions"
                className={cn(
                  "lens-workspace-header",
                  !host.navigation && !host.gatewayFrameNavigation && "lens-mobile-navigation",
                )}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <h1 className="truncate text-base font-semibold">{LENS_TABS[activeTab]}</h1>
                  <LensPageHelp page={activeTab} />
                </div>
                <div className="lens-workspace-actions">
                  <DemoToggle demo={demo} onChange={toggleDemo} />
                </div>
              </header>
              <div className="lens-page-toolbar" data-scoped={agentScoped || undefined}>
                {agentScoped ? (
                  <div
                    role="group"
                    aria-label="Page agent filter"
                    className="flex min-w-0 flex-wrap items-center gap-2"
                  >
                    <span className="text-xs text-muted-foreground">Showing</span>
                    <AgentPicker
                      label="Filter page by agent"
                      agent={agents.agent ?? ALL_AGENTS}
                      agents={agents.list.agents}
                      onSelect={(next) => agents.select(next, activeTab)}
                    />
                    {agents.agent && (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Show all agents"
                        title="Show all agents"
                        onClick={() => agents.select(ALL_AGENTS, activeTab)}
                      >
                        <X aria-hidden className="size-4" />
                      </Button>
                    )}
                    {!demo && canViewInvestigations && agents.agent && activeTab === "traces" && (
                      <div role="group" aria-label="Agent view" className="flex gap-1">
                        <Button size="sm" variant={agentView === "config" ? "ghost" : "secondary"} onClick={() => setAgentView(null)}>
                          Traces
                        </Button>
                        <Button size="sm" variant={agentView === "config" ? "secondary" : "ghost"} onClick={() => setAgentView("config")}>
                          {agentConfigLabel}
                        </Button>
                      </div>
                    )}
                    {connectGitHub && agents.agent && (
                      <Button variant="outline" size="sm" onClick={() => connectGitHub(agents.agent!)}>
                        <Github aria-hidden className="size-4" />
                        Connect GitHub
                      </Button>
                    )}
                  </div>
                ) : null}
                <div
                  ref={setPageActions}
                  data-lens-page-actions
                  role="group"
                  aria-label="Page actions"
                  className="ml-auto flex max-w-full flex-wrap items-center gap-2"
                />
              </div>
              <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card">
                {!demo && isAdmin && !readOnly && <GatewayConnection key={accessToken} automatic />}
                {showSetup ? (
                  <TabsContent value={activeTab} keepMounted className={cn(PANEL, "lens-page-body")}>
                    {setupState.loading ? (
                      <p role="status" className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
                        <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                        Checking Lens setup…
                      </p>
                    ) : (
                      <LensGettingStarted state={setupState} onStart={startSetup} onExit={exitSetup} />
                    )}
                  </TabsContent>
                ) : (
                  <>
                    <TabsContent value="home" keepMounted className={PANEL}>
                      <LensHome
                        key={accessToken}
                        agents={agents}
                        enabled={!demo && activeTab === "home"}
                        onOpenAgents={() => navigate("agents")}
                        onSetup={canConfigure ? startSetup : undefined}
                      />
                    </TabsContent>
                    <TabsContent value="agents" className={PANEL}>
                      <AgentsView
                        agents={agents}
                        onOpenAgent={agents.select}
                        onConnectProject={connectProject}
                        onConnectGitHub={connectGitHub}
                      />
                    </TabsContent>
                    <TabsContent value="prompts" className={PANEL}>
                      {canViewInvestigations && <PromptManagement key={agentView === "config" ? agents.agent : null} agent={agentView === "config" ? agents.agent ?? undefined : undefined} accessToken={accessToken} readOnly={demo || !isAdmin || readOnly} agents={agents.list.agents} demo={demo} />}
                    </TabsContent>
                    <TabsContent value="traces" keepMounted className={PANEL}>
                      <AgentTracesPage
                        accessToken={accessToken}
                        isActive={activeTab === "traces"}
                        readOnly={readOnly}
                        canMintTracingKey={isAdmin}
                        canDeleteTraces={isAdmin && !readOnly && !demo}
                        canViewFindings={canViewInvestigations}
                        onSetUpSignals={
                          canConfigure && isAdmin && canViewAlerts
                            ? () => {
                                navigate("alerts");
                                alerts.setSettings("signals");
                              }
                            : undefined
                        }
                        onConnectAgent={connectProject}
                      />
                    </TabsContent>
                    {canViewAlerts && activeTab === "alerts" && (
                      <TabsContent value="alerts" className={PANEL}>
                        <AlertsView
                          accessToken={accessToken}
                          canConfigure={canConfigure && isAdmin}
                          onOpenTrace={(ref, spanId) => {
                            navigate("traces");
                            openTrace(ref, spanId);
                          }}
                          onOpenSignal={(ref, signal) => {
                            navigate("traces");
                            openSignal(ref, signal);
                          }}
                        />
                      </TabsContent>
                    )}
                    <TabsContent value="profiles" className={PANEL}>
                      <ProfilesView
                        agents={agents}
                        canInvestigate={canConfigure && isAdmin}
                        canViewSignals={canViewAlerts}
                      />
                    </TabsContent>
                    <TabsContent value="findings" className={PANEL}>
                      {canViewInvestigations ? (
                        lensId || tab === "investigations" || (dialog === "new" && canConfigure && isAdmin) ? (
                          <>
                            <div className="shrink-0 border-b px-3 py-1.5">
                              <Button variant="ghost" size="sm" onClick={() => navigate("findings")}>
                                <ArrowLeft aria-hidden="true" /> Findings
                              </Button>
                            </div>
                            <InvestigationsView
                              readOnly={readOnly || !isAdmin}
                              detailOnly={!!lensId && tab !== "investigations"}
                            />
                          </>
                        ) : (
                          <FindingsView
                            pageAgentFilter
                            agent={agents.agent ?? undefined}
                            readOnly={readOnly || !isAdmin}
                          />
                        )
                      ) : (
                        <p className="py-6 text-sm text-muted-foreground">
                          Findings require proxy administrator access.
                        </p>
                      )}
                    </TabsContent>
                    {canViewInvestigations && (
                      <TabsContent value="reports" keepMounted className={PANEL}>
                        <ReportsView
                          agents={agents.list.agents.map(({ name }) => name)}
                          initialAgent={agents.agent ?? undefined}
                          active={activeTab === "reports"}
                          demo={demo}
                          readOnly={readOnly || !isAdmin}
                          onConfigure={() => {
                            setReturnToReport(true);
                            showSettings();
                          }}
                          onOpenTrace={(ref) => {
                            navigate("traces");
                            openTrace(ref);
                          }}
                        />
                      </TabsContent>
                    )}
                    <TabsContent value="datasets" className={PANEL}>
                      <DatasetsPanel canView={canViewInvestigations} isAdmin={isAdmin} readOnly={readOnly} />
                    </TabsContent>
                    <TabsContent value="evals" className={PANEL}>
                      {canViewInvestigations ? (
                        <EvalsView />
                      ) : (
                        <p className="py-6 text-sm text-muted-foreground">Evals require proxy administrator access.</p>
                      )}
                    </TabsContent>
                    <TabsContent value="connectors" className={PANEL}>
                      <ConnectorsView demo={demo} onExitDemo={() => toggleDemo(false)} />
                    </TabsContent>
                    <TabsContent value="optimizations" className={PANEL}>
                      <ModelOptimizations canView={canViewInvestigations} readOnly={readOnly || !isAdmin} />
                    </TabsContent>
                  </>
                )}
                {(experienceSettings || (workers && list)) && (
                  <TabsContent value="settings" keepMounted className={PANEL}>
                    {returnToReport && (
                      <div className="px-[var(--lens-page-gutter)] pt-3">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setTab("reports");
                            setReturnToReport(false);
                          }}
                        >
                          <ArrowLeft aria-hidden />
                          Back to report
                        </Button>
                      </div>
                    )}
                    {experienceSettings && (
                      <div className="px-[var(--lens-page-gutter)] pt-5">
                        {experienceSettings}
                      </div>
                    )}
                    {canConfigure && workers && list && (
                      <LensSettings
                        list={list}
                        workerReadyAction={
                          list.lenses.length === 0 ? (
                            <Button className="w-full" onClick={showFindings}>
                              View automatic analysis
                            </Button>
                          ) : undefined
                        }
                        onConnectProject={connectProject}
                        onOpenAlerts={
                          canViewAlerts
                            ? () => {
                                navigate("alerts");
                                alerts.setSettings("slack");
                              }
                            : undefined
                        }
                        onSetup={canConfigure ? startSetup : undefined}
                      />
                    )}
                  </TabsContent>
                )}
              </div>
            </div>
          </Tabs.Root>
        </LensPageActionsContext.Provider>
      </main>
      {github.agent && connectGitHub && (
        <AgentGitHubDialog
          key={github.agent}
          agent={github.agent}
          authorizationId={github.authorizationId}
          onAuthorizationComplete={github.complete}
          onOpenChange={(open) => {
            if (!open) github.close();
          }}
          onOpenDatasets={() => {
            github.close();
            setTab("datasets");
          }}
        />
      )}
    </OnboardingProvider>
  );
}

function DatasetsPanel({ canView, isAdmin, readOnly }: { canView: boolean; isAdmin: boolean; readOnly: boolean }) {
  if (!canView)
    return <p className="py-6 text-sm text-muted-foreground">Datasets require proxy administrator access.</p>;
  return <DatasetsView readOnly={readOnly || !isAdmin} />;
}
