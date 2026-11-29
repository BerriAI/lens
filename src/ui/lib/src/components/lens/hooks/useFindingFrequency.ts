"use client";

import { useQueries } from "@tanstack/react-query";
import { useLensApi } from "../data/LensServices";
import { lensQueries } from "../data/queries";
import { findingHistoryFrequency, type Frequency } from "../model/frequency";
import type { OwnedFinding } from "../model/inbox";

export function useFindingFrequency(sources: readonly OwnedFinding[]): Frequency {
  const api = useLensApi();
  const lenses = [...new Map(sources.map(({ lens }) => [lens.id, lens])).values()];
  const histories = useQueries({ queries: lenses.map((lens) => lensQueries.findingHistory(api, lens)) });
  return findingHistoryFrequency(
    sources.map(({ lens, finding }) => ({ lensId: lens.id, finding })),
    new Map(
      histories.flatMap(({ data }, index) =>
        Array.isArray(data?.investigated) && Array.isArray(data.affected) ? [[lenses[index].id, data] as const] : [],
      ),
    ),
  );
}
