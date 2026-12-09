"use client";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { parseAsStringLiteral, parseAsString, useQueryStates, useQueryState } from "nuqs";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../ui/button";
import { apiClient } from "../../../lib/http/requests";
import { ApiError, isStorageMemoryLimit } from "../../../lib/http/client";
import { useLensAccessToken } from "../data/LensServices";
import { tabsForView, useLensRoute } from "../route";
import { CompanyWorkspace } from "./Workspace";
import { accessDenied, WorkspaceReadError, workspaceRetryInterval } from "./WorkspaceReadError";
import type { Experience, Mode, StorageCapacity } from "./types";
import { LensViewContext } from "./ViewSwitch";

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
      const saved = window.localStorage.getItem(prefKey);
      return saved === "company" || saved === "developer" ? saved : null;
    } catch {
      return null;
    }
  };
  const current: View =
    (route.demo ? demoView : view) ??
    (stored() as View | null) ??
    (data?.mode === "company" || data?.mode === "unconfigured" ? "company" : "developer");
  const [, clearContext] = useQueryStates({
    company_scope: parseAsString,
    match: parseAsString,
    agent: parseAsString,
    prompt: parseAsString,
    prompt_version: parseAsString,
    prompt_view: parseAsString,
    prompt_tab: parseAsString,
  });
  const choose = useCallback(
    (next: View) => {
      try {
        window.localStorage.setItem(prefKey, next);
      } catch {
        /* URL remains usable. */
      }
      void (route.demo ? setDemoView : setView)(next);
      void clearContext({
        company_scope: null,
        match: null,
        agent: null,
        prompt: null,
        prompt_version: null,
        prompt_view: null,
        prompt_tab: null,
      });
      route.setTab(tabsForView(next === "company" ? "executive" : "developer")[0] ?? "traces");
    },
    [prefKey, route, setView, setDemoView, clearContext],
  );
  const viewState = useMemo(() => ({ current, choose }), [current, choose]);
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
      }
      choose(input.view);
    },
  });
  const [, clearScope] = useQueryStates({
    company_scope: parseAsString,
    match: parseAsString,
    demo_models: parseAsString,
    prompt: parseAsString,
    prompt_version: parseAsString,
    prompt_view: parseAsString,
    prompt_tab: parseAsString,
  });
  const onDemo = (next: boolean) => {
    void clearScope({
      company_scope: null,
      match: null,
      demo_models: null,
      prompt: null,
      prompt_version: null,
      prompt_view: null,
      prompt_tab: null,
    });
    void setDemoMode(
      next &&
        (data?.mode === "company" ||
          data?.mode === "unconfigured" ||
          data?.mode === "both" ||
          view === "company")
        ? (data?.mode ?? "developer")
        : null,
    );
    void setDemoView(next ? current : null);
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
  const settings =
    data.can_manage && !readOnly && !route.demo ? (
      <ModeSettings
        key={data.mode}
        data={{ ...data, can_manage: data.can_manage && !readOnly }}
        current={current}
        onView={choose}
        onSave={select}
        busy={mutation.isPending}
        error={error}
      />
    ) : null;
  return (
    <LensViewContext.Provider value={viewState}>
    <div className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col">
      {!route.demo && data.can_scope && data.storage_capacity && <CapacityNotice initial={data.storage_capacity} />}
      {current === "company"
        ? <CompanyWorkspace experience={data} settings={settings} toggle={toggle} onExitDemo={() => onDemo(false)} />
        : developer(settings, onDemo)}
    </div>
    </LensViewContext.Provider>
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
  onSave,
  busy,
  error,
}: {
  data: Experience;
  current: View;
  onView: (v: View) => void;
  onSave: (m: Mode, v: View, backfill?: boolean) => void;
  busy: boolean;
  error: ReactNode;
}) {
  const [mode, setMode] = useState<Mode>(data.mode === "unconfigured" ? "company" : data.mode);
  const [backfill, setBackfill] = useState(false);
  return (
    <section className="rounded-lg border bg-card p-5 text-sm">
      <h2 className="mb-3 font-semibold">Background analysis</h2>
      {data.can_manage ? (
        <>
          <label className="flex flex-wrap items-center gap-3">
            Run analysis for
            <select
              className="rounded-md border bg-background px-2 py-1.5"
              value={mode}
              onChange={(e) => setMode(e.target.value as Mode)}
            >
              <option value="company">Company usage only</option>
              <option value="developer">Agent development only</option>
              <option value="both">Both experiences</option>
            </select>
          </label>
          <p className="mt-2 text-muted-foreground">
            Only enabled analyses can make model calls. Switching applies to everyone in this workspace.
          </p>
          {mode !== "developer" && (
            <label className="my-3 flex items-center gap-2">
              <input type="checkbox" checked={backfill} onChange={(e) => setBackfill(e.target.checked)} />
              Analyze historical traces too
            </label>
          )}
          <Button
            className="mt-3"
            size="sm"
            disabled={busy || (mode === data.mode && !backfill)}
            onClick={() =>
              onSave(mode, mode === "both" ? current : mode === "company" ? "company" : "developer", backfill)
            }
          >
            Save changes
          </Button>
        </>
      ) : (
        <p>Your administrator manages which analyses run.</p>
      )}
      {error}
    </section>
  );
}
