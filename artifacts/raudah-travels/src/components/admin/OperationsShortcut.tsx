import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import type { LucideIcon } from "lucide-react";

type Queue = {
  path: string;
  description: string;
  read: (payload: Record<string, unknown>) => unknown;
};

const queues: Record<string, Queue> = {
  "/admin/payments": {
    path: "/api/payments/stats", description: "pending payments", read: data => data.pendingCount,
  },
  "/admin/visa-management": {
    path: "/api/admin/visa-stats", description: "pending visas", read: data => data.pending,
  },
  "/admin/ai-registrations": {
    path: "/api/admin/ai-registrations/stats", description: "conversations needing help",
    read: data => (data.conversations as { needsAssistance?: unknown } | undefined)?.needsAssistance,
  },
  "/admin/support": {
    // The tickets endpoint returns the matching total independently of page size.
    path: "/api/support/tickets?status=open&limit=0", description: "open tickets", read: data => data.total,
  },
};

const desktop = "(min-width: 64rem)";
function subscribe(notify: () => void) {
  const media = window.matchMedia(desktop);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}

export function OperationsShortcut({ href, label, icon: Icon, accountId, canCount }: {
  href: string; label: string; icon: LucideIcon; accountId: string; canCount: boolean;
}) {
  const visible = useSyncExternalStore(subscribe, () => window.matchMedia(desktop).matches, () => false);
  const queue = queues[href];
  const query = useQuery({
    queryKey: ["operations-count", accountId, href],
    enabled: canCount && visible && !!accountId && !!queue,
    queryFn: async ({ signal }) => {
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
    refetchInterval: canCount && visible ? 60000 : false,
    gcTime: 0,
  });
  const count = canCount && query.isSuccess ? query.data : undefined;
  const title = count === undefined ? label : `${label} · ${count} ${queue.description}`;
  return (
    <Link href={href === "/admin/ai-registrations" ? href + "?tab=conversations" : href}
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
