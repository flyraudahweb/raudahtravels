import { useSyncExternalStore } from "react";
import { useQueries } from "@tanstack/react-query";
import { Link } from "wouter";
import { RefreshCw, type LucideIcon } from "lucide-react";

type Queue = {
  label: string;
  destination?: string;
  path: string;
  description: string;
  read: (payload: Record<string, unknown>) => unknown;
};

const queues: Record<string, Queue> = {
  "/admin/payments": {
    label: "Pending payments", destination: "/admin/payments?status=pending",
    path: "/api/payments/stats", description: "pending payments", read: data => data.pendingCount,
  },
  "/admin/visa-management": {
    label: "Pending visas",
    path: "/api/admin/visa-stats", description: "pending visas", read: data => data.pending,
  },
  "/admin/ai-registrations": {
    label: "Chats needing help", destination: "/admin/ai-registrations?tab=conversations&filter=needs_assistance",
    path: "/api/admin/ai-registrations/stats", description: "conversations needing help",
    read: data => (data.conversations as { needsAssistance?: unknown } | undefined)?.needsAssistance,
  },
  "/admin/support": {
    // The tickets endpoint returns the matching total independently of page size.
    label: "Open tickets",
    path: "/api/support/tickets?status=open&limit=0", description: "open tickets", read: data => data.total,
  },
};

const desktop = "(min-width: 64rem)";
function subscribe(notify: () => void) {
  const media = window.matchMedia(desktop);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}

type Shortcut = { href: string; label: string; icon: LucideIcon };

// One observer per authorized queue drives both the toolbar and Overview.
// The destination page owns its own queries while the operator works there.
export function useOperationsQueues(items: Shortcut[], currentPage: string, accountId: string, fullSupport: boolean) {
  const desktopVisible = useSyncExternalStore(subscribe, () => window.matchMedia(desktop).matches, () => false);
  const visible = currentPage === "/admin" || desktopVisible;
  const shortcuts = visible && accountId && items.some(item => item.href === currentPage)
    ? items.filter(item => item.href !== currentPage && queues[item.href])
    : [];
  const results = useQueries({
    queries: shortcuts.map(({ href }) => ({
      queryKey: ["operations-count", accountId, href],
      enabled: href !== "/admin/support" || fullSupport,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const queue = queues[href];
        const response = await fetch(queue.path, { credentials: "include", cache: "no-store", signal });
        if (!response.ok) throw new Error("Queue unavailable");
        const count = queue.read(await response.json());
        if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
          throw new Error("Missing queue count");
        }
        return count;
      },
      retry: false,
      staleTime: 15000,
      refetchInterval: 60000,
      refetchOnWindowFocus: true,
      gcTime: 0,
    })),
  });
  return shortcuts.map((item, index) => {
    const queue = queues[item.href];
    const query = results[index];
    // Specialty access permits navigation, but the API would count personal tickets.
    const canCount = item.href !== "/admin/support" || fullSupport;
    return {
      ...item, queue, canCount, destination: queue.destination ?? item.href,
      count: canCount && query.isSuccess ? query.data : undefined,
      failed: canCount && query.isError,
      refreshing: query.isFetching,
      retry: query.refetch,
    };
  });
}

export type OperationsQueues = ReturnType<typeof useOperationsQueues>;

export function OperationsShortcut({ item }: { item: OperationsQueues[number] }) {
  const { label, icon: Icon, destination, count, queue } = item;
  const title = count === undefined ? label : `${label} · ${count} ${queue.description}`;
  return (
    <Link href={destination}
      title={title} aria-label={title}
      className="relative hidden size-11 shrink-0 items-center justify-center rounded-xl bg-[#F4F5FF] hover:bg-[#E8EBFF] focus-visible:ring-2 focus-visible:ring-indigo-600 lg:flex">
      <Icon size={19} aria-hidden />
      {count !== undefined && count > 0 && (
        <span aria-hidden className="absolute -right-1 -top-1 min-w-5 rounded-full border-2 border-white bg-[#C42D00] px-1 text-center text-[10px] font-black leading-4 tabular-nums text-white">
          {count > 99 ? "99+" : count}
        </span>
      )}
    </Link>
  );
}

export function OverviewNotifications({ items }: { items: OperationsQueues }) {
  if (!items.length) return null;
  const needsReview = items.some(item => (item.count ?? 0) > 0);
  const failures = items.filter(item => item.failed);
  return (
    <section aria-labelledby="admin-review" className="rounded-2xl border border-[#DCE3F0] bg-white p-3 sm:p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 id="admin-review" className="text-sm font-black text-[#1C1F66]">
          {needsReview ? "Needs action now" : "Work queues"}
        </h2>
        {failures.length > 0 && (
          <button type="button" disabled={failures.some(item => item.refreshing)}
            className="flex min-h-11 items-center gap-1.5 rounded-xl px-2 text-xs font-bold text-[#2D3199] hover:bg-[#EEF0FF]"
            onClick={() => failures.forEach(item => void item.retry())}>
            <RefreshCw size={14} aria-hidden /> Retry counts
          </button>
        )}
      </div>
      <div className="grid gap-2 min-[360px]:grid-cols-2 xl:grid-cols-4">
        {items.map(({ href, icon: Icon, label, queue, destination, count, failed, canCount }) => {
          const active = (count ?? 0) > 0;
          return (
            <Link key={href} href={destination}
              className="flex min-h-14 min-w-0 items-center gap-1.5 rounded-xl border border-[#E4E8F7] bg-[#F7F8FF] px-2 py-2 text-[#1C1F66] hover:border-[#2D3199] focus-visible:ring-2 focus-visible:ring-indigo-600 sm:gap-2 sm:px-3">
              <Icon size={17} aria-hidden className="shrink-0 text-[#2D3199]" />
              <span className="min-w-0 flex-1 text-xs font-bold sm:text-sm [overflow-wrap:anywhere]">
                {canCount ? queue.label : label}
                {failed && <span className="block text-xs text-[#932D08]">Unavailable</span>}
              </span>
              {canCount && !failed && <span className={`max-w-[46%] rounded-lg px-1.5 py-1 text-xs font-black tabular-nums [overflow-wrap:anywhere] sm:px-2 ${active ? "bg-[#FFE4D2] text-[#932D08]" : "bg-[#E7EBFF]"}`}>
                {count ?? "…"}
              </span>}
            </Link>
          );
        })}
      </div>
    </section>
  );
}
