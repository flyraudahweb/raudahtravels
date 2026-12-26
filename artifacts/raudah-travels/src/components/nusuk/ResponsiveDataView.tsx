import type { ReactNode } from "react";

export function ResponsiveDataView({ filters, table, cards }: {
  filters?: ReactNode;
  table: ReactNode;
  cards: ReactNode;
}) {
  return <div className="min-w-0">
    {filters && <div className="mb-4 flex snap-x gap-2 overflow-x-auto p-1 *:min-h-11 *:shrink-0 *:snap-start print:hidden">{filters}</div>}
    <div className="hidden overflow-x-auto md:block print:block print:overflow-visible">{table}</div>
    <div className="grid gap-3 md:hidden print:hidden">{cards}</div>
  </div>;
}
