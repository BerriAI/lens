import type { ReactNode } from "react";

export const promptCell = "px-3 py-2 align-middle";
export const promptRow = "border-t border-border";
export const promptBadge = "inline-flex rounded-full border bg-muted/50 px-2 py-0.5 text-xs text-muted-foreground";

export function promptAuthor(author: string) {
  return author === "default_user_id" ? "Admin" : author;
}

export function PromptTable({ columns, children, className = "", inset = true }: {
  columns: readonly ReactNode[];
  children: ReactNode;
  className?: string;
  inset?: boolean;
}) {
  return <div className={`overflow-x-auto ${inset ? "rounded-md border border-border" : ""}`}>
    <table className={`w-full text-left text-sm ${className}`}>
      <thead className="bg-muted/50 text-xs text-muted-foreground"><tr>
        {columns.map((column, index) => <th key={index} scope="col" className={`${promptCell} whitespace-nowrap font-medium`}>{column}</th>)}
      </tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>;
}
