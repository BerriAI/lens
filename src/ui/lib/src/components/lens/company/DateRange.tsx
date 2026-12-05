"use client";
import { useState } from "react";
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "../../ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "../../ui/popover";

export const dayMs = 86_400_000;
export const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export interface Period {
  start: string;
  end: string;
}
const dates = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const monthLabel = new Intl.DateTimeFormat(undefined, {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
const validDay = (day: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) && isoDay(Date.parse(day)) === day;
export const validPeriod = (p: Period, today: string) =>
  validDay(p.start) && validDay(p.end) && p.start >= "1970-01-01" && p.start <= p.end && p.end <= today;
export const trailingDays = (days: number, today: string): Period => ({
  start: isoDay(Date.parse(today) - (days - 1) * dayMs),
  end: today,
});
export function DateRange({
  period,
  today,
  apply,
}: {
  period: Period;
  today: string;
  apply: (next: Period) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={
          "Usage date range, " + dates.formatRange(Date.parse(period.start), Date.parse(period.end))
        }
        className="inline-flex h-8 shrink-0 items-center whitespace-nowrap gap-2 rounded-md border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-muted"
      >
        <CalendarDays className="size-3.5" />
        {dates.formatRange(Date.parse(period.start), Date.parse(period.end))}
        <ChevronDown className="size-3" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 max-w-[calc(100vw-1rem)] gap-3">
        {open && (
          <Calendar
            initial={period}
            today={today}
            apply={(p) => {
              apply(p);
              setOpen(false);
            }}
          />
        )}
      </PopoverContent>
    </Popover>
  );
}
function Calendar({ initial, today, apply }: { initial: Period; today: string; apply: (p: Period) => void }) {
  const [draft, setDraft] = useState(initial);
  const [month, setMonth] = useState(initial.end.slice(0, 7) + "-01");
  const [pickingEnd, setPickingEnd] = useState(false);
  const first = new Date(month);
  const shift = (n: number) => isoDay(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + n, 1));
  const choose = (day: string) => {
    if (!pickingEnd) {
      setDraft({ start: day, end: day });
      setPickingEnd(true);
    } else {
      setDraft(day < draft.start ? { start: day, end: draft.start } : { start: draft.start, end: day });
      setPickingEnd(false);
    }
  };
  const days = Math.round((Date.parse(shift(1)) - first.getTime()) / dayMs);
  return (
    <>
      <div className="flex items-center justify-between">
        <PopoverTitle>Date range</PopoverTitle>
        <span className="text-xs text-muted-foreground">UTC</span>
      </div>
      <div className="grid grid-cols-2 gap-2">
        {(["start", "end"] as const).map((key) => (
          <label key={key} className="space-y-1 text-xs text-muted-foreground">
            {key === "start" ? "Start date" : "End date"}
            <input
              type="date"
              value={draft[key]}
              min="1970-01-01"
              max={today}
              className="h-8 w-full min-w-0 rounded-md border bg-background px-1.5 text-foreground"
              onChange={(e) => {
                const value = e.target.value;
                setDraft({ ...draft, [key]: value });
                if (validDay(value)) setMonth(value.slice(0, 7) + "-01");
                setPickingEnd(false);
              }}
            />
          </label>
        ))}
      </div>
      <div className="flex items-center justify-between">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Previous month"
          disabled={month <= "1970-01-01"}
          onClick={() => setMonth(shift(-1))}
        >
          <ChevronLeft />
        </Button>
        <span aria-live="polite" className="text-sm font-medium">
          {monthLabel.format(first)}
        </span>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Next month"
          disabled={shift(1) > today}
          onClick={() => setMonth(shift(1))}
        >
          <ChevronRight />
        </Button>
      </div>
      <div className="grid grid-cols-7 gap-y-1 text-center">
        {["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((d) => (
          <span key={d} className="pb-1 text-xs text-muted-foreground">
            {d}
          </span>
        ))}
        {Array.from({ length: first.getUTCDay() }, (_, i) => (
          <span key={"pad" + i} />
        ))}
        {Array.from({ length: days }, (_, i) => {
          const d = isoDay(first.getTime() + i * dayMs),
            edge = d === draft.start || d === draft.end,
            inside = d >= draft.start && d <= draft.end;
          return (
            <button
              type="button"
              key={d}
              aria-label={dates.format(Date.parse(d))}
              aria-pressed={inside}
              disabled={d > today}
              onClick={() => choose(d)}
              className={
                "h-8 rounded-sm text-sm tabular-nums disabled:opacity-25 " +
                (edge ? "bg-primary text-primary-foreground" : inside ? "bg-muted" : "hover:bg-muted")
              }
            >
              {i + 1}
            </button>
          );
        })}
      </div>
      <div className="flex items-center justify-between gap-2 border-t pt-3">
        <div className="flex gap-2">
          {[7, 30].map((n) => (
            <button
              key={n}
              className="text-xs text-muted-foreground hover:text-foreground"
              onClick={() => apply(trailingDays(n, today))}
            >
              Last {n} days
            </button>
          ))}
        </div>
        <Button size="sm" disabled={!validPeriod(draft, today)} onClick={() => apply(draft)}>
          Apply
        </Button>
      </div>
    </>
  );
}
