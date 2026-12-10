"use client";

import { useState, type ReactNode } from "react";
import { Activity, ArrowUpRight, Trash2 } from "lucide-react";
import { Button } from "../../ui/button";
import { StatusDot } from "../../shared/StatusDot";
import { SettingsCard, SettingsSection } from "./SettingsSection";
import { STANDALONE_DOCS_URL, useLensHost } from "../../../host/LensHost";
import { LensPageHeader } from "../ui/LensPageHeader";
import { McpConnection } from "./McpConnection";
import { TracingKeysDialog } from "../onboarding/tracing/TracingKeysDialog";
import { useTracesLive } from "../traces/api";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/tabs";
import { SETTINGS_SECTIONS, useSettingsRoute, type SettingsSection as Section } from "../route";
import { DeleteTraces } from "../traces/list/DeleteTraces";
import { useLensAccessToken } from "../data/LensServices";

const TRACING_DOCS = "https://docs.litellm.ai/docs/proxy/lens";
const labels: Record<Section, string> = {
  analysis: "Models & analysis",
  signals: "Signals & Slack",
  categories: "Categories",
  integrations: "Connectors",
  access: "Access",
};

function TracingSection({
  enabled,
  onConnectProject,
  onSetup,
}: {
  enabled?: boolean;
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
        {enabled !== undefined && <div className="flex items-center gap-3 text-sm">
          <span
            role="status"
            className="inline-flex items-center gap-2 text-sm"
          >
            <StatusDot state={enabled ? "ok" : "off"} />
            {enabled ? "Tracing enabled" : "Tracing is not enabled"}
          </span>
        </div>}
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
  models,
  signals,
  categories,
  canManageAccess,
  canDeleteTraces,
  tracingEnabled,
  onConnectProject,
  onSetup,
}: {
  models?: ReactNode;
  signals?: ReactNode;
  categories?: ReactNode;
  canManageAccess: boolean;
  canDeleteTraces: boolean;
  tracingEnabled?: boolean;
  onConnectProject?: () => void;
  onSetup?: () => void;
}) {
  const route = useSettingsRoute();
  const token = useLensAccessToken();
  const sections: Record<Section, ReactNode> = {
    analysis: models,
    signals,
    categories,
    integrations: <McpConnection />,
    access: canManageAccess || canDeleteTraces ? (
      <div className="divide-y divide-border">
        {canManageAccess && (
          <TracingSection
            enabled={tracingEnabled}
            onConnectProject={onConnectProject}
            onSetup={onSetup}
          />
        )}
        {canDeleteTraces && (
          <SettingsSection
            heading="Workspace data"
            icon={<Trash2 aria-hidden="true" className="size-4" />}
            description="Permanently delete traces and activity stored in this Lens workspace."
          >
            <SettingsCard className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-sm text-muted-foreground">
                Delete traces for one service or all Lens activity. Gateway billing and settings are kept.
              </p>
              <DeleteTraces key={token} accessToken={token} />
            </SettingsCard>
          </SettingsSection>
        )}
      </div>
    ) : null,
  };
  const available = SETTINGS_SECTIONS.filter((section) => sections[section]);
  const active = sections[route.section] ? route.section : (available[0] ?? "integrations");
  return (
    <div aria-label="Settings" role="region" className="flex w-full flex-col">
      <LensPageHeader
        page="settings"
        title="Settings"
        description="Manage settings for your Lens workspace"
      />
      <Tabs
        value={active}
        onValueChange={(value: Section) => route.select(value)}
        className="min-w-0 gap-0"
      >
        <div className="shrink-0 overflow-x-auto border-b px-[var(--lens-page-gutter)]">
          <TabsList variant="line" aria-label="Settings sections">
            {available.map((section) =>
              <TabsTrigger key={section} value={section}>{labels[section]}</TabsTrigger>
            )}
          </TabsList>
        </div>
        {available.map((section) =>
          <TabsContent key={section} value={section} keepMounted={section === "access"} className="lens-page-body max-w-5xl space-y-4">
            {sections[section]}
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
