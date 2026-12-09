"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, FileCode2, ListFilter, Search } from "lucide-react";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { ConfigWorkbench } from "./ConfigWorkbench";
import { controlClass, labelClass, selectClass } from "./AgentConfigFields";
import { agentConfigLabel, type PromptSummary } from "./agentConfig";
import { agentConfigApi, listPrompts } from "./agentConfigApi";
import type { AgentSummary } from "./agentRollup";
import { PromptModel } from "./PromptModel";
import { PromptCard } from "./PromptCard";
import { PromptTable, promptAuthor, promptBadge, promptCell, promptRow } from "./PromptTable";

type Selection = { name: string; agent?: string; team?: string };
const columns = [
  ["name", "Prompt"], ["agent", "Linked agent"], ["production", "Production"],
  ["model", "Model"], ["updated_at", "Updated"], ["author", "Author"],
] as const;
type SortKey = (typeof columns)[number][0];

export function PromptManagement({ accessToken, readOnly, agents, agent, demo }: {
  accessToken: string;
  readOnly: boolean;
  agents: readonly AgentSummary[];
  agent?: string;
  demo?: boolean;
}) {
  const [selection, select] = useState<Selection>();
  const [creating, create] = useState(false);
  const [name, setName] = useState("");
  const [link, setLink] = useState(agent ?? "");
  const [team, setTeam] = useState<string>();
  const [search, setSearch] = useState("");
  const [linkFilter, setLinkFilter] = useState("all");
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: "updated_at", descending: true });
  const prompts = useQuery({ queryKey: ["prompt-registry", accessToken, agent], queryFn: () => listPrompts(accessToken, agent), enabled: !demo });
  const catalog = useQuery({ queryKey: ["agent-config-models", accessToken], queryFn: agentConfigApi(undefined, undefined, accessToken).models, enabled: !demo });
  const teams = useQuery({
    queryKey: ["agent-config-teams", link, accessToken],
    queryFn: agentConfigApi(link || undefined, undefined, accessToken).teams,
    enabled: creating,
  });
  const choices = teams.data ?? [];
  const effectiveTeam = team ?? choices[0];
  const title = agent ? `${agentConfigLabel} for ${agent}` : agentConfigLabel;
  const rows = prompts.data ?? [];
  const term = search.trim().toLowerCase();
  const sorted = rows.filter((row) =>
    (linkFilter === "all" || (linkFilter === "linked" ? !!row.agent : !row.agent)) &&
    [row.name, row.agent, row.team, row.model, promptAuthor(row.author)].some((value) => value?.toLowerCase().includes(term)),
  ).sort((a: PromptSummary, b: PromptSummary) => {
    const value = (row: PromptSummary) => sort.key === "author" ? promptAuthor(row.author) : row[sort.key];
    const left = value(a);
    const right = value(b);
    const order = typeof left === "number" && typeof right === "number" ? left - right : String(left ?? "").localeCompare(String(right ?? ""));
    return sort.descending ? -order : order;
  });

  return <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto" aria-label={title}>
    {selection ? <ConfigWorkbench {...selection} accessToken={accessToken} readOnly={readOnly} onBack={() => { select(undefined); void prompts.refetch(); }} /> : <div className="lens-page-body grid w-full content-start gap-3">
      {creating && <form className="lens-panel flex flex-wrap items-end gap-3 p-4" onSubmit={(event) => {
        event.preventDefault();
        if (!name.trim() || teams.isPending || teams.isError) return;
        select({ name: name.trim(), agent: link || undefined, team: effectiveTeam });
        create(false);
        setName("");
      }}>
        <label className={`${labelClass} flex-1`}>Prompt name<Input className={controlClass} value={name} onChange={(event) => setName(event.target.value)} maxLength={256} required /></label>
        <label className={labelClass}>Linked agent (optional)
          <select className={selectClass} value={link} onChange={(event) => { setLink(event.target.value); setTeam(undefined); }} disabled={!!agent}>
            <option value="">None</option>
            {Array.from(new Set([...(agent ? [agent] : []), ...agents.map(({ name }) => name)])).map((name) => <option key={name}>{name}</option>)}
          </select>
        </label>
        {choices.length > 1 && <label className={labelClass}>Team
          <select className={selectClass} value={effectiveTeam} onChange={(event) => setTeam(event.target.value)}>
            {choices.map((choice) => <option key={choice} value={choice}>{choice || "No team"}</option>)}
          </select>
        </label>}
        {choices.length === 1 && <span className="text-xs text-muted-foreground">Team: {effectiveTeam || "No team"}</span>}
        <Button type="submit" size="sm" disabled={teams.isPending || teams.isError}>Open editor</Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => create(false)}>Cancel</Button>
        {teams.error && <p role="alert" className="basis-full text-sm text-destructive">{teams.error.message}</p>}
      </form>}
      {!demo && prompts.isPending && <p role="status" className="text-sm text-muted-foreground">Loading prompts…</p>}
      {prompts.error && <p role="alert" className="text-sm text-destructive">{prompts.error.message}</p>}
      <PromptCard icon={FileCode2} title={agent ? title : "Prompts"} actions={<div className="flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground" />
          <Input aria-label="Search prompts" placeholder="Search prompts" className={`w-44 pl-8 ${controlClass}`} value={search} onChange={(event) => setSearch(event.target.value)} />
        </div>
        <div className="flex items-center gap-1.5">
          <ListFilter aria-hidden className="size-4 text-muted-foreground" />
          <select className={selectClass} aria-label="Filter by agent link" value={linkFilter} onChange={(event) => setLinkFilter(event.target.value)}>
            <option value="all">All prompts</option><option value="linked">Linked</option><option value="standalone">Standalone</option>
          </select>
        </div>
        {!creating && !readOnly && rows.length > 0 && <Button size="sm" onClick={() => create(true)}>New prompt</Button>}
      </div>}>
      {rows.length > 0 ? <PromptTable inset={false} columns={columns.map(([key, label]) => (
        <button type="button" className="inline-flex items-center gap-1.5 hover:text-foreground" aria-label={sort.key === key ? `Sort by ${label}, currently ${sort.descending ? "descending" : "ascending"}` : `Sort by ${label}`} onClick={() => setSort({ key, descending: sort.key === key && !sort.descending })}>
          {label}{sort.key === key && (sort.descending ? <ArrowDown aria-hidden className="size-3" /> : <ArrowUp aria-hidden className="size-3" />)}
        </button>
      ))}>
        {sorted.map((prompt) => <tr key={JSON.stringify([prompt.team, prompt.name])} className={`${promptRow} hover:bg-muted/30`}>
          <th scope="row" className={`${promptCell} sticky left-0 bg-card font-medium`}>
            <Button variant="link" size="sm" className="h-auto p-0 text-left text-foreground" onClick={() => select({ ...prompt, agent: prompt.agent ?? undefined })}>{prompt.name}</Button>
            {prompt.team && <span className="block text-xs font-normal text-muted-foreground">{prompt.team}</span>}
          </th>
          <td className={`${promptCell} text-muted-foreground`}>{prompt.agent ?? "None"}</td>
          <td className={`${promptCell} tabular-nums`}>{prompt.production ? <span className={promptBadge}>v{prompt.production}</span> : <span className="text-muted-foreground">Unpublished</span>}</td>
          <td className={promptCell}><PromptModel model={prompt.model} provider={catalog.data?.find(({ model_group }) => model_group === prompt.model)?.providers?.[0]} /></td>
          <td className={`${promptCell} whitespace-nowrap text-xs text-muted-foreground`}><time dateTime={prompt.updated_at}>{new Date(prompt.updated_at).toLocaleString()}</time></td>
          <td className={`${promptCell} text-xs text-muted-foreground`}>{promptAuthor(prompt.author)}</td>
        </tr>)}
        {sorted.length === 0 && <tr className={promptRow}><td colSpan={columns.length} className="p-6 text-center text-muted-foreground">No prompts match your search or filter.</td></tr>}
      </PromptTable> : (demo || prompts.isSuccess) && !creating && <div className="grid justify-items-center gap-3 p-10 text-center">
        <span className="rounded-md border bg-muted/50 p-2.5"><FileCode2 aria-hidden className="size-5 text-muted-foreground" /></span>
        <div><h3 className="font-semibold">No prompts yet</h3>
          <p className="mt-1 max-w-sm text-sm text-muted-foreground">{agent ? "Create a prompt linked to this agent, or open Prompt Management to see all prompts." : "Create your first prompt from scratch. You can link an agent or import from a trace if you have one."}</p></div>
        {!readOnly && <Button size="sm" onClick={() => create(true)}>New prompt</Button>}
      </div>}
      </PromptCard>
    </div>}
  </section>;
}
