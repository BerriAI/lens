import {
  BookOpen,
  DraftingCompass,
  FlaskConical,
  GitCompareArrows,
  GitPullRequest,
  Hammer,
  Telescope,
  type LucideIcon,
} from "lucide-react";

import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "../../../ui/popover";
import type { TraceSummary } from "../types";

type Outcome = NonNullable<TraceSummary["outcomes"]>[number];
type TaskType = NonNullable<TraceSummary["task_types"]>[number];

const RELATION_LABELS = {
  created: "Created",
  pushed: "Pushed",
  reviewed: "Reviewed",
  referenced: "Referenced",
} satisfies Record<NonNullable<Outcome["relation"]>, string>;

function MoreCount({ count }: { count: number }) {
  return (
    <span className="rounded bg-muted px-1 text-muted-foreground tabular-nums">
      +{count}
    </span>
  );
}

function OutcomeLink({ outcome }: { outcome: Outcome }) {
  switch (outcome.kind) {
    case "pr":
      return (
        <div className="flex min-w-0 flex-col">
          <a
          href={outcome.url}
          target="_blank"
          rel="noreferrer"
          title={`${outcome.repo} #${outcome.number}${outcome.state ? ` (${outcome.state})` : ""}`}
          onClick={(event) => event.stopPropagation()}
          className="inline-flex items-center gap-1 whitespace-nowrap rounded text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
        >
          <GitPullRequest
            aria-hidden
            className="size-3.5 text-muted-foreground"
          />
          #{outcome.number}
          </a>
          <span className="whitespace-nowrap text-[11px] text-muted-foreground">
            {RELATION_LABELS[outcome.relation ?? "referenced"]}
            {outcome.state === "merged" && (
              <> · <time dateTime={outcome.merged_at} title={outcome.merged_at}>Merged</time></>
            )}
          </span>
        </div>
      );
  }
}

export function OutcomesCell({
  outcomes,
}: {
  outcomes: TraceSummary["outcomes"];
}) {
  const [first, ...rest] = outcomes ?? [];
  if (!first)
    return (
      <span className="text-muted-foreground" aria-label="No outcomes">
        -
      </span>
    );
  return (
    <div className="flex items-center gap-1.5">
      <OutcomeLink outcome={first} />
      {rest.length > 0 && (
        <Popover>
          <PopoverTrigger
            aria-label={`Show ${rest.length} more ${rest.length === 1 ? "outcome" : "outcomes"}`}
            onClick={(event) => event.stopPropagation()}
            className="min-h-6 rounded hover:bg-accent active:bg-border disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-ring"
          >
            <MoreCount count={rest.length} />
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="w-auto max-w-(--available-width) gap-2 p-3 text-xs motion-reduce:animate-none"
          >
            <PopoverTitle>More outcomes</PopoverTitle>
            {rest.map((outcome) => (
              <OutcomeLink key={outcome.url} outcome={outcome} />
            ))}
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}

const TASK_TYPES = {
  implementation: {
    label: "Implementation",
    icon: Hammer,
  },
  documentation: {
    label: "Documentation",
    icon: BookOpen,
  },
  testing: { label: "Testing", icon: FlaskConical },
  code_review: { label: "Code review", icon: GitCompareArrows },
  investigation: { label: "Investigation", icon: Telescope },
  planning: {
    label: "Planning",
    icon: DraftingCompass,
  },
} satisfies Record<TaskType["kind"], { label: string; icon: LucideIcon }>;

function TaskIcon({ task }: { task: TaskType }) {
  const Icon = TASK_TYPES[task.kind].icon;
  return (
    <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
  );
}

const MAX_TASK_ICONS = 3;

export function TaskTypesCell({
  tasks,
}: {
  tasks: TraceSummary["task_types"];
}) {
  if (!tasks?.length)
    return (
      <span className="text-muted-foreground" aria-label="No classified tasks">
        -
      </span>
    );
  const total = tasks.reduce((sum, { count }) => sum + count, 0);
  const [first] = tasks;
  if (tasks.length === 1) {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
        <TaskIcon task={first} />
        {TASK_TYPES[first.kind].label}
      </span>
    );
  }
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        aria-label="Show task type breakdown"
        onClick={(event) => event.stopPropagation()}
        className="-mx-1 inline-flex min-h-6 items-center gap-1.5 rounded px-1 py-1 hover:bg-muted active:bg-border disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-ring"
      >
        {tasks.slice(0, MAX_TASK_ICONS).map((task) => (
          <TaskIcon key={task.kind} task={task} />
        ))}
        {tasks.length > MAX_TASK_ICONS && (
          <MoreCount count={tasks.length - MAX_TASK_ICONS} />
        )}
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-52 max-w-(--available-width) gap-2 p-3 text-xs motion-reduce:animate-none"
      >
        <PopoverTitle>Task types</PopoverTitle>
        <ul className="space-y-2">
          {tasks.map((task) => {
            const label = TASK_TYPES[task.kind].label;
            const percent = Math.round((task.count * 100) / total);
            return (
              <li
                key={task.kind}
                className="grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-1"
              >
                <TaskIcon task={task} />
                <span>{label}</span>
                <span aria-hidden className="font-mono tabular-nums">
                  {percent}%
                </span>
                <div
                  role="meter"
                  aria-label={label}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                  className="col-span-2 col-start-2 h-1 overflow-hidden rounded-full bg-muted"
                >
                  <div
                    className="h-full rounded-full bg-primary"
                    style={{ width: `${percent}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
        <p className="text-muted-foreground">Share of classified tool calls</p>
      </PopoverContent>
    </Popover>
  );
}
