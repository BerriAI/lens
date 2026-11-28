"use client";

import { Menu } from "@base-ui/react/menu";
import type { Table } from "@tanstack/react-table";
import { Check, ChevronDown, ChevronUp, Columns3 } from "lucide-react";

import { Button } from "../../ui/button";
import { cn } from "../../../lib/cva.config";

interface DataTableViewOptionsProps<TData> {
  table: Table<TData>;
  label?: string;
  iconOnly?: boolean;
  reorderable?: boolean;
  className?: string;
}

const MOVE_BUTTON =
  "flex size-6 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-30";

/** Swaps a column with its hideable neighbour, so pinned columns such as the row opener keep their place. */
export function movedColumnOrder(order: readonly string[], movable: readonly string[], id: string, step: -1 | 1) {
  const neighbour = movable[movable.indexOf(id) + step];
  if (!movable.includes(id) || neighbour === undefined) return [...order];
  return order.map((column) => (column === id ? neighbour : column === neighbour ? id : column));
}

export function DataTableViewOptions<TData>({
  table,
  label = "View",
  iconOnly = false,
  reorderable = false,
  className,
}: DataTableViewOptionsProps<TData>) {
  const columns = table.getAllLeafColumns();
  const hideableColumns = columns.filter((column) => column.getCanHide());
  const move = (id: string, step: -1 | 1) =>
    table.setColumnOrder(
      movedColumnOrder(
        columns.map((column) => column.id),
        hideableColumns.map((column) => column.id),
        id,
        step,
      ),
    );

  if (hideableColumns.length === 0) {
    return null;
  }

  return (
    <Menu.Root>
      <Menu.Trigger
        render={
          iconOnly ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={label}
              title={label}
              className={cn(
                "text-muted-foreground/60 hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground",
                className,
              )}
              data-testid="view-options-trigger"
            >
              <Columns3 />
            </Button>
          ) : (
            <Button variant="outline" size="sm" className={className} data-testid="view-options-trigger">
              <Columns3 />
              {label}
            </Button>
          )
        }
      />
      <Menu.Portal>
        <Menu.Positioner side="bottom" align="end" sideOffset={4} className="isolate z-popup">
          <Menu.Popup className="min-w-[12rem] rounded-md bg-popover p-1 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-hidden">
            {hideableColumns.map((column, index) => {
              const title =
                column.columnDef.meta?.title ??
                (typeof column.columnDef.header === "string" ? column.columnDef.header : column.id);
              return (
                <div key={column.id} className="flex items-center">
                  <Menu.CheckboxItem
                    checked={column.getIsVisible()}
                    onCheckedChange={(checked) => column.toggleVisibility(checked)}
                    closeOnClick={false}
                    data-testid={`view-option-${column.id}`}
                    className="relative flex min-w-0 flex-1 cursor-default items-center gap-2 rounded-sm py-1.5 pr-2 pl-7 capitalize outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground"
                  >
                    <Menu.CheckboxItemIndicator className="absolute left-2 flex size-4 items-center justify-center">
                      <Check className="size-3.5" />
                    </Menu.CheckboxItemIndicator>
                    {title}
                  </Menu.CheckboxItem>
                  {reorderable && (
                    <>
                      <button
                        type="button"
                        aria-label={`Move ${title} up`}
                        disabled={index === 0}
                        onClick={() => move(column.id, -1)}
                        className={MOVE_BUTTON}
                      >
                        <ChevronUp className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Move ${title} down`}
                        disabled={index === hideableColumns.length - 1}
                        onClick={() => move(column.id, 1)}
                        className={MOVE_BUTTON}
                      >
                        <ChevronDown className="size-3.5" />
                      </button>
                    </>
                  )}
                </div>
              );
            })}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
