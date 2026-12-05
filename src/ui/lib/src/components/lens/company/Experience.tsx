"use client";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { parseAsStringLiteral, parseAsString, useQueryStates, useQueryState } from "nuqs";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Building2, Bot } from "lucide-react";
import { Button } from "../../ui/button";
import { apiClient } from "../../../lib/http/requests";
import { ApiError } from "../../../lib/http/client";
import { useLensAccessToken } from "../data/LensServices";
import { useLensRoute } from "../route";
import { CompanyWorkspace } from "./Workspace";
import type { Experience, Mode } from "./types";

type View = "company" | "developer";
const viewParser = parseAsStringLiteral(["company", "developer"] as const);
const demoModes = parseAsStringLiteral(["company", "developer", "both", "unconfigured"] as const);
const choices = [
  {
    view: "company",
    label: "I want to understand how my company uses AI.",
    icon: Building2,
  },
  {
    view: "developer",
    label: "I want to improve agents I’m building.",
    icon: Bot,
  },
] as const;
export function ExperienceBoundary({
  developer,
  renderToggle,
  readOnly,
}: {
  developer: (settings: ReactNode, onDemo: (next: boolean) => void) => ReactNode;
  renderToggle: (onChange: (next: boolean) => void) => ReactNode;
  readOnly: boolean;
}) {
  const token = useLensAccessToken();
  const route = useLensRoute();
  const [demoMode, setDemoMode] = useQueryState("demo_mode", demoModes);
  const [view, setView] = useQueryState("experience", viewParser);
  const [demoView, setDemoView] = useQueryState("demo_view", viewParser);
  const cache = useQueryClient();
  const key = useMemo(() => ["workspace-experience", token], [token]);
  const live = useQuery({
    queryKey: key,
    enabled: !route.demo,
    retry: false,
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
      : data?.mode === "company"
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
      }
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
  if (!route.demo && live.isError)
    return (
      <div role="alert" className="m-auto space-y-3">
        Could not load workspace settings. <Button onClick={() => void live.refetch()}>Retry</Button>
        {toggle}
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
  if (data.mode === "unconfigured")
    return (
      <main className="lens-workspace flex h-full w-full flex-col bg-background">
        <header className="flex justify-end border-b p-4">{toggle}</header>
        <section className="m-auto w-full max-w-xl space-y-5 p-6">
          <h1 className="text-2xl font-semibold tracking-tight">What are you using Lens for?</h1>
          {data.can_manage ? (
            choices.map(({ view: next, label, icon: Icon }) => (
              <button
                key={next}
                disabled={mutation.isPending}
                onClick={() => select(next, next)}
                className="flex w-full items-center gap-4 rounded-lg border bg-card p-5 text-left font-medium hover:bg-muted focus-visible:ring-2"
              >
                <Icon className="size-5 text-muted-foreground" />
                {label}
                <ArrowRight className="ml-auto size-4" />
              </button>
            ))
          ) : (
            <p>Your workspace administrator can select an experience.</p>
          )}
          <p className="text-sm text-muted-foreground">You can switch this in Settings.</p>
          {error}
        </section>
      </main>
    );
  const settings =
    (data.can_manage && !readOnly) || data.mode === "both" ? (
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
  return current === "company" ? (
    <CompanyWorkspace experience={data} settings={settings} toggle={toggle} />
  ) : (
    <>{developer(settings, onDemo)}</>
  );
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
  const [mode, setMode] = useState<Mode>(data.mode);
  const [backfill, setBackfill] = useState(false);
  return (
    <section className="rounded-lg border bg-card p-5 text-sm">
      <h2 className="mb-3 font-semibold">Workspace experience</h2>
      {data.mode === "both" && (
        <label className="mb-4 flex items-center gap-3">
          My view
          <select
            className="rounded-md border bg-background px-2 py-1.5"
            value={current}
            onChange={(e) => onView(e.target.value as View)}
          >
            <option value="company">Company usage</option>
            <option value="developer">Developer</option>
          </select>
        </label>
      )}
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
