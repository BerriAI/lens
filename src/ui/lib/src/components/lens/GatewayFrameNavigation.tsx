"use client";

import { useEffect, useEffectEvent } from "react";
import {
  GATEWAY_FRAME_CHANNEL,
  onGatewayFrameCommand,
  type GatewayFrameCommand,
} from "../../host/gatewayFrame";
import type { CompanyNavigation } from "./LensSidebar";
import type { LensAgents } from "./agents/AgentScoped";
import { useWorkerConnected } from "./hooks/useWorkerConnected";
import { requiresModels, setupHint } from "./company/modelSetup";
import { visibleNavigationItems } from "./LensTabs";
import type { InvestigationActivity } from "./model/status";
import type { LensList } from "./model/types";
import { LENS_TABS, lensTabParser, tabsForView, type LensTab } from "./route";
import { viewDocs } from "./company/ViewSwitch";

interface GatewayFrameNavigationProps {
  readonly counts?: Partial<Record<LensTab, number>>;
  readonly activeTab: LensTab;
  readonly agents?: LensAgents;
  readonly company?: CompanyNavigation;
  readonly showSettings?: boolean;
  readonly activity: InvestigationActivity;
  readonly workers: LensList["workers"] | null;
  readonly canViewSignals: boolean;
  readonly canViewInvestigations: boolean;
  readonly onNavigate: (tab: LensTab) => void;
}

export function GatewayFrameNavigation({
  activeTab,
  counts = {},
  company,
  showSettings,
  workers,
  canViewSignals,
  canViewInvestigations,
  onNavigate,
}: GatewayFrameNavigationProps) {
  const connected = useWorkerConnected(workers);
  const tabs = visibleNavigationItems(canViewSignals, canViewInvestigations, !!company).map(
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
    }),
  );
  const visibleTabs =
    tabsForView(company ? "internal" : "developer").includes("settings") &&
    (workers || company || showSettings)
      ? [
          ...tabs,
          {
            value: "settings" as const,
            label: LENS_TABS.settings,
            group: "Workspace",
            status: !company && workers && !connected ? "Configure analysis" : undefined,
          },
        ]
      : tabs;
  const publish = useEffectEvent(() => {
    window.parent.postMessage(
      {
        channel: GATEWAY_FRAME_CHANNEL,
        type: "navigation",
        navigation: {
          activeTab,
          tabs: visibleTabs,
          currentAgent: null,
          agents: [],
          agentLabel: "Agent",
          bookCallLabel: "Book a call",
          docsUrl: viewDocs(company ? "company" : "developer"),
        },
      },
      window.location.origin,
    );
  });
  const receive = useEffectEvent((command: GatewayFrameCommand) => {
    if (command.type === "tab") {
      const requested = lensTabParser.parse(command.value);
      const tab = visibleTabs.find(({ value }) => value === requested);
      if (tab && !(company?.modelsLocked && requiresModels(tab.value))) onNavigate(tab.value);
    }
  });
  useEffect(() => onGatewayFrameCommand((command) => receive(command)), []);
  useEffect(() => {
    publish();
  });
  return null;
}
