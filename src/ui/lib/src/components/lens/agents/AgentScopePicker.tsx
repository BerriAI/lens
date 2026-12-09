"use client";
import { UserPicker } from "../company/UserPicker";
import { ALL_AGENTS } from "../traces/routing";
import { ALL_AGENTS_LABEL } from "./AgentPicker";
import type { LensAgents } from "./AgentScoped";

export function AgentScopePicker({ agents, onSelect }: { agents: LensAgents; onSelect?: (agent: string) => void }) {
  const names = agents.list.agents.map(({ name }) => name);
  return (
    <UserPicker
      agents
      label="Filter agents"
      searchLabel="Find an agent"
      empty="No matching agents."
      value={agents.agent ? "agent:" + agents.agent : "all"}
      options={[
        { value: "all", label: ALL_AGENTS_LABEL, caption: names.length ? names.length + " agents" : undefined },
        ...names.map((name) => ({ value: "agent:" + name, label: name })),
      ]}
      change={(value) => (onSelect ?? agents.select)(value === "all" ? ALL_AGENTS : value.slice(6))}
    />
  );
}
