"use client";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { parseAsStringLiteral, parseAsString, useQueryStates, useQueryState } from "nuqs";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../../ui/dialog";
import { apiClient } from "../../../lib/http/requests";
import { ApiError, isStorageMemoryLimit } from "../../../lib/http/client";
import { useLensAccessToken } from "../data/LensServices";
import { useLensRoute } from "../route";
import { CompanyWorkspace } from "./Workspace";
import { accessDenied, WorkspaceReadError, workspaceRetryInterval } from "./WorkspaceReadError";
import type { Experience, Mode, StorageCapacity } from "./types";

type View = "company" | "developer";
const viewParser = parseAsStringLiteral(["company", "developer"] as const);
const demoModes = parseAsStringLiteral(["company", "developer", "both", "unconfigured"] as const);
export function ExperienceBoundary({
  developer,
  renderToggle,
  readOnly,
  admin,
}: {
  developer: (settings: ReactNode, onDemo: (next: boolean) => void) => ReactNode;
  renderToggle: (onChange: (next: boolean) => void) => ReactNode;
  readOnly: boolean;
  admin: boolean;
}) {
  const token = useLensAccessToken();
  const route = useLensRoute();
  const [demoMode, setDemoMode] = useQueryState("demo_mode", demoModes);
  const [view, setView] = useQueryState("experience", viewParser);
  const [demoView, setDemoView] = useQueryState("demo_view", viewParser);
  const cache = useQueryClient();
  const [editing, setEditing] = useState(false);
  const key = useMemo(() => ["workspace-experience", token], [token]);
  const live = useQuery<Experience | null>({
    queryKey: key,
    enabled: !route.demo,
    retry: false,
    refetchInterval: (q) => workspaceRetryInterval(q.state.error),
    queryFn: async ({ signal }) => {
      try {
        return await apiClient.get<Experience>("/lens/workspace/experience", {
          accessToken: token,
          signal, timeoutMs: 15_000,
        });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
  });
  const preview: Experience = {
    mode: demoMode ?? (view === "company" ? "company" : "developer"),
    revision: 0,
    can_manage: true,
    can_scope: true,
    user_id: "demo",
    name: "Alex Morgan",
  };
  const result = route.demo ? preview : live.data;
  const data = result && {
    ...result,
    can_manage: result.can_manage && !readOnly,
  };
  const prefKey = (route.demo ? "lens-demo-view:" : "lens-view:") + (data?.user_id ?? "");
  const stored = () => {
    try {
      return window.localStorage.getItem(prefKey);
    } catch {
      return null;
    }
  };
  const current: View =
    data?.mode === "both"
      ? ((route.demo ? demoView : view) ?? (stored() === "company" ? "company" : "developer"))
      : (data?.mode === "company" || data?.mode === "unconfigured")
        ? "company"
        : "developer";
  const choose = useCallback(
    (next: View) => {
      try {
        window.localStorage.setItem(prefKey, next);
      } catch {
        /* URL remains usable. */
      }
      void (route.demo ? setDemoView : setView)(next);
      route.setTab(next === "company" ? "overview" : "traces");
    },
    [prefKey, route, setView, setDemoView],
  );
  const mutation = useMutation({
    mutationFn: async (input: { mode: Mode; view: View; backfill: boolean }) => {
      if (route.demo) {
        await setDemoMode(input.mode);
      } else {
        await apiClient.put("/lens/workspace/experience", {
          accessToken: token,
          body: {
            revision: data?.revision,
            mode: input.mode,
            backfill: input.backfill,
          },
        });
        await cache.invalidateQueries({ queryKey: key });
        void cache.invalidateQueries({ queryKey: ["company-analysis-progress", token] });
      }
      setEditing(false);
      choose(input.view);
    },
  });
  const [, clearScope] = useQueryStates({
    company_scope: parseAsString,
    match: parseAsString,
    demo_models: parseAsString,
  });
  const onDemo = (next: boolean) => {
    void clearScope({ company_scope: null, match: null, demo_models: null });
    void setDemoMode(
      next &&
        (data?.mode === "company" ||
          data?.mode === "unconfigured" ||
          data?.mode === "both" ||
          view === "company")
        ? (data?.mode ?? "developer")
        : null,
    );
    void setDemoView(next && data?.mode === "both" ? current : null);
    route.setDemo(next);
  };
  const toggle = renderToggle(onDemo);
  if (!route.demo && live.errorUpdatedAt > 0 &&
      (live.data === undefined || (live.isError && !workspaceRetryInterval(live.error))))
    return (
      <div className="m-auto max-w-md p-6">
        <WorkspaceReadError title="Lens couldn’t open this workspace" error={live.error} admin={admin} retry={() => void live.refetch()}>
          {toggle}
        </WorkspaceReadError>
      </div>
    );
  if (!route.demo && live.isPending)
    return <p className="m-auto text-sm text-muted-foreground">Opening Lens…</p>;
  if (!data) return <>{developer(null, onDemo)}</>;
  const select = (mode: Mode, next: View, backfill = false) =>
    mutation.mutate({ mode, view: next, backfill });
  const error = mutation.isError ? (
    <p role="alert" className="text-sm text-destructive">
      {mutation.error.message}
    </p>
  ) : null;
  const openSettings = () => setEditing(true);
  const viewLabels = { company: "Company usage", developer: "Agent development", both: "Company usage and agent development", unconfigured: "Choose a workspace experience" };
  const settings = (data.can_manage || data.mode === "both") && (
    <section className="flex flex-wrap items-center justify-between gap-3 py-5">
      <div className="space-y-1"><h2 className="text-base font-semibold">Workspace experience</h2>
        <p className="text-sm text-muted-foreground">{viewLabels[data.mode]}</p></div>
      <Button variant="outline" size="sm" onClick={openSettings}>Workspace settings</Button>
    </section>
  );
  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col">
      {!route.demo && data.can_scope && data.storage_capacity && <CapacityNotice initial={data.storage_capacity} />}
      {current === "company"
        ? <CompanyWorkspace experience={data} settings={settings} openWorkspaceSettings={openSettings} toggle={toggle} />
        : developer(settings, onDemo)}
      {editing && (data.can_manage || data.mode === "both") && (
        <ModeSettings data={data} current={current} onView={(next) => { choose(next); setEditing(false); }}
          onClose={() => setEditing(false)} onSave={select} busy={mutation.isPending} error={error} />
      )}
    </div>
  );
}
function CapacityNotice({ initial }: { initial: StorageCapacity }) {
  const token = useLensAccessToken();
  const sample = useQuery({
    queryKey: ["storage-capacity", token],
    initialData: initial,
    staleTime: 30_000,
    refetchInterval: (q) => workspaceRetryInterval(q.state.error, 30_000),
    retry: false,
    queryFn: ({ signal }) => apiClient.get<StorageCapacity>("/lens/admin/storage/capacity", {
      accessToken: token, signal, timeoutMs: 15_000,
    }),
  });
  if (accessDenied(sample.error)) return null;
  const capacity: StorageCapacity = sample.isError
    ? { status: isStorageMemoryLimit(sample.error) ? "memory_limited" : "unavailable" }
    : sample.data;
  if (capacity.status === "starting" || capacity.status === "healthy") return null;
  let message;
  if (capacity.status === "warning") {
    const { tracked_bytes, resident_bytes, limit_bytes } = capacity.memory;
    const percent = Math.round(100 * Math.max(tracked_bytes, resident_bytes) / limit_bytes);
    message = `ClickHouse is using ${percent}% of its memory budget. Check running queries and merges. If usage stays high, add RAM to ClickHouse and its host.`;
  } else if (capacity.status === "memory_limited") {
    message = "ClickHouse reached its memory limit. Check available RAM and active queries.";
  } else {
    message = "Lens can’t check ClickHouse memory. Check the database connection and access to system metrics.";
  }
  return <div role="status" className="shrink-0 border-b border-border bg-muted px-4 py-2 text-sm">{message}</div>;
}

function ModeSettings({
  data,
  current,
  onView,
  onClose,
  onSave,
  busy,
  error,
}: {
  data: Experience;
  current: View;
  onView: (v: View) => void;
  onClose: () => void;
  onSave: (m: Mode, v: View, backfill?: boolean) => void;
  busy: boolean;
  error: ReactNode;
}) {
  const [mode, setMode] = useState<Mode>(data.mode === "unconfigured" ? "company" : data.mode);
  const [backfill, setBackfill] = useState(false);
  return (
      <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>Workspace experience</DialogTitle>
            <DialogDescription>{data.can_manage ? "Analysis settings apply to everyone in this workspace." : "Choose which view opens for you."}</DialogDescription>
          </DialogHeader>
          {data.mode === "both" && <label className="grid gap-1.5 text-sm">My view
            <select className="rounded-md border bg-background px-3 py-2" value={current} onChange={(e) => onView(e.target.value as View)}>
              <option value="company">Company usage</option><option value="developer">Developer</option>
            </select>
          </label>}
          {data.can_manage && <>
            <label className="grid gap-1.5 text-sm">Run analysis for
              <select className="rounded-md border bg-background px-3 py-2" value={mode} disabled={busy} onChange={(e) => { setMode(e.target.value as Mode); setBackfill(false); }}>
                <option value="company">Company usage only</option><option value="developer">Agent development only</option><option value="both">Both experiences</option>
              </select>
            </label>
            {mode !== "developer" && <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" disabled={busy} checked={backfill} onChange={(e) => setBackfill(e.target.checked)} />Analyze historical traces too
            </label>}
            {error}
            <div className="flex justify-end gap-2">
              <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
              <Button disabled={busy || (mode === data.mode && !backfill)} onClick={() => onSave(mode, mode === "both" ? current : mode === "company" ? "company" : "developer", backfill)}>
                {busy ? "Saving…" : "Save changes"}
              </Button>
            </div>
          </>}
        </DialogContent>
      </Dialog>
  );
}
