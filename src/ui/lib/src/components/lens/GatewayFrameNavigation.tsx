"use client";

import { useEffect, useEffectEvent } from "react";
import {
  GATEWAY_FRAME_CHANNEL,
  onGatewayFrameCommand,
  type GatewayFrameCommand,
} from "../../host/gatewayFrame";
import type { CompanyNavigation } from "./LensSidebar";
import type { LensAgents } from "./agents/AgentScoped";
import { ALL_AGENTS_LABEL } from "./agents/AgentPicker";
import { useWorkerConnected } from "./hooks/useWorkerConnected";
import { requiresModels, setupHint } from "./company/modelSetup";
import { selectWorkspaceView, workspaceViewNavigation, type WorkspaceViewControl } from "./company/ViewControls";
import { visibleNavigationItems } from "./LensTabs";
import type { InvestigationActivity } from "./model/status";
import type { LensList } from "./model/types";
import { LENS_TABS, type LensTab } from "./route";
import { ALL_AGENTS } from "./traces/routing";

interface GatewayFrameNavigationProps {
  readonly viewControl?: WorkspaceViewControl | null;
  readonly counts?: Partial<Record<LensTab, number>>;
  readonly activeTab: LensTab;
  readonly agents?: LensAgents;
  readonly company?: CompanyNavigation;
  readonly showSettings?: boolean;
  readonly activity: InvestigationActivity;
  readonly workers: LensList["workers"] | null;
  readonly canViewAlerts: boolean;
  readonly canViewInvestigations: boolean;
  readonly onNavigate: (tab: LensTab) => void;
}

export function GatewayFrameNavigation({
  viewControl,
  activeTab,
  counts = {},
  company,
  showSettings,
  agents,
  activity,
  workers,
  canViewAlerts,
  onNavigate,
}: GatewayFrameNavigationProps) {
  const connected = useWorkerConnected(workers);
  const tabs = visibleNavigationItems(canViewAlerts, !!company).map(
    ({ value, label, group }) => ({
      value,
      label,
      group,
      disabledReason: company?.modelsLocked && requiresModels(value) ? setupHint : undefined,
      badge: counts[value]
        ? counts[value]! > 9
          ? "9+"
          : String(counts[value])
        : undefined,
      badgeLabel: counts[value]
        ? `${counts[value]} ${value === "findings" ? "unread findings" : ""}`
        : undefined,
      status:
        value === "findings" && activity !== "idle"
          ? `Analysis is ${activity}`
          : undefined,
    }),
  );
  const visibleTabs =
    workers || company || showSettings
      ? [
          ...tabs,
          {
            value: "settings" as const,
            label: LENS_TABS.settings,
            group: "Workspace",
            status: company || connected ? undefined : "Configure analysis",
          },
        ]
      : tabs;
  const agentOptions = company
    ? []
    : [
        { value: ALL_AGENTS, label: ALL_AGENTS_LABEL },
        ...(agents?.list.agents ?? []).map(({ name }) => ({
          value: name,
          label: name,
        })),
      ];
  const currentAgent = agents?.all ? ALL_AGENTS : (agents?.agent ?? null);
  const publish = useEffectEvent(() => {
    window.parent.postMessage(
      {
        channel: GATEWAY_FRAME_CHANNEL,
        type: "navigation",
        navigation: {
          activeTab,
          tabs: visibleTabs,
          currentAgent,
          agents: agentOptions,
          agentLabel: company?.label ?? "Agent",
          bookCallLabel: "Book a call",
          workspaceView: viewControl ? workspaceViewNavigation(viewControl) : undefined,
        },
      },
      window.location.origin,
    );
  });
  const receive = useEffectEvent((command: GatewayFrameCommand) => {
    if (command.type === "workspace-view") {
      if (viewControl) selectWorkspaceView(viewControl, command.value);
    } else if (command.type === "tab") {
      const tab = visibleTabs.find(({ value }) => value === command.value);
      if (tab && !(company?.modelsLocked && requiresModels(tab.value))) onNavigate(tab.value);
    } else if (
      command.type === "agent" &&
      agentOptions.some(({ value }) => value === command.value)
    ) {
      if (company) company.onSelect(command.value);
      else agents?.select(command.value);
    }
  });
  useEffect(() => onGatewayFrameCommand((command) => receive(command)), []);
  useEffect(() => {
    publish();
  });
  return null;
}
