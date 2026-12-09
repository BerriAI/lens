"use client";

import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ExperienceBoundary } from "./company/Experience";
import { CompanyWorkspace } from "./company/Workspace";
import type { Experience } from "./company/types";
import { Tabs } from "@base-ui/react/tabs";
import { Github, Loader2 } from "lucide-react";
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
import { investigationActivity, listPollInterval } from "./model/status";
import { cn } from "../../lib/cva.config";
import { LENS_TABS, tabsForView, useGitHubRoute, useLensRoute, useSettingsRoute, type LensTab } from "./route";
import { LensGettingStarted } from "./onboarding/LensGettingStarted";
import { useLensReadiness } from "./hooks/useLensReadiness";
import { OnboardingProvider, type Onboarding } from "./onboarding/OnboardingContext";
import { traceRefOf, useOpenTraceRouting } from "./traces/routing";
import { useLensAgents } from "./agents/AgentScoped";
import { AgentsView } from "./agents/AgentsView";
import { AgentScopePicker } from "./agents/AgentScopePicker";
import { ViewSwitch } from "./company/ViewSwitch";
import { PromptsView } from "./prompts/PromptsView";
import { PromptManagement } from "./agents/PromptManagement";
import { LensHome } from "./onboarding/LensHome";
import { AgentGitHubDialog } from "./agents/AgentGitHubDialog";
import { LensPageActionsContext, LensPageHelp } from "./ui/LensPageHeader";
import { ConnectorsView } from "./connectors/ConnectorsView";
import { SignalsPage } from "./signals/SignalsPage";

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
      developer={(experience, onDemo) => (
        <DeveloperContent
          {...props}
          experience={experience}
          onDemo={onDemo}
        />
      )}
    />
  );
}
function DeveloperContent({
  userRole,
  readOnly,
  experience,
  onDemo,
}: Omit<WorkspaceProps, "accessToken"> & {
  experience: Experience | null;
  onDemo: (next: boolean) => void;
}) {
  const host = useLensHost();
  const embedded = host.surface === "embedded";
  const [pageActions, setPageActions] = useState<HTMLDivElement | null>(null);
  const accessToken = useLensAccessToken();
  const {
    tab,
    defaultTab: entryTab,
    agentView,
    demo,
    settingUp,
    setTab,
    setSetup,
  } = useLensRoute();
  const github = useGitHubRoute();
  const settingsRoute = useSettingsRoute();
  const { openTrace } = useOpenTraceRouting();
  const agents = useLensAgents(accessToken);
  const canViewInvestigations = isProxyAdminTierRole(userRole);
  const canViewSignals = canViewInvestigations || !!experience;
  const isAdmin = isProxyAdminRole(userRole);
  const canConfigure = canViewInvestigations && !readOnly;
  const canManage = isAdmin && !readOnly && (experience?.can_manage ?? true);
  const connectGitHub =
    canConfigure && !demo
      ? (name: string) => {
          github.open(name);
        }
      : undefined;
  const developerTabs = tabsForView("developer");
  const cut = (value: LensTab) => !developerTabs.includes(value) || (value === "prompts" && !canViewInvestigations);
  const defaultTab = cut(entryTab) || (embedded && entryTab === "home") ? "traces" : entryTab;
  const requestedTab =
    (tab === "settings" && !canConfigure) || (tab === "signals" && !canViewSignals)
      ? defaultTab
      : (tab ?? defaultTab);
  const activeTab = cut(requestedTab) ? defaultTab : requestedTab;
  const agentScoped = activeTab === "traces" && !settingUp;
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
  const leaveSetup = () => {
    setSetup(false);
  };
  const startSetup = () => {
    setSetup(true);
  };
  const exitSetup = () => {
    leaveSetup();
    setTab("traces");
  };
  const showSettings = () => {
    leaveSetup();
    settingsRoute.select("access");
    setTab("settings");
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
    create: exitSetup,
    openTrace: showSentTrace,
  };
  const navigate = (tab: LensTab) => {
    leaveSetup();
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
                showSettings={canConfigure}
                activeTab={activeTab}
                activity={activity}
                workers={null}
                canViewSignals={canViewSignals}
                canViewInvestigations={canViewInvestigations}
                onNavigate={navigate}
              />
            ) : (
              <LensSidebar
                showSettings={canConfigure}
                agents={activeTab === "signals" ? undefined : agents}
                activity={activity}
                workers={null}
                canViewSignals={canViewSignals}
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
                <div className="flex min-w-0 items-center gap-3">
                  <h1 className="truncate text-base font-semibold">{LENS_TABS[activeTab]}</h1>
                  <LensPageHelp page={activeTab} />
                </div>
                <div className="lens-workspace-actions lens-company-controls">
                  {host.gatewayFrameNavigation && activeTab !== "signals" && <AgentScopePicker agents={agents} />}
                  <DemoToggle demo={demo} onChange={toggleDemo} />
                  <ViewSwitch />
                </div>
              </header>
              <div className="lens-page-toolbar" data-scoped={agentScoped || undefined}>
                {agentScoped && connectGitHub && agents.agent ? (
                  <Button variant="outline" size="sm" onClick={() => connectGitHub(agents.agent!)}>
                    <Github aria-hidden className="size-4" />
                    Connect GitHub
                  </Button>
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
                    <TabsContent value="traces" keepMounted className={PANEL}>
                      <AgentTracesPage
                        accessToken={accessToken}
                        isActive={activeTab === "traces"}
                        readOnly={readOnly}
                        canMintTracingKey={isAdmin}
                        canViewFindings={canViewInvestigations}
                        onSetUpSignals={
                          canConfigure && isAdmin && canViewSignals
                            ? () => {
                                settingsRoute.select("signals");
                                navigate("settings");
                              }
                            : undefined
                        }
                        onConnectAgent={connectProject}
                      />
                    </TabsContent>
                    {canViewSignals && activeTab === "signals" && (
                      <TabsContent value="signals" className={PANEL}>
                        {experience ? (
                          <CompanyWorkspace
                            experience={{ ...experience, can_manage: canManage, can_scope: canViewInvestigations && experience.can_scope }}
                            panel={{ tab: "signals" }}
                            toggle={null}
                            onExitDemo={() => onDemo(false)}
                          />
                        ) : (
                          <SignalsPage showActivity canConfigure={canManage} />
                        )}
                      </TabsContent>
                    )}
                    {canViewInvestigations && (
                      <TabsContent value="prompts" className={PANEL}>
                        {demo ? <PromptsView /> : <PromptManagement key={agentView === "config" ? agents.agent : null} agent={agentView === "config" ? agents.agent ?? undefined : undefined} accessToken={accessToken} readOnly={!isAdmin || readOnly} agents={agents.list.agents} />}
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
                {canConfigure && activeTab === "settings" && (
                  <TabsContent value="settings" className={PANEL}>
                    {experience ? (
                      <CompanyWorkspace experience={{ ...experience, can_manage: canManage }}
                        toggle={null} onExitDemo={() => onDemo(false)}
                        panel={{
                          tab: "settings",
                          options: {
                            tracingEnabled: list?.tracing_enabled,
                            onConnectProject: connectProject,
                            onSetup: startSetup,
                          },
                        }}
                      />
                    ) : (
                      <LensSettings canManageAccess={canManage} canDeleteTraces={canManage && !demo}
                        tracingEnabled={list?.tracing_enabled} onConnectProject={connectProject} onSetup={startSetup} />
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
