"use client";
import { useState } from "react";
import { Check, ChevronsUpDown, Search, UserRound, UsersRound } from "lucide-react";
import { Input } from "../../ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";

export interface ScopeOption {
  value: string;
  label: string;
  caption?: string;
}
export function UserPicker({
  options,
  value,
  change,
  fixed = false,
}: {
  options: ScopeOption[];
  value: string;
  change: (value: string) => void;
  fixed?: boolean;
}) {
  const [open, setOpen] = useState(false),
    [query, setQuery] = useState("");
  const current = options.find((o) => o.value === value);
  const Icon = value.startsWith("user:") || fixed ? UserRound : UsersRound;
  const label = (
    <>
      <Icon size={16} aria-hidden />
      <span className="truncate">{current?.label ?? value.replace(/^(team|user):/, "")}</span>
    </>
  );
  if (fixed) return <div className="org-picker">{label}</div>;
  const filtered = options.filter((o) =>
    (o.label + " " + (o.caption ?? "")).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const item = (o: ScopeOption) => (
    <button
      type="button"
      key={o.value}
      aria-current={o.value === value || undefined}
      className="org-option w-full text-left"
      onClick={() => {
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
      <PopoverTrigger className="org-picker" aria-label={"Filter users: " + (current?.label ?? value)}>
        {label}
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
            aria-label="Find a user or team"
            placeholder="Find a user or team"
            className="h-8 pl-8"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="org-options">
          {filtered.filter((o) => o.value === "all").map(item)}
          {(["Teams", "Users"] as const).map((group) => {
            const rows = filtered.filter((o) => o.value.startsWith(group === "Teams" ? "team:" : "user:"));
            return (
              rows.length > 0 && (
                <section className="org-option-group" aria-label={group} key={group}>
                  <h3>{group}</h3>
                  {rows.map(item)}
                </section>
              )
            );
          })}
          {!filtered.length && (
            <p className="p-2 text-sm text-muted-foreground">No matching users or teams.</p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
