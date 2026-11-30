"use client";

import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SearchSelect } from "../../shared/SearchSelect";
import { LoadingState } from "../../shared/LoadingState";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "../../ui/sheet";
import { useLensApi, useProfilesApi } from "../data/LensServices";
import { connectionAuthStatus } from "../onboarding/connectionErrors";
import { settingsKey, taxonomyKey } from "./CategoryLifecycle";
import { initialModels } from "./discoveryForm";
import { CategoryEditor } from "./CategoryEditor";
import { DiscoverySettingsSheet } from "./DiscoverySettingsSheet";
import { formatDate, formatRange } from "./discoveryForm";
import type { TimeWindow } from "../../shared/timeRange/timeRange";
import type { ModelChoice, ProfileSettingsView, ProfilesOverview, TaxonomyView } from "./schemas";

const roles = [
  {
    key: "discovery",
    label: "Discovery model",
    hint: "Reads requests and names useful categories",
  },
  {
    key: "embedding",
    label: "Embedding model",
    hint: "Places similar requests together on the map",
  },
  {
    key: "classification",
    label: "Classification model",
    hint: "Assigns incoming runs to your categories",
  },
] as const;

function ModelSetup({
  agent,
  view,
  taxonomy,
  onSaved,
}: {
  agent: string;
  view: ProfileSettingsView;
  taxonomy: TaxonomyView;
  onSaved: () => void;
}) {
  const api = useProfilesApi();
  const lens = useLensApi();
  const client = useQueryClient();
  const id = useId();
  const [models, setModels] = useState<ModelChoice>(() => initialModels(view.settings, view.defaults));
  const [hours, setHours] = useState(24);
  const start = useMutation({
    mutationFn: () =>
      api.start({
        agent,
        revision: view.settings.revision,
        models,
        start_ms: Date.now() - hours * 3_600_000,
        reclassify: !!taxonomy.active,
      }),
    onSuccess: async (saved) => {
      client.setQueryData(taxonomyKey(api.scope, agent), saved);
      await client.invalidateQueries({
        queryKey: settingsKey(api.scope, agent),
      });
      onSaved();
    },
    onError: () => client.invalidateQueries({ queryKey: settingsKey(api.scope, agent) }),
  });
  const refresh = useMutation({
    mutationFn: () => lens.refreshGateway(),
    onSuccess: () => client.invalidateQueries({ queryKey: settingsKey(api.scope, agent) }),
  });
  const valid = roles.every(({ key }) => view.options[key].includes(models[key]));
  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        start.mutate();
      }}
    >
      {roles.map(({ key, label, hint }) => (
        <div key={key} className="flex flex-col gap-1.5">
          <label htmlFor={`${id}-${key}`} className="text-sm font-medium">
            {label}
          </label>
          <SearchSelect
            inputId={`${id}-${key}`}
            aria-label={label}
            options={view.options[key].map((value) => ({
              value,
              label: value,
            }))}
            value={models[key] || null}
            onValueChange={(value) => setModels({ ...models, [key]: value ?? "" })}
            placeholder="Choose a model"
            disabled={!view.can_write || start.isPending || (!!taxonomy.active && key !== "classification")}
            emptyText={`No ${label.toLowerCase()} is available on the gateway`}
          />
          <p className="text-xs text-muted-foreground">{hint}</p>
        </div>
      ))}
      {taxonomy.active && (
        <p className="text-xs text-muted-foreground">
          Discovery and embedding models stay fixed to preserve this map. Changing the classifier reclassifies existing runs.
        </p>
      )}
      {!taxonomy.active && !view.settings.automation && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">Recent history: last {hours} hours</summary>
          <label className="mt-3 flex items-center gap-2">
            Include the last{" "}
            <Input
              aria-label="History in hours"
              type="number"
              min={1}
              max={336}
              value={hours}
              className="w-20"
              onChange={(event) => setHours(Number(event.target.value))}
            />{" "}
            hours
          </label>
        </details>
      )}
      <p className="text-xs text-muted-foreground">
        Applies to {agent}. Lens sends request previews through your gateway to discover categories. Incoming runs use the discovery and
        embedding models for map positions and the classification model for category assignments. These calls incur model costs. You can
        pause anytime.
      </p>
      {!view.can_write && (
        <p role="status" className="text-sm">
          A Lens administrator can start classification.
        </p>
      )}
      {start.error && (
        <p role="alert" className="text-sm text-destructive">
          {start.error.message}
        </p>
      )}
      {refresh.error && (
        <p role="alert" className="text-sm text-destructive">
          Could not refresh gateway models. Try again.
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button
          type="submit"
          disabled={!view.can_write || !valid || start.isPending || !Number.isFinite(hours) || hours < 1 || hours > 336}
        >
          {start.isPending ? "Starting…" : taxonomy.active ? "Save and classify" : "Start classifying"}
        </Button>
        <Button type="button" variant="ghost" disabled={!view.can_write || refresh.isPending} onClick={() => refresh.mutate()}>
          Refresh models
        </Button>
      </div>
      {!valid && (
        <p role="status" className="text-xs text-muted-foreground">
          Choose an available model for all three roles. Classification requires a decision model.
        </p>
      )}
    </form>
  );
}

export function ContinuousProfiles({
  agent,
  window,
  overview,
  configuring,
  onConfiguring,
}: {
  agent: string;
  window: TimeWindow;
  overview?: ProfilesOverview;
  configuring: boolean;
  onConfiguring: (open: boolean) => void;
}) {
  const api = useProfilesApi();
  const client = useQueryClient();
  const settings = useQuery({
    queryKey: settingsKey(api.scope, agent),
    queryFn: ({ signal }) => api.settings(agent, signal),
    refetchInterval: 5000,
  });
  const taxonomy = useQuery({
    queryKey: taxonomyKey(api.scope, agent),
    queryFn: ({ signal }) => api.taxonomy(agent, signal),
    refetchInterval: 5000,
  });
  const [editing, setEditing] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const saved = settings.data?.settings;
  const active = taxonomy.data?.active;
  const job = taxonomy.data?.taxonomy;
  const started = !!saved?.automation || !!active || job?.status === "discovering";
  const preview = useQuery({
    queryKey: ["lens", "profile-collection", api.scope, agent, saved?.automation?.start_ms],
    queryFn: ({ signal }) =>
      api.preview(
        {
          agent,
          window: {
            startMs: saved?.automation?.start_ms ?? Date.now() - 86_400_000,
            endMs: Date.now(),
          },
          maxRuns: 200,
        },
        signal,
      ),
    enabled: !!saved?.automation && !active && !job,
    refetchInterval: 5000,
  });
  const change = useMutation({
    mutationFn: async () => {
      if (!saved) return;
      if (saved.enabled)
        return api.saveSettings({
          agent,
          revision: saved.revision,
          models: saved.models,
          enabled: false,
        });
      return api.start({
        agent,
        revision: saved.revision,
        models: saved.models,
        start_ms: saved.automation?.start_ms ?? Date.now() - 86_400_000,
      });
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: settingsKey(api.scope, agent) }),
        client.invalidateQueries({ queryKey: taxonomyKey(api.scope, agent) }),
      ]),
  });
  if (!settings.data || !taxonomy.data) {
    if (connectionAuthStatus(settings.error) === 403 || connectionAuthStatus(taxonomy.error) === 403)
      return (
        <p role="status" className="lens-panel px-4 py-3 text-sm text-muted-foreground">
          Task discovery is managed by your Lens administrator.
        </p>
      );
    if (settings.error || taxonomy.error)
      return (
        <div role="alert" className="lens-panel p-4">
          <p>Could not load saved classification settings.</p>
          <Button
            variant="outline"
            onClick={() => {
              void settings.refetch();
              void taxonomy.refetch();
            }}
          >
            Try again
          </Button>
        </div>
      );
    return <LoadingState title="Loading saved setup…" description="Checking your models, categories, and background progress." />;
  }
  const failed = overview?.profiles.find((profile) => profile.source === "failed")?.run_count ?? 0;
  const pending = overview?.pending_runs ?? overview?.profiles.find((profile) => profile.source === "pending")?.run_count ?? 0;
  const status =
    !saved?.enabled && started
      ? "Task discovery paused"
      : job?.status === "failed"
        ? "Discovery needs attention"
        : job?.status === "discovering"
          ? (job.progress ?? "Discovering categories")
          : active
            ? pending > 0
              ? `Classifying ${pending.toLocaleString()} runs`
              : "Classifying incoming runs"
            : `Waiting for traffic · ${preview.data?.eligible_runs ?? 0} of 20 completed runs`;
  const setup = <ModelSetup key={agent} agent={agent} view={settings.data} taxonomy={taxonomy.data} onSaved={() => onConfiguring(false)} />;
  return (
    <>
      {!started ? (
        <section aria-label="Task discovery" className="lens-panel flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <p role="status" className="text-sm text-muted-foreground">
            Task discovery is disabled
          </p>
          <Button size="sm" variant="outline" onClick={() => onConfiguring(true)}>
            {settings.data.can_write ? "Set it up" : "View setup"}
          </Button>
        </section>
      ) : (
        <section aria-label="Classification status" className="lens-panel flex flex-col gap-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p role="status" className="text-sm font-medium">
                {status}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {!saved?.enabled
                  ? "Your categories and results are kept. Resume to continue discovery and catch up on incoming runs."
                  : active
                    ? "Updates automatically. Each point is one agent run."
                    : "You can leave this page. Discovery and classification continue in the background."}
              </p>
            </div>
            <div className="flex gap-2">
              {active && (
                <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
                  Edit categories
                </Button>
              )}
              {settings.data.can_write && (
                <Button size="sm" variant="outline" disabled={change.isPending} onClick={() => change.mutate()}>
                  {saved?.enabled ? "Pause" : "Resume"}
                </Button>
              )}
            </div>
          </div>
          {!active && !job && preview.error && (
            <p role="alert" className="text-xs text-destructive">
              Could not count recent traffic. Retrying automatically.
            </p>
          )}
          {(job?.error || active?.error) && (
            <div role="alert" className="text-sm text-destructive">
              <p>{job?.error ?? active?.error}</p>
              <Button size="sm" variant="outline" onClick={() => onConfiguring(true)}>
                Review models and retry
              </Button>
            </div>
          )}
          {failed > 0 && (
            <p role="alert" className="text-xs text-destructive">
              {failed} runs could not be classified. Check the classification model, then save to retry.
            </p>
          )}
          {(change.error || settings.error || taxonomy.error) && (
            <p role="alert" className="text-xs text-destructive">
              {change.error?.message ?? "Could not refresh status. Showing the last successful update and retrying."}
            </p>
          )}
        </section>
      )}
      <Sheet open={configuring} onOpenChange={onConfiguring}>
        <SheetContent className="overflow-y-auto sm:max-w-lg">
          <SheetHeader>
            <SheetTitle>{started ? "Classification settings" : "Set up task discovery"}</SheetTitle>
            <SheetDescription>
              {started
                ? `Models and processing for ${agent}`
                : `Choose three models. Lens discovers categories from ${agent}’s recent traffic and classifies incoming runs automatically.`}
            </SheetDescription>
          </SheetHeader>
          <div className="flex flex-col gap-5 p-4">
            {setup}
            {active?.discovery && (
              <p className="text-xs text-muted-foreground">
                Discovered
                {active.discovered_at ? ` ${formatDate(active.discovered_at)}` : ""} from {active.discovery.sampled_runs.toLocaleString()}{" "}
                runs, {formatRange(active.discovery.start_ms, active.discovery.end_ms)}
              </p>
            )}
            <Button
              variant="outline"
              onClick={() => {
                onConfiguring(false);
                setAdvanced(true);
              }}
            >
              Discovery details and advanced controls
            </Button>
          </div>
        </SheetContent>
      </Sheet>
      <DiscoverySettingsSheet agent={agent} window={window} open={advanced} onOpenChange={setAdvanced} />
      {active && (
        <CategoryEditor agent={agent} active={active} canWrite={settings.data.can_write} open={editing} onOpenChange={setEditing} />
      )}
    </>
  );
}
