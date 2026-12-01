"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Textarea } from "../../ui/textarea";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "../../ui/sheet";
import { useProfilesApi } from "../data/LensServices";
import { taxonomyKey } from "./CategoryLifecycle";
import type { TaskDefinition, Taxonomy } from "./schemas";

function Editor({ agent, active, canWrite, onSaved }: { agent: string; active: Taxonomy; canWrite: boolean; onSaved: () => void }) {
  const api = useProfilesApi();
  const client = useQueryClient();
  const [revision] = useState(active.revision);
  const [tasks, setTasks] = useState(active.tasks);
  const [merge, setMerge] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: () => api.categories({ agent, revision, tasks }),
    onSuccess: async (view) => {
      client.setQueryData(taxonomyKey(api.scope, agent), view);
      await client.invalidateQueries({
        predicate: ({ queryKey }) => String(queryKey[1]).startsWith("profile"),
      });
      onSaved();
    },
  });
  const update = (index: number, patch: Partial<TaskDefinition>) =>
    setTasks(tasks.map((task, i) => (i === index ? { ...task, ...patch } : task)));
  const valid =
    tasks.every(
      (task) =>
        task.name.trim() && [task.description, task.inclusion_criteria, task.exclusion_criteria].every((text) => text.length <= 600),
    ) && new Set(tasks.map((task) => task.name.trim().toLowerCase())).size === tasks.length;
  return (
    <form
      className="flex flex-col gap-4 p-4"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <p className="text-sm text-muted-foreground">
        Save to apply changes to existing and future runs. Renaming preserves assignments. Removing a category sends its runs through
        classification again.
      </p>
      {tasks.map((task, index) => (
        <fieldset key={task.task_id || `new-${index}`} disabled={!canWrite || save.isPending} className="flex flex-col gap-2 border-b pb-4">
          <legend className="sr-only">Category {index + 1}</legend>
          <label className="flex flex-col gap-1 text-xs">
            Name
            <Input value={task.name} maxLength={80} required onChange={(event) => update(index, { name: event.target.value })} />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            Description
            <Textarea value={task.description} maxLength={600} onChange={(event) => update(index, { description: event.target.value })} />
          </label>
          <details className="flex flex-col gap-2 text-xs">
            <summary className="cursor-pointer">Matching rules</summary>
            <label className="mt-2 flex flex-col gap-1">
              Include when
              <Textarea
                value={task.inclusion_criteria}
                maxLength={600}
                onChange={(event) => update(index, { inclusion_criteria: event.target.value })}
              />
            </label>
            <label className="mt-2 flex flex-col gap-1">
              Exclude when
              <Textarea
                value={task.exclusion_criteria}
                maxLength={600}
                onChange={(event) => update(index, { exclusion_criteria: event.target.value })}
              />
            </label>
          </details>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                setTasks(tasks.filter((_, i) => i !== index));
                setMerge({});
              }}
            >
              Remove
            </Button>
            {tasks.length > 1 && (
              <>
                <select
                  aria-label={`Merge ${task.name || `category ${index + 1}`} into`}
                  className="max-w-48 rounded-md border bg-background p-1 text-xs"
                  value={merge[String(index)] ?? ""}
                  onChange={(event) => setMerge({ ...merge, [String(index)]: event.target.value })}
                >
                  <option value="">Merge into…</option>
                  {tasks.map(
                    (other, i) =>
                      i !== index && (
                        <option key={i} value={String(i)}>
                          {other.name || `Category ${i + 1}`}
                        </option>
                      ),
                  )}
                </select>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!merge[String(index)]}
                  onClick={() => {
                    const target = Number(merge[String(index)]);
                    setTasks(
                      tasks
                        .map((other, i) =>
                          i === target
                            ? {
                                ...other,
                                description: [other.description, task.description].filter(Boolean).join(" "),
                                inclusion_criteria: [other.inclusion_criteria, task.inclusion_criteria].filter(Boolean).join(" OR "),
                                exclusion_criteria: [other.exclusion_criteria, task.exclusion_criteria].filter(Boolean).join("; "),
                                required_capabilities: [...new Set([...other.required_capabilities, ...task.required_capabilities])],
                                example_trace_ids: [...new Set([...other.example_trace_ids, ...task.example_trace_ids])],
                              }
                            : other,
                        )
                        .filter((_, i) => i !== index),
                    );
                    setMerge({});
                  }}
                >
                  Merge
                </Button>
              </>
            )}
          </div>
        </fieldset>
      ))}
      {!tasks.length && (
        <p role="status" className="text-sm">
          With no categories, runs appear under Other. Removed categories will not be recreated automatically.
        </p>
      )}
      {save.error && (
        <p role="alert" className="text-sm text-destructive">
          {save.error.message} Your edits are kept. Close and reopen to load newer categories if another administrator changed them.
        </p>
      )}
      {!valid && (
        <p role="alert" className="text-xs text-destructive">
          Give every category a unique name and keep descriptions and matching rules within 600 characters.
        </p>
      )}
      <div className="sticky bottom-0 flex gap-2 bg-background py-3">
        <Button type="submit" disabled={!canWrite || save.isPending || !valid}>
          {save.isPending ? "Saving…" : "Save categories"}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={!canWrite || save.isPending || tasks.length >= 254}
          onClick={() =>
            setTasks([
              ...tasks,
              {
                task_id: "",
                name: "",
                description: "",
                inclusion_criteria: "",
                exclusion_criteria: "",
                required_capabilities: [],
                example_trace_ids: [],
              },
            ])
          }
        >
          Add category
        </Button>
      </div>
    </form>
  );
}

export function CategoryEditor({
  agent,
  active,
  canWrite,
  open,
  onOpenChange,
}: {
  agent: string;
  active: Taxonomy;
  canWrite: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="overflow-y-auto sm:max-w-xl">
        <SheetHeader>
          <SheetTitle>Edit categories</SheetTitle>
          <SheetDescription>Define the work {agent} handles</SheetDescription>
        </SheetHeader>
        {open && <Editor key={agent} agent={agent} active={active} canWrite={canWrite} onSaved={() => onOpenChange(false)} />}
      </SheetContent>
    </Sheet>
  );
}
