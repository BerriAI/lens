"use client";

import { useMemo, useRef, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Bell, Settings2 } from "lucide-react";
import { Button } from "../../ui/button";
import { Skeleton } from "../../ui/skeleton";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "../../ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/tabs";
import { useLensView } from "../company/ViewSwitch";
import { useLensAccessToken, useLensApi } from "../data/LensServices";
import { lensQueries } from "../data/queries";
import { useAlertsRoute, useLensRoute } from "../route";
import { SignalSettings } from "../settings/signals/SignalSettings";
import { useOpenTraceRouting } from "../traces/routing";
import { LensPageHeader } from "../ui/LensPageHeader";
import { alertActivity } from "../alerts/alertActivity";
import { AlertDashboard } from "../alerts/AlertDashboard";
import { AlertRuleSettings } from "../alerts/AlertRuleSettings";

export function SignalsPage({
  showActivity, canConfigure, savedSignals, modelSignals, ruleSettings, filters, showAllUsers,
}: {
  showActivity: boolean;
  canConfigure: boolean;
  savedSignals?: ReactNode;
  modelSignals?: ReactNode;
  ruleSettings?: ReactNode;
  filters?: ReactNode;
  showAllUsers?: () => void;
}) {
  const matches = useRef<HTMLDivElement>(null);
  const accessToken = useLensAccessToken();
  const view = useLensView();
  const { setTab } = useLensRoute();
  const { openTrace, openSignal } = useOpenTraceRouting();
  const showTrace = () => {
    if (view) view.openTraces("developer");
    else setTab("traces");
  };
  const api = useLensApi();
  const route = useAlertsRoute();
  const canReadDefinitions = showActivity || !!showAllUsers;
  const config = useQuery({ ...lensQueries.signalConfig(api), enabled: canReadDefinitions });
  const definitions = useQuery({
    queryKey: ["alert-rules", api.scope],
    queryFn: () => api.alertRules(),
    enabled: canReadDefinitions,
  });
  const overview = useQuery({
    ...lensQueries.signalOverview(api),
    enabled: showActivity,
    refetchInterval: 30_000,
  });
  const rules = useQuery({
    queryKey: ["alert-rule-overview", api.scope],
    queryFn: () => api.alertRuleOverview(),
    enabled: showActivity,
    refetchInterval: 30_000,
  });
  const activity = useMemo(() => overview.data && rules.data
    ? alertActivity(overview.data, rules.data) : undefined, [overview.data, rules.data]);
  const rows = new Map<string, { name: string; state?: string }>();
  if (canReadDefinitions) {
    for (const signal of config.data?.signals ?? []) {
      rows.set(signal.id, {
        name: signal.name,
        state: signal.enabled === false ? "Off" : signal.model || config.data?.model ? undefined : "Model required",
      });
    }
    for (const rule of definitions.data?.rules ?? []) {
      rows.set("rule:" + rule.id, {
        name: rule.condition.kind === "run_duration" ? `Run exceeds ${rule.condition.minutes} min` : "Model error",
        state: rule.enabled ? undefined : "Off",
      });
    }
    for (const signal of (showActivity ? activity?.signals : undefined) ?? []) {
      if (!rows.has(signal.id)) rows.set(signal.id, { name: signal.name,
        state: definitions.isSuccess && config.isSuccess ? "Previously recorded" : undefined });
    }
  }
  const counts = new Map(activity?.signals.map((signal) => [signal.id, signal.count]));
  const activityEmpty = rows.size === 0 && (!canReadDefinitions ||
    (config.isSuccess && definitions.isSuccess && (!showActivity || (overview.isSuccess && rules.isSuccess))));
  return (
    <Sheet open={canConfigure && route.settings !== null} onOpenChange={(open) => !open && route.setSettings(null)}>
      <section aria-label="Signals" className="min-w-0 bg-card">
        <LensPageHeader
          page="signals"
          title="Signals"
          description="Review traces that matched a rule or model signal in the last 24 hours."
          actions={
            canConfigure && (
              <>
                <SheetTrigger
                  render={<Button variant="outline" size="sm" className="text-xs" />}
                  onClick={() => route.setSettings("slack")}
                >
                  <Bell aria-hidden="true" /> Slack notifications
                </SheetTrigger>
                <SheetTrigger
                  render={<Button size="sm" className="text-xs" />}
                  onClick={() => route.setSettings("signals")}
                >
                  <Settings2 aria-hidden="true" /> Configure signals
                </SheetTrigger>
              </>
            )
          }
        />
        <div className="lens-page-body space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-base font-semibold">Your signals</h2>
            {filters}
          </div>
          <div className="divide-y rounded-lg border empty:hidden">
            {Array.from(rows, ([id, row]) => {
              const count = showActivity ? counts.get(id) ?? 0 : 0;
              return (
                <div key={id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <span className="min-w-0 flex-1 text-sm font-medium">{row.name}</span>
                  {row.state && <span className="text-xs text-muted-foreground">{row.state}</span>}
                  <Button variant="ghost" size="sm" disabled={!count && !showAllUsers}
                    aria-label={showAllUsers ? `View ${row.name} across all users` : `Filter ${row.name}, ${count} ${count === 1 ? "match" : "matches"}`}
                    aria-pressed={route.signal === id}
                    onClick={() => {
                      showAllUsers?.();
                      route.setSignal(route.signal === id && !showAllUsers ? "" : id);
                      matches.current?.scrollIntoView?.({ block: "start" });
                    }}>
                    {showAllUsers ? "View all users" : activity ? `${count} ${count === 1 ? "match" : "matches"} · 24h` : "Count unavailable"}
                  </Button>
                </div>
              );
            })}
            {savedSignals}
          </div>
          {!savedSignals && activityEmpty && <p className="text-sm text-muted-foreground">{showActivity ? "No signals configured." : "No signals in this selection."}</p>}
          {canReadDefinitions && (config.isError || definitions.isError) && (
            <button className="text-sm underline" onClick={() => { void config.refetch(); void definitions.refetch(); }}>
              Retry loading signal definitions
            </button>
          )}
        </div>
        {showActivity && !activityEmpty && (overview.error || rules.error ? (
          <div role="alert" className="lens-page-body space-y-3 text-sm">
            <p className="font-medium">Could not load signal activity</p>
            <p className="text-muted-foreground">{overview.error?.message ?? rules.error?.message}</p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void overview.refetch();
                void rules.refetch();
              }}
            >
              Try again
            </Button>
          </div>
        ) : overview.data && rules.data && activity ? (
          <div ref={matches}><AlertDashboard
            accessToken={accessToken}
            data={overview.data}
            activity={activity}
            signalConfig={config.data}
            rules={rules.data}
            onOpenTrace={(ref, span) => {
              showTrace();
              openTrace(ref, span);
            }}
            onOpenSignal={(ref, signal) => {
              showTrace();
              openSignal(ref, signal);
            }}
            refreshing={overview.isFetching || rules.isFetching}
            onRefresh={() => {
              void overview.refetch();
              void rules.refetch();
            }}
            onConfigure={canConfigure ? () => route.setSettings("rules") : undefined}
          /></div>
        ) : (
          <div className="lens-page-body">
            <Skeleton aria-label="Loading signal activity" className="h-40 w-full" />
          </div>
        ))}
      </section>
      {canConfigure && (
        <SheetContent className="lens-shell-overlay w-full! gap-0 sm:max-w-2xl!">
          <SheetHeader className="shrink-0 border-b px-6 py-5 pr-14">
            <SheetTitle>{route.settings === "slack" ? "Slack notifications" : "Configure signals"}</SheetTitle>
            <SheetDescription>
              {route.settings === "slack"
                ? "Send rule alerts and selected model signals to a Slack channel."
                : "Choose what Lens checks in new traces across all agents and teams."}
            </SheetDescription>
          </SheetHeader>
          {route.settings === "signals" || route.settings === "rules" ? (
            <Tabs
              value={route.settings}
              onValueChange={(value) => route.setSettings(value === "rules" ? "rules" : "signals")}
              className="min-h-0 flex-1 gap-0"
            >
              <div className="shrink-0 border-b px-6">
                <TabsList variant="line" aria-label="Signal configuration" className="h-11 gap-6 px-0">
                  <TabsTrigger value="signals" className="flex-none px-0">
                    Model signals
                  </TabsTrigger>
                  <TabsTrigger value="rules" className="flex-none px-0">
                    Rules
                  </TabsTrigger>
                </TabsList>
              </div>
              <TabsContent value="signals" keepMounted className="min-h-0 overflow-hidden">
                <SignalSettings section="signals" additionalSignals={modelSignals} />
              </TabsContent>
              <TabsContent value="rules" keepMounted className="min-h-0 overflow-y-auto px-6 py-6">
                {ruleSettings ?? <AlertRuleSettings />}
              </TabsContent>
            </Tabs>
          ) : route.settings ? (
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
              <SignalSettings section={route.settings} onConfigureSignals={() => route.setSettings("signals")} />
            </div>
          ) : null}
        </SheetContent>
      )}
    </Sheet>
  );
}
