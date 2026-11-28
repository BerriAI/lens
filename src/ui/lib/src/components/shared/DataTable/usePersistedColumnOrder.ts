import type { ColumnOrderState, OnChangeFn } from "@tanstack/react-table";

import { usePersistedJson } from "./usePersistedJson";

const STORAGE_KEY_PREFIX = "litellm_table_column_order_";

const EMPTY_ORDER: ColumnOrderState = [];

const parseOrder = (stored: unknown): ColumnOrderState =>
  Array.isArray(stored) && stored.every((id) => typeof id === "string") ? stored : EMPTY_ORDER;

export function usePersistedColumnOrder(tableId: string): {
  columnOrder: ColumnOrderState;
  onColumnOrderChange: OnChangeFn<ColumnOrderState>;
} {
  const [columnOrder, onColumnOrderChange] = usePersistedJson(`${STORAGE_KEY_PREFIX}${tableId}`, parseOrder);
  return { columnOrder, onColumnOrderChange };
}
