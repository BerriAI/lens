"use client";

import { useEffect } from "react";
import { useLocalStorage } from "usehooks-ts";
import { useLensHost } from "../../../host/LensHost";
import { useLensRoute } from "../route";
import { findingKey, type InboxRow, type OwnedFinding } from "./inbox";

export function readFindingState(value: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return {};
  }
}

export function isFindingUnread(row: InboxRow, read: Readonly<Record<string, string>>): boolean {
  return row.sources.some(({ lens, finding }) => read[findingKey(lens, finding)] !== finding.last_seen);
}

export function markFindingsRead(read: Readonly<Record<string, string>>, sources: readonly OwnedFinding[]): Record<string, string> {
  return { ...read, ...Object.fromEntries(sources.map(({ lens, finding }) => [findingKey(lens, finding), finding.last_seen])) };
}

export function useMarkFindingsRead(sources: readonly OwnedFinding[]) {
  const [read, setRead] = useFindingReadState();
  useEffect(() => {
    if (sources.some(({ lens, finding }) => read[findingKey(lens, finding)] !== finding.last_seen)) {
      setRead((current) => markFindingsRead(current, sources));
    }
  }, [sources, read, setRead]);
}

export function useFindingReadState() {
  const { demo } = useLensRoute();
  const host = useLensHost();
  return useLocalStorage<Record<string, string>>(
    `lens.findings.read.v1:${demo ? "demo" : encodeURIComponent(host.user?.name ?? "workspace")}`,
    {},
    { initializeWithValue: false, deserializer: readFindingState },
  );
}
