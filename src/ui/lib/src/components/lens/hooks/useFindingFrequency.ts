"use client";

import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useLensApi } from "../data/LensServices";
import { lensKeys, lensQueries } from "../data/queries";
import { findingHistoryFrequency, type Frequency } from "../model/frequency";
import type { OwnedFinding } from "../model/inbox";

export function useFindingFrequency(
  sources: readonly OwnedFinding[],
): Frequency {
  const api = useLensApi();
  const lenses = [
    ...new Map(sources.map(({ lens }) => [lens.id, lens])).values(),
  ];
  const histories = useQueries({
    queries: lenses.map((lens) => lensQueries.findingHistory(api, lens.id)),
  });
  const client = useQueryClient();
  const latestRuns = lenses
    .map(({ id, jobs: [job] }) => `${id}:${job?.id}:${job?.status}`)
    .join();
  const measured = useRef(latestRuns);
  const ids = lenses.map(({ id }) => id).join();
  useEffect(() => {
    if (measured.current === latestRuns) return;
    measured.current = latestRuns;
    ids
      .split(",")
      .forEach((id) =>
        client.invalidateQueries(
          { queryKey: lensKeys.findingHistory(api.scope, id) },
          { cancelRefetch: false },
        ),
      );
  }, [api.scope, client, ids, latestRuns]);
  return findingHistoryFrequency(
    sources.map(({ lens, finding }) => ({ lensId: lens.id, finding })),
    new Map(
      histories.flatMap(({ data }, index) =>
        Array.isArray(data?.investigated) && Array.isArray(data.affected)
          ? [[lenses[index].id, data] as const]
          : [],
      ),
    ),
  );
}
