import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../../../lib/http/requests";
import type { paths } from "../../../lib/http/schema";
import { Button } from "../../ui/button";
import { useNow } from "../../../hooks/useNow";
import { useLensAccessToken } from "../data/LensServices";
import type { Configuration } from "./types";

const endpoint = "/lens/company/analysis-progress";
type Read = paths[typeof endpoint]["get"];
export type AnalysisCounts =
  Read["responses"][200]["content"]["application/json"];
type Range = Read["parameters"]["query"];

function estimate(seconds: number) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return "About " + minutes + " min left";
  const hours = Math.round(minutes / 60);
  if (hours < 48)
    return "About " + hours + (hours === 1 ? " hour" : " hours") + " left";
  return "About " + Math.round(hours / 24) + " days left";
}

export function AnalysisProgress({
  range,
  pause,
  canManage,
  openSettings,
}: {
  range: Range;
  pause?: Configuration["analysis_pause"];
  canManage: boolean;
  openSettings: () => void;
}) {
  const token = useLensAccessToken();
  const now = useNow(60_000);
  const result = useQuery({
    queryKey: ["company-analysis-progress", token, range],
    queryFn: ({ signal }) =>
      apiClient.get<AnalysisCounts>(endpoint, {
        accessToken: token,
        query: range,
        signal,
        timeoutMs: 15_000,
      }),
    staleTime: 60_000,
    refetchInterval: 60_000,
    retry: false,
  });
  const data = result.data;
  const fresh = !result.isError;
  const paused = pause && Date.parse(pause.retry_at) > now;
  if (!data && fresh && !paused) return null;
  if (
    fresh &&
    data &&
    !paused &&
    !data.queued &&
    !data.excluded &&
    !data.waiting_idle
  )
    return null;
  const done = data ? data.categorized + data.no_content : 0;
  const total = done + (data?.queued ?? 0);
  const moving = !!(
    fresh &&
    data?.recent &&
    data.last_completed * 1000 >= now - 120_000
  );
  const title = paused
    ? pause.reason === "rate_limited"
      ? "Analysis paused at the model rate limit"
      : "Decision model unavailable"
    : !fresh
      ? "Analysis status unavailable"
      : data?.queued
        ? moving
          ? "Processing sessions"
          : "Sessions queued for analysis"
        : data?.waiting_idle
          ? "Waiting for sessions to finish"
          : "Historical sessions excluded";
  const wait = paused
    ? "Retry at " +
      new Date(pause.retry_at).toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
      })
    : data?.queued && fresh
      ? moving && data.active_minutes >= 3
        ? estimate((600 * data.queued) / data.recent)
        : "ETA pending"
      : null;
  return (
    <section
      aria-label="Analysis progress"
      className="border-b px-[var(--lens-page-gutter)] py-2 text-sm"
    >
      <div
        className="flex flex-wrap items-center gap-x-3 gap-y-1"
        role="status"
      >
        <strong className="font-medium">{title}</strong>
        {fresh && data && data.queued > 0 && (
          <>
            <progress
              className="h-1.5 w-20 accent-primary"
              aria-label="Sessions checked"
              value={done}
              max={total}
            />
            <span>
              {done.toLocaleString()} of {total.toLocaleString()} checked
            </span>
          </>
        )}
        {wait && <span className="text-muted-foreground">{wait}</span>}
        {result.isError && (
          <Button
            size="sm"
            variant="link"
            onClick={() => void result.refetch()}
          >
            Retry
          </Button>
        )}
      </div>
      {fresh && data && (
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {done > 0 && (
            <span>
              {data.categorized.toLocaleString()} categorized
              {data.no_content > 0 &&
                " · " +
                  data.no_content.toLocaleString() +
                  " without captured content"}
            </span>
          )}
          {data.waiting_idle > 0 && (
            <span>
              {data.waiting_idle.toLocaleString()} waiting for 30 minutes of
              inactivity
            </span>
          )}
          {data.excluded > 0 && (
            <span>
              {data.excluded.toLocaleString()} outside the analysis window
              {canManage && (
                <>
                  {" "}
                  ·{" "}
                  <button
                    type="button"
                    className="underline underline-offset-2"
                    onClick={openSettings}
                  >
                    Review history settings
                  </button>
                </>
              )}
            </span>
          )}
        </div>
      )}
    </section>
  );
}
