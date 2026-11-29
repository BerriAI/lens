"use client";

import { useQueries } from "@tanstack/react-query";
import { useLensApi } from "../data/LensServices";
import { lensQueries } from "../data/queries";
import { findingHistoryFrequency, type FindingSource, type Frequency } from "../model/frequency";

export function useFindingFrequency(sources: readonly FindingSource[]): Frequency {
  const api = useLensApi();
  const lensIds = [...new Set(sources.map(({ lensId }) => lensId))];
  const histories = useQueries({ queries: lensIds.map((id) => lensQueries.findingHistory(api, id)) });
  return findingHistoryFrequency(
    sources,
    new Map(
      histories.flatMap(({ data }, index) =>
        Array.isArray(data?.investigated) && Array.isArray(data.affected) ? [[lensIds[index], data] as const] : [],
      ),
    ),
  );
}
