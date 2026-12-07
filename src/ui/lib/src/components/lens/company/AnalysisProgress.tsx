import { useQuery } from "@tanstack/react-query";
import { Info } from "lucide-react";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "../../ui/popover";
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
  const showCount = fresh && data && data.queued > 0;
  const historyOnly = fresh && data && !paused && !data.queued && !data.waiting_idle && data.excluded > 0;
  const historyAction = canManage && (
    <button type="button" className="text-xs underline underline-offset-2" onClick={openSettings}>
      Review history settings
    </button>
  );
  const details = fresh && data && (data.no_content > 0 || data.waiting_idle > 0 || (data.excluded > 0 && !historyOnly));
  return (
    <section aria-label="Analysis progress" className="mx-auto w-full max-w-[1500px] shrink-0 px-[var(--lens-page-gutter)] pt-3 text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {showCount && (
            <progress aria-hidden="true" value={done} max={total}
              className="hidden h-1 w-12 appearance-none overflow-hidden rounded-full bg-muted sm:block [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary" />
          )}
          <span className={showCount && !paused ? "sr-only sm:not-sr-only" : undefined}>{title}</span>
          {showCount && <span className="tabular-nums text-foreground">{done.toLocaleString()} of {total.toLocaleString()} checked</span>}
          {wait && <><span aria-hidden="true">·</span><span>{wait}</span></>}
          {historyOnly && <span>({data.excluded.toLocaleString()})</span>}
        </div>
        {historyOnly && historyAction}
        {details && (
          <Popover>
            <PopoverTrigger aria-label="Analysis details" className="inline-flex size-6 items-center justify-center rounded-sm hover:text-foreground">
              <Info className="size-3.5" aria-hidden="true" />
            </PopoverTrigger>
            <PopoverContent align="start" className="max-w-[calc(100vw-2rem)] gap-2">
              <PopoverTitle>Analysis details</PopoverTitle>
              {data.no_content > 0 && <p>{data.categorized.toLocaleString()} categorized · {data.no_content.toLocaleString()} without captured content</p>}
              {data.waiting_idle > 0 && <p>{data.waiting_idle.toLocaleString()} waiting for 30 minutes of inactivity</p>}
              {data.excluded > 0 && !historyOnly && <div>{data.excluded.toLocaleString()} outside the analysis window {historyAction}</div>}
            </PopoverContent>
          </Popover>
        )}
        {result.isError && <Button size="sm" variant="link" onClick={() => void result.refetch()}>Retry</Button>}
      </div>
    </section>
  );
}
