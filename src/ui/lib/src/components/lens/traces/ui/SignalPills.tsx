import { MapPin } from "lucide-react";

import { cn } from "../../../../lib/cva.config";
import { answerLabel } from "../../model/signals";
import type { SignalConfig } from "../../model/types";

import type { SignalAnswerView, SignalFlag } from "../types";

const percent = (score: number): string => `${Math.round(score * 100)}%`;

export const signalSummary = (flags: readonly SignalFlag[]): string =>
  flags
    .map((flag) =>
      flag.answer ? `${flag.name}: ${answerLabel(flag.answer)}` : `${flag.name} (${percent(flag.score)})`,
    )
    .join(", ");

function SignalPill({
  name,
  detail,
  score,
  flagged,
  onSelect,
  hasEvidence = false,
}: {
  name: string;
  detail?: string;
  score?: number;
  flagged: boolean;
  onSelect?: () => void;
  hasEvidence?: boolean;
}) {
  const content = (
    <>
      {hasEvidence && onSelect ? (
        <MapPin aria-hidden="true" className="size-3 shrink-0" />
      ) : flagged && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-destructive" />}
      <span className="truncate">{detail ? `${name}: ${detail}` : name}</span>
      {score !== undefined && <span className="shrink-0 font-normal tabular-nums opacity-80">{percent(score)}</span>}
    </>
  );
  const className = cn(
    "inline-flex max-w-full min-w-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-xs leading-none font-medium",
    flagged ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground",
  );
  if (onSelect)
    return (
      <button
        type="button"
        aria-label={`View ${name} evidence`}
        title={hasEvidence ? "Go to the flagged step" : "View signal details"}
        onClick={(event) => {
          event.stopPropagation();
          onSelect();
        }}
        className={cn(
          className,
          "cursor-pointer hover:bg-destructive/20 focus-visible:outline-2 focus-visible:outline-ring",
        )}
      >
        {content}
      </button>
    );
  return <span className={className}>{content}</span>;
}

export function SignalPills({
  flags,
  answers = [],
  config,
  showScore = false,
  className,
  onSelect,
}: {
  flags: readonly SignalFlag[];
  answers?: readonly SignalAnswerView[];
  config?: SignalConfig;
  showScore?: boolean;
  className?: string;
  onSelect?: (flag: SignalFlag) => void;
}) {
  const label = (id: string, answer: SignalAnswerView["answer"]) =>
    answerLabel(answer, config?.signals?.find((signal) => signal.id === id)?.answer);
  const flagged = flags.map((flag) => {
    const answer = flag.answer ?? answers.find((view) => view.signal_id === flag.signal_id)?.answer;
    return { flag, detail: answer && label(flag.signal_id, answer) };
  });
  const neutral = answers.filter((answer) => !flags.some((flag) => flag.signal_id === answer.signal_id));
  return (
    <span
      role="list"
      aria-label="Signals"
      title={`Signals: ${[
        ...flagged.map(({ flag, detail }) => (detail ? `${flag.name}: ${detail}` : signalSummary([flag]))),
        ...neutral.map(({ signal_id, name, answer }) => `${name}: ${label(signal_id, answer)}`),
      ].join(", ")}`}
      className={cn("inline-flex max-w-full min-w-0 items-center gap-1", className)}
    >
      {flagged.map(({ flag, detail }) => (
        <span role="listitem" key={flag.signal_id} className="min-w-0">
          <SignalPill
            name={flag.name}
            detail={detail}
            flagged
            score={showScore && !detail ? flag.score : undefined}
            hasEvidence={Boolean(flag.evidence)}
            onSelect={onSelect && !detail ? () => onSelect(flag) : undefined}
          />
        </span>
      ))}
      {neutral.map(({ signal_id, name, answer }) => (
        <span role="listitem" key={signal_id} className="min-w-0">
          <SignalPill name={name} detail={label(signal_id, answer)} flagged={false} />
        </span>
      ))}
    </span>
  );
}
