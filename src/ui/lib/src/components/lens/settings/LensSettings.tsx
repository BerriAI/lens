"use client";

import { useState, type ReactNode } from "react";
import { Activity, ArrowUpRight, Cpu } from "lucide-react";
import { Button } from "../../ui/button";
import { StatusDot } from "../../shared/StatusDot";
import { SettingsCard, SettingsSection } from "./SettingsSection";
import type { LensList } from "../model/types";
import { STANDALONE_DOCS_URL, useLensHost } from "../../../host/LensHost";
import { DeploymentAnalysis } from "./worker/DeploymentAnalysis";
import { LensPageHeader } from "../ui/LensPageHeader";
import { GatewayConnection } from "./GatewayConnection";
import { McpConnection } from "./McpConnection";
import { TracingKeysDialog } from "../onboarding/tracing/TracingKeysDialog";
import { useTracesLive } from "../traces/api";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/tabs";
import { useSettingsRoute } from "../route";
import { SlackIntegration } from "./SlackIntegration";

const TRACING_DOCS = "https://docs.litellm.ai/docs/proxy/lens";

function TracingSection({
  enabled,
  onConnectProject,
  onSetup,
}: {
  enabled: boolean;
  onConnectProject?: () => void;
  onSetup?: () => void;
}) {
  const standalone = useLensHost().surface === "standalone";
  const [manageKeys, setManageKeys] = useState(false);
  const live = useTracesLive();
  return (
    <SettingsSection
      heading="Tracing"
      icon={<Activity aria-hidden="true" className="size-4" />}
      description="Where your agents send runs so Lens can read them."
    >
      <SettingsCard className="space-y-4">
        <div className="flex items-center gap-3 text-sm">
          <span
            role="status"
            className="inline-flex items-center gap-2 text-sm"
          >
            <StatusDot state={enabled ? "ok" : "off"} />
            {enabled ? "Tracing enabled" : "Tracing is not enabled"}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t pt-3">
          {onConnectProject && (
            <Button size="sm" onClick={onConnectProject}>
              Connect agent
            </Button>
          )}
          {live && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setManageKeys(true)}
            >
              Manage tracing keys
            </Button>
          )}
          {onSetup && (
            <Button variant="outline" size="sm" onClick={onSetup}>
              Deployment setup
            </Button>
          )}
          <a
            href={standalone ? STANDALONE_DOCS_URL : TRACING_DOCS}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            Docs
            <ArrowUpRight aria-hidden="true" className="size-3" />
          </a>
        </div>
      </SettingsCard>
      {live && (
        <TracingKeysDialog open={manageKeys} onOpenChange={setManageKeys} />
      )}
    </SettingsSection>
  );
}

export function LensSettings({
  list,
  workerReadyAction,
  onConnectProject,
  onSetup,
  onOpenAlerts,
}: {
  list: LensList;
  workerReadyAction?: ReactNode;
  onConnectProject?: () => void;
  onSetup?: () => void;
  onOpenAlerts?: () => void;
}) {
  const route = useSettingsRoute();
  return (
    <div aria-label="Settings" role="region" className="flex w-full flex-col">
      <LensPageHeader
        page="settings"
        title="Settings"
        description="Manage connections and automatic analysis"
      />
      <Tabs
        value={route.section}
        onValueChange={(value) =>
          route.select(value as "analysis" | "tracing" | "integrations")
        }
        className="min-w-0 gap-0"
      >
        <div className="shrink-0 overflow-x-auto border-b px-[var(--lens-page-gutter)]">
          <TabsList variant="line" aria-label="Settings sections">
            <TabsTrigger value="analysis">Models &amp; analysis</TabsTrigger>
            <TabsTrigger value="tracing">Tracing</TabsTrigger>
            <TabsTrigger value="integrations">Integrations</TabsTrigger>
          </TabsList>
        </div>
        <TabsContent
          value="tracing"
          keepMounted
          className="lens-page-body max-w-5xl"
        >
          <TracingSection
            enabled={list.tracing_enabled}
            onConnectProject={onConnectProject}
            onSetup={onSetup}
          />
        </TabsContent>
        <TabsContent
          value="integrations"
          className="lens-page-body max-w-5xl divide-y divide-border"
        >
          <SlackIntegration onOpenAlerts={onOpenAlerts} />
          <McpConnection />
        </TabsContent>
        <TabsContent
          value="analysis"
          keepMounted
          className="lens-page-body max-w-5xl divide-y divide-border"
        >
          <GatewayConnection />
          <SettingsSection
            heading="Analysis"
            icon={<Cpu aria-hidden="true" className="size-4" />}
            description="Lens analyzes traces and surfaces issues in Findings."
          >
            <DeploymentAnalysis
              workers={list.workers}
              readyAction={workerReadyAction}
            />
          </SettingsSection>
        </TabsContent>
      </Tabs>
    </div>
  );
}
