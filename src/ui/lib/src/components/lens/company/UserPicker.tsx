"use client";
import { useEffect, useState } from "react";
import { queryOptions, skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "../../../lib/http/requests";
import { Bot, Check, ChevronsUpDown, Search, UserRound, UsersRound } from "lucide-react";
import { Input } from "../../ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";

const SHOWN = 100;
export interface ScopeOption {
  value: string;
  label: string;
  caption?: string;
}
export type ScopeLookup = { token: string } & (
  | { path: "/lens/admin/company/skills/audiences"; query: { date: string } }
  | { path: "/lens/admin/company/directory"; query: { start: string; end: string; gateway: boolean } }
);
export function UserPicker({
  options,
  value,
  change,
  fixed = false,
  agents = false,
  lookup,
  label = "Filter users",
  searchLabel = "Find a user or team",
  empty = "No matching users or teams.",
}: {
  options: ScopeOption[];
  value: string;
  change: (value: string) => void;
  fixed?: boolean;
  agents?: boolean;
  lookup?: ScopeLookup;
  label?: string;
  searchLabel?: string;
  empty?: string;
}) {
  const [open, setOpen] = useState(false),
    [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const searchable = !!lookup && open;
  useEffect(() => {
    if (!searchable) return;
    const timer = setTimeout(() => setSearch(query.trim()), 200);
    return () => clearTimeout(timer);
  }, [query, searchable]);
  const cache = useQueryClient();
  const directory = (term: string, selection = false) => queryOptions({
    queryKey: [selection ? "scope-selection" : "scope-lookup", lookup?.token, lookup?.path, lookup?.query, term],
    staleTime: 30_000,
    retry: false,
    queryFn: lookup ? ({ signal }: { signal: AbortSignal }) => apiClient.get<ScopeOption[]>(lookup.path, {
      accessToken: lookup.token, query: { ...lookup.query, search: term }, signal, timeoutMs: 20_000,
    }).then(rows => {
      if (!Array.isArray(rows)) throw new Error("Invalid user directory response");
      return rows;
    }) : skipToken,
  });
  const directoryScope = /^(user|team):/.test(value);
  const selected = useQuery({ ...directory(value.replace(/^(user|team):/, ""), true), enabled: !!lookup && !fixed && directoryScope });
  const found = useQuery({ ...directory(search), enabled: searchable && !fixed });
  const current = selected.data?.find((o) => o.value === value) ?? options.find((o) => o.value === value);
  const labelText = current?.label ?? value.replace(/^(team|user|agent):/, "");
  const Icon = agents ? Bot : value.startsWith("user:") || fixed ? UserRound : UsersRound;
  const selection = (
    <>
      <Icon size={16} aria-hidden />
      <span className="truncate">{labelText}</span>
    </>
  );
  if (fixed) return <div className="org-picker">{selection}</div>;
  const searching = !!lookup && (found.isFetching || search !== query.trim());
  const lookupError = !!lookup && found.isError;
  const choices = lookup && found.data ? [...options.filter(o => o.value === "all"), ...found.data] : options;
  const filtered = choices.filter((o) =>
    (o.label + " " + o.value + " " + (o.caption ?? "")).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const item = (o: ScopeOption) => (
    <button
      type="button"
      key={o.value}
      aria-current={o.value === value || undefined}
      className="org-option w-full text-left"
      onClick={() => {
        if (lookup && /^(user|team):/.test(o.value) && found.data?.includes(o)) {
          cache.setQueryData(directory(o.value.slice(5), true).queryKey, [o]);
        }
        change(o.value);
        setOpen(false);
        setQuery("");
      }}
    >
      <Check size={14} aria-hidden className={o.value === value ? "" : "invisible"} />
      <span>{o.label}</span>
      <small>{o.caption}</small>
    </button>
  );
  return (
    <Popover
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        if (!v) setQuery("");
      }}
    >
      <PopoverTrigger className="org-picker" aria-label={label + ": " + labelText}>
        {selection}
        <ChevronsUpDown size={14} className="ml-auto" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 gap-1 p-1.5">
        <div className="relative">
          <Search
            size={14}
            aria-hidden
            className="absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            autoFocus
            aria-label={searchLabel}
            placeholder={searchLabel}
            maxLength={128}
            className="h-8 pl-8"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="org-options">
          {filtered.filter((o) => o.value === "all").map(item)}
          {(["Agents", "Teams", "Users"] as const).map((group) => {
            const rows = filtered.filter((o) => o.value.startsWith(group.slice(0, -1).toLowerCase() + ":"));
            return (
              rows.length > 0 && (
                <section className="org-option-group" aria-label={group} key={group}>
                  <h3>{group}</h3>
                  {rows.slice(0, SHOWN).map(item)}
                  {rows.length > SHOWN && (
                    <p className="px-2 py-1 text-xs text-muted-foreground">
                      {lookup ? "Search to see more." : (rows.length - SHOWN).toLocaleString() + " more. Search to narrow the list."}
                    </p>
                  )}
                </section>
              )
            );
          })}
          {searching && <p role="status" className="px-2 py-1 text-xs text-muted-foreground">Loading users and teams…</p>}
          {lookupError && <p role="alert" className="px-2 py-1 text-sm">Could not load users and teams. <button type="button" className="underline" onClick={() => void found.refetch()}>Retry</button></p>}
          {!searching && !lookupError && !filtered.length && (
            <p className="p-2 text-sm text-muted-foreground">{empty}</p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
