"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChartNoAxesColumn, CircleAlert, List, RefreshCw, Sparkles } from "lucide-react";
import { Button } from "../../ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../ui/tabs";
import { LoadingState } from "../../shared/LoadingState";
import { StateMessage } from "../../shared/StateMessage";
import { TimeRangeControls } from "../../shared/timeRange/TimeRangeControls";
import { timeWindow } from "../../shared/timeRange/timeRange";
import { useRelativeRange } from "../../shared/timeRange/useRelativeRange";
import { useZoomRouting } from "../../shared/timeRange/routing";
import type { LensAgents } from "../agents/AgentScoped";
import { AgentPicker } from "../agents/AgentPicker";
import { ALL_AGENTS } from "../traces/routing";
import { useLensApi, useProfilesApi } from "../data/LensServices";
import { lensQueries } from "../data/queries";
import { configuredSignals } from "../model/signals";
import { useTracesLive } from "../traces/api";
import { LensPageHeader } from "../ui/LensPageHeader";
import { PROFILE_VIEWS, useLensRoute, useProfileRoute } from "../route";
import { ProfileDetailSheet } from "./ProfileDetailSheet";
import { ProfileHeatmap } from "./ProfileHeatmap";
import { ContinuousProfiles } from "./ContinuousProfiles";
import { ProfileSignalFilter } from "./ProfileSignalFilter";
import { ProfileBreakdown } from "./ProfileBreakdown";
import { ProfileMap } from "./ProfileMap";
import { TokenFlow } from "./TokenFlow";
import { UsageExport } from "./UsageExport";
import { ProfileSpend } from "./ProfileSpend";
import { formatCount, formatUsd, profileColors, selectedProfileId } from "./profilesData";
import type { ProfilesOverview } from "./schemas";

function Totals({ overview, agent, live }: { overview: ProfilesOverview; agent: string; live: boolean }) {
  const { totals, coverage, unfiltered_runs } = overview;
  const cards = [
    {
      label: unfiltered_runs === undefined ? "Runs" : "Matching runs",
      value: formatCount(totals.runs),
      note:
        unfiltered_runs !== undefined
          ? `of ${formatCount(unfiltered_runs)}${coverage.truncated ? " listed" : ""} runs`
          : coverage.truncated
            ? `at least, first ${formatCount(coverage.runs_listed)} listed`
            : "each run counted once",
    },
    {
      label: `Requests by ${agent}`,
      value: formatCount(totals.requests),
      note: `${formatCount(totals.matched_requests)} matched to gateway records`,
    },
    {
      label: "Known spend",
      value: formatUsd(totals.spend_usd) ?? "No data",
      note: `cost known for ${formatCount(totals.cost_observations)} of ${formatCount(totals.requests)} requests`,
    },
  ];
  return (
    <div className="flex flex-col gap-2">
      <dl className="flex flex-wrap gap-x-8 gap-y-3">
        {cards.map((card) => (
          <div key={card.label} className="min-w-0">
            <dt className="text-xs text-muted-foreground">{card.label}</dt>
            <dd className="text-lg font-semibold tabular-nums">{card.value}</dd>
            <dd className="text-xs text-muted-foreground">{card.note}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted-foreground">
        {!live && "Demo data. "}
        {unfiltered_runs !== undefined &&
          coverage.truncated &&
          `Signal filtering covers the first ${formatCount(unfiltered_runs)} runs. Narrow the time range for complete results. `}
        {coverage.runs_resolved < coverage.runs_listed &&
          `Request, cost and latency figures cover ${formatCount(coverage.runs_resolved)} of ${formatCount(coverage.runs_listed)} listed runs. Narrow the time range for complete figures. `}
        {totals.other_agent_requests + totals.shared_requests > 0 &&
          `${formatCount(totals.other_agent_requests)} requests by other agents and ${formatCount(totals.shared_requests)} requests shared between agents in these runs are excluded.`}
      </p>
    </div>
  );
}

export function ProfilesView({
  agents,
  canInvestigate = true,
  canViewSignals = false,
}: {
  agents: LensAgents;
  canInvestigate?: boolean;
  canViewSignals?: boolean;
}) {
  const api = useProfilesApi();
  const lensApi = useLensApi();
  const time = useRelativeRange(false);
  const live = useTracesLive();
  const queryClient = useQueryClient();
  const [refreshAt, setRefreshAt] = useState(Date.now);
  const [zoom, setZoom] = useZoomRouting();
  useEffect(() => {
    if (zoom) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") setRefreshAt(Date.now());
    }, 5000);
    return () => clearInterval(timer);
  }, [zoom]);
  const profile = useProfileRoute();
  const agent = agents.agent ?? "";
  const route = useLensRoute();
  const anchorMs = Math.max(time.range.anchorMs ?? 0, refreshAt);
  const relativeWindow = useMemo(
    () => timeWindow({ hours: time.range.hours, anchorMs }, anchorMs),
    [time.range.hours, anchorMs],
  );
  const window = zoom ?? relativeWindow;
  const showSignalFilter = canViewSignals && live && !!agent;
  const signalConfig = useQuery({
    ...lensQueries.signalConfig(lensApi),
    enabled: showSignalFilter,
  });
  const signals = configuredSignals(signalConfig.data);
  const signalId = showSignalFilter ? profile.signalId : null;
  const overview = useQuery({
    queryKey: ["lens", "profile-overview", api.scope, window, agent, signalId],
    queryFn: ({ signal }) => api.overview(window, agent, signal, signalId),
    enabled: !!agent,
    staleTime: 5000,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[4] === agent && previousQuery?.queryKey[5] === signalId ? previous : undefined,
  });
  const matrix = useQuery({
    queryKey: ["lens", "profile-matrix", api.scope, window, agent, signalId],
    queryFn: ({ signal }) => api.matrix(window, agent, signal, signalId),
    enabled: !!agent,
    staleTime: 5000,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[4] === agent && previousQuery?.queryKey[5] === signalId ? previous : undefined,
  });
  const taxonomy = useQuery({
    queryKey: ["lens", "profile-taxonomy", api.scope, agent],
    queryFn: ({ signal }) => api.taxonomy(agent, signal),
    enabled: !!agent,
  });
  const [configuring, setConfiguring] = useState(false);
  const shown = overview.data;
  const heatmap = matrix.data;
  const profiles = shown?.profiles ?? [];
  const colors = useMemo(() => profileColors(profiles), [profiles]);
  const selected = selectedProfileId(profiles, profile.profile);
  const fetching = overview.isFetching || matrix.isFetching;
  return (
    <section aria-label="Usage profiles" className="flex min-h-0 flex-1 flex-col">
      <LensPageHeader
        page="profiles"
        title="Usage profiles"
        description="Understand the different tasks your agents are used for"
        actions={
          <>
            {taxonomy.data && (taxonomy.data.can_write || taxonomy.data.active || taxonomy.data.taxonomy) && (
              <Button variant="outline" size="sm" onClick={() => setConfiguring(true)}>
                <Sparkles className="size-3.5" aria-hidden="true" /> Task discovery
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => route.setTab("traces")}>
              <List className="size-3.5" aria-hidden="true" /> View traces
            </Button>
            <TimeRangeControls
              range={{ ...time.range, anchorMs }}
              zoom={zoom}
              onHoursChange={(hours) => {
                setZoom(null);
                time.setHours(hours);
              }}
              showLive={false}
              onLiveChange={time.setLive}
            />
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Refresh usage profiles"
              disabled={fetching}
              onClick={() =>
                zoom
                  ? void Promise.all([
                      overview.refetch(),
                      matrix.refetch(),
                      queryClient.invalidateQueries({
                        queryKey: ["lens", "profile-detail", api.scope, window, agent],
                      }),
                      queryClient.invalidateQueries({
                        queryKey: ["lens", "profile-flow", api.scope, window, agent],
                      }),
                    ])
                  : setRefreshAt(Date.now())
              }
            >
              <RefreshCw aria-hidden="true" className={`size-4 ${fetching ? "animate-spin" : ""}`} />
            </Button>
          </>
        }
      />
      <div className="lens-page-body flex flex-col gap-4">
        {live && <ProfileSpend window={window} />}
        {showSignalFilter && (
          <ProfileSignalFilter
            signals={signals}
            value={signalId}
            loading={signalConfig.isPending}
            error={signalConfig.isError}
            onRetry={() => void signalConfig.refetch()}
            onChange={profile.selectSignal}
          />
        )}
        {!!agent && (
          <ContinuousProfiles
            key={agent}
            agent={agent}
            window={window}
            overview={shown}
            configuring={configuring}
            onConfiguring={setConfiguring}
          />
        )}
        {shown && (shown.totals.runs > 0 || signalId) && <Totals overview={shown} agent={agent} live={live} />}
        {((!!agent && overview.isPending) || agents.list.isLoading) && (
          <LoadingState
            title="Loading usage profiles…"
            description="Fetching profiles for the selected agent and time range."
          />
        )}
        {!agent && !agents.list.isLoading && (
          <StateMessage
            role="status"
            icon={<ChartNoAxesColumn className="size-5" />}
            title={agents.list.agents.length ? "Select an agent to explore its tasks" : "Connect an agent to discover its tasks"}
            description="Profiles group similar runs so you can compare task volume, cost, and speed. Select an agent, choose your models, and Lens handles the categories automatically."
          >
            {agents.list.agents.length ? (
              <AgentPicker
                label="Choose an agent for profiles"
                allowAll={false}
                agent={ALL_AGENTS}
                agents={agents.list.agents}
                onSelect={(next) => agents.select(next, "profiles")}
              />
            ) : (
              <Button onClick={() => route.setTab("home")}>Connect agent</Button>
            )}
          </StateMessage>
        )}
        {overview.error && (
          <StateMessage
            role="alert"
            tone="destructive"
            icon={<CircleAlert className="size-5" />}
            title="Could not load usage profiles"
            description={overview.error.message}
          >
            <Button size="sm" variant="outline" onClick={() => void overview.refetch()}>
              Try again
            </Button>
          </StateMessage>
        )}
        {shown && shown.totals.runs === 0 && (
          <StateMessage
            role="status"
            icon={<ChartNoAxesColumn className="size-5" />}
            title={
              signalId
                ? shown.coverage.truncated
                  ? "No matching runs in the listed results"
                  : "No runs match this filter"
                : "No runs in this time range"
            }
            description={
              signalId
                ? "Try another signal or clear the filter."
                : "Choose another agent or a wider time range to see its task breakdown."
            }
          />
        )}

        {shown && shown.totals.runs > 0 && (
          <>
            <Tabs
              value={profile.view}
              onValueChange={(value) => {
                const view = PROFILE_VIEWS.find((candidate) => candidate === value);
                if (view) profile.setView(view);
              }}
              className="lens-panel gap-4 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="lens-section-label">Profiles</h3>
                <TabsList aria-label="Profile view">
                  <TabsTrigger value="breakdown">Breakdown</TabsTrigger>
                  <TabsTrigger value="similarity">Similarity map</TabsTrigger>
                  <TabsTrigger value="flow">Token flow</TabsTrigger>
                  <TabsTrigger value="export">Export</TabsTrigger>
                </TabsList>
              </div>
              <TabsContent value="breakdown">
                <ProfileBreakdown
                  profiles={profiles}
                  colors={colors}
                  selected={selected}
                  onSelect={profile.selectProfile}
                />
              </TabsContent>
              <TabsContent value="similarity">
                <ProfileMap
                  overview={shown}
                  colors={colors}
                  selected={selected}
                  onOpenDetails={profile.selectProfile}
                />
              </TabsContent>
              <TabsContent value="flow">
                <TokenFlow key={agent} agent={agent} window={window} signalId={signalId} taxonomy={taxonomy.data} />
              </TabsContent>
              <TabsContent value="export">
                <UsageExport agent={agent} window={window} generation={taxonomy.data?.active?.revision} />
              </TabsContent>
            </Tabs>
            <section aria-label="Profiles by model deployment" className="lens-panel flex flex-col gap-3 p-4">
              <h3 className="lens-section-label">Profiles by model deployment</h3>
              {matrix.error && (
                <p role="alert" className="text-xs text-destructive">
                  {matrix.error.message}
                </p>
              )}
              {matrix.isPending && <p className="text-xs text-muted-foreground">Loading model figures…</p>}
              {heatmap && (
                <ProfileHeatmap matrix={heatmap} colors={colors} selected={selected} onSelect={profile.selectProfile} />
              )}
            </section>
            {signalId && canInvestigate && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
                <p className="text-xs text-muted-foreground">
                  {zoom
                    ? "Choose a relative time range to investigate these runs."
                    : "Counts, shares and spend reflect matching runs"}
                </p>
                <Button
                  size="sm"
                  disabled={!!zoom}
                  onClick={() => profile.investigate(null, agent, time.range.hours, signalId)}
                >
                  {shown.coverage.truncated
                    ? "Investigate matching runs"
                    : `Investigate ${formatCount(shown.totals.runs)} runs`}
                </Button>
              </div>
            )}
          </>
        )}
      </div>

      <ProfileDetailSheet
        agent={agent}
        window={window}
        profileId={selected}
        signalId={signalId}
        signalName={signals.find((signal) => signal.id === signalId)?.name}
        canInvestigate={canInvestigate}
        investigateDisabled={!!zoom}
        onInvestigate={(profileId) => profile.investigate(profileId, agent, time.range.hours, signalId)}
        onClose={() => profile.selectProfile(null)}
      />
    </section>
  );
}
