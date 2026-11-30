import {
  infiniteQueryOptions,
  keepPreviousData,
  queryOptions,
} from "@tanstack/react-query";
import { hasActiveJob } from "../model/status";
import type { Sample, Settings, ActivitySelection, Job } from "../model/types";
import type { LensApi } from "./service";

type Activity = Awaited<ReturnType<LensApi["activity"]>>;
const LIVE_REVIEW_POLL_MS = 1500;

export const lensKeys = {
  all: ["lens"] as const,
  lists: () => [...lensKeys.all, "list"] as const,
  list: (scope: string) => [...lensKeys.lists(), { scope }] as const,
  histories: () => [...lensKeys.all, "history"] as const,
  history: (scope: string, lensId: string | undefined, offset: number) =>
    [...lensKeys.histories(), { scope, lensId, offset }] as const,
  findingHistory: (scope: string, lensId: string) =>
    [...lensKeys.histories(), "findings", { scope, lensId }] as const,
  runs: () => [...lensKeys.all, "run"] as const,
  run: (scope: string, lensId: string | undefined, batchId: string) =>
    [...lensKeys.runs(), { scope, lensId, batchId }] as const,
  reviews: (
    scope: string,
    page: { lensId: string; jobId: string; attempt: number; after: number },
  ) => [...lensKeys.all, "reviews", { scope, ...page }] as const,
  evidence: (
    scope: string,
    lensId: string | undefined,
    evidenceId: string | undefined,
    offset: number,
  ) =>
    [
      ...lensKeys.all,
      "evidence",
      { scope, lensId, evidenceId, offset },
    ] as const,
  models: (scope: string) => [...lensKeys.all, "models", { scope }] as const,
  modelDetails: (scope: string) =>
    [...lensKeys.all, "model-details", { scope }] as const,
  gateway: (scope: string) => [...lensKeys.all, "gateway", { scope }] as const,
  activity: (scope: string) =>
    [...lensKeys.all, "activity-available", { scope }] as const,
  signalConfig: (scope: string) =>
    [...lensKeys.all, "signal-config", { scope }] as const,
  signalOverview: (scope: string) =>
    [...lensKeys.all, "signal-overview", { scope }] as const,
  discoveries: () => [...lensKeys.all, "discovery"] as const,
  discovery: (
    scope: string,
    source: Settings["source"],
    hours: number | undefined,
  ) => [...lensKeys.discoveries(), { scope, source, hours }] as const,
  preview: (scope: string, selection: ActivitySelection, asOf: string) =>
    [...lensKeys.all, "preview", { scope, selection, asOf }] as const,
  agents: (scope: string) => [...lensKeys.all, "agents", { scope }] as const,
};

export const lensQueries = {
  list(api: LensApi) {
    return queryOptions({
      queryKey: lensKeys.list(api.scope),
      queryFn: () => api.lenses(),
      staleTime: 5000,
    });
  },
  models(api: LensApi) {
    return queryOptions({
      queryKey: lensKeys.models(api.scope),
      queryFn: () => api.models(),
    });
  },
  modelDetails(api: LensApi) {
    return queryOptions({
      queryKey: lensKeys.modelDetails(api.scope),
      queryFn: () => api.modelDetails(),
    });
  },
  gateway(api: LensApi) {
    return queryOptions({
      queryKey: lensKeys.gateway(api.scope),
      queryFn: () => api.gateway(),
      staleTime: 30_000,
    });
  },
  signalConfig(api: LensApi) {
    return queryOptions({
      queryKey: lensKeys.signalConfig(api.scope),
      queryFn: () => api.signalConfig(),
      staleTime: 5000,
    });
  },
  signalOverview(api: LensApi) {
    return queryOptions({
      queryKey: lensKeys.signalOverview(api.scope),
      queryFn: () => api.signalOverview(),
      staleTime: 15_000,
    });
  },
  activity(api: LensApi, loaded: boolean) {
    const options = {
      queryKey: lensKeys.activity(api.scope),
      queryFn: () => api.activity(),
      enabled: loaded,
      refetchInterval: ({ state }: { state: { data?: Activity } }) =>
        state.data?.traces && state.data.requests ? false : 5000,
    };
    return queryOptions(options);
  },
  history(
    api: LensApi,
    {
      lensId,
      historyOffset,
    }: { lensId: string | undefined; historyOffset: number },
  ) {
    const options = {
      queryKey: lensKeys.history(api.scope, lensId, historyOffset),
      enabled: !!lensId,
      queryFn: () => api.runs(lensId as string, historyOffset),
      refetchInterval: ({ state }: { state: { data?: Job[] } }) =>
        state.data && hasActiveJob(state.data) ? 10000 : false,
    };
    return queryOptions(options);
  },
  findingHistory(api: LensApi, lensId: string) {
    return queryOptions({
      queryKey: lensKeys.findingHistory(api.scope, lensId),
      queryFn: () => api.findingHistory(lensId),
      staleTime: 15_000,
    });
  },
  run(api: LensApi, lensId: string | undefined, batchId: string) {
    const options = {
      queryKey: lensKeys.run(api.scope, lensId, batchId),
      enabled: !!lensId && !["latest", "all"].includes(batchId),
      queryFn: () => api.run(lensId as string, batchId),
    };
    return queryOptions(options);
  },
  reviews(
    api: LensApi,
    {
      lensId,
      jobId,
      attempt,
      after,
      live,
    }: {
      lensId: string;
      jobId: string;
      attempt: number;
      after: number;
      live: boolean;
    },
  ) {
    const cursor = { lensId, jobId, attempt, after };
    const options = {
      queryKey: lensKeys.reviews(api.scope, cursor),
      queryFn: () => api.reviews(lensId, jobId, after),
      refetchInterval: live ? LIVE_REVIEW_POLL_MS : (false as const),
    };
    return queryOptions(options);
  },
  evidence(
    api: LensApi,
    {
      lensId,
      evidenceId,
      requestOffset,
      source,
    }: {
      lensId: string | undefined;
      evidenceId: string | undefined;
      requestOffset: number;
      source: string | undefined;
    },
  ) {
    const options = {
      queryKey: lensKeys.evidence(api.scope, lensId, evidenceId, requestOffset),
      enabled: !!lensId && source === "requests",
      queryFn: () =>
        api.execution(lensId as string, evidenceId ?? "", requestOffset),
    };
    return queryOptions(options);
  },
  discovery(
    api: LensApi,
    { value, enabled }: { value: ActivitySelection; enabled: boolean },
  ) {
    const unfiltered = {
      source: value.source,
      service: "",
      filters: [],
      lookback_hours: value.lookback_hours,
    };
    const options = {
      queryKey: lensKeys.discovery(
        api.scope,
        value.source,
        value.lookback_hours,
      ),
      queryFn: () => api.sample(unfiltered, 0, new Date().toISOString()),
      staleTime: 60000,
      enabled,
    };
    return queryOptions(options);
  },
  preview(
    api: LensApi,
    {
      scope,
      asOf,
      enabled,
    }: { scope: ActivitySelection; asOf: string; enabled: boolean },
  ) {
    const options = {
      queryKey: lensKeys.preview(api.scope, scope, asOf),
      initialPageParam: 0,
      queryFn: ({ pageParam }: { pageParam: number }) =>
        api.sample(scope, pageParam, asOf),
      getNextPageParam: (lastPage: Sample) => lastPage.next_offset ?? undefined,
      enabled,
      staleTime: 30000,
      gcTime: 60_000,
      placeholderData: keepPreviousData,
    };
    return infiniteQueryOptions(options);
  },
  agents(api: LensApi) {
    const options = {
      queryKey: lensKeys.agents(api.scope),
      queryFn: () => api.agents(),
      staleTime: 60000,
    };
    return queryOptions(options);
  },
};
