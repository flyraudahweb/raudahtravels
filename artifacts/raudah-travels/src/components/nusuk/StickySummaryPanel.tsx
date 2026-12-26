import type { ReactNode } from "react";

// Use alongside the form so crossing a breakpoint never remounts its controls.
export function StickySummaryPanel({
  children,
  action,
  total,
  aboveTabs = false,
}: {
  children: ReactNode;
  action: ReactNode;
  total: string;
  aboveTabs?: boolean;
}) {
  const offset = aboveTabs
    ? "bottom-[calc(4rem+var(--raudah-safe-bottom))]"
    : "bottom-0 pb-[calc(1rem+var(--raudah-safe-bottom))]";
  const spacerHeight = aboveTabs
    ? "h-[calc(10rem+var(--raudah-safe-bottom))]"
    : "h-[calc(6rem+var(--raudah-safe-bottom))]";

  return (
    <aside
      aria-label="Booking summary"
      className="min-w-0 self-start tabular-nums lg:sticky lg:top-24"
    >
      <div className="raudah-card p-5">{children}</div>
      <div className={`${spacerHeight} lg:hidden print:hidden`} />
      <div
        className={`fixed inset-x-0 z-40 flex items-center justify-between gap-3 border-t border-[#DCE3F0] bg-white p-4 lg:static lg:mt-3 lg:flex-col lg:items-stretch lg:rounded-2xl lg:border lg:pb-4 print:hidden ${offset}`}
      >
        <strong className="text-[#1C1F66] wrap-anywhere">{total}</strong>
        {action}
      </div>
    </aside>
  );
}
