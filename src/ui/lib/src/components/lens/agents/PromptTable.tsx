import type { ReactNode } from "react";

export const promptCell = "px-3 py-2.5 align-middle";
export const promptRow = "border-t border-border";

export function PromptTable({ columns, children, className = "" }: {
  columns: readonly ReactNode[];
  children: ReactNode;
  className?: string;
}) {
  return <div className="overflow-x-auto rounded-md border border-border">
    <table className={`w-full text-left text-sm ${className}`}>
      <thead className="bg-muted/50 text-xs text-muted-foreground"><tr>
        {columns.map((column, index) => <th key={index} scope="col" className={`${promptCell} whitespace-nowrap font-medium`}>{column}</th>)}
      </tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>;
}
