import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, ShieldCheck } from "lucide-react";

interface Item {
  bookingId: string;
  name: string;
  reference: string;
  business: string;
  staff: string;
  packageName: string;
  amount: number;
  snapshot: string;
  approvalId: string | null;
  expiresAt: string | null;
}

const endpoint = "/api/payments/wallet/approvals";
const currency = new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN" });
async function request(path: string, body?: object, signal?: AbortSignal) {
  const response = await fetch(path, {
    cache: "no-store", credentials: "same-origin", signal,
    ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || "Could not check wallet approvals. Refresh and try again.");
  return data;
}

export function useWalletApprovals(owner: boolean) {
  const queryKey = ["wallet-approvals", owner];
  const list = useQuery<Item[]>({
    queryKey, queryFn: async ({ signal }) => {
      const data = await request(endpoint, undefined, signal);
      if (!Array.isArray(data.items)) throw new Error("Could not load approvals.");
      return data.items;
    },
    gcTime: 0, refetchInterval: 30000, refetchOnWindowFocus: true, retry: false,
  });
  return { queryKey, list };
}

export default function WalletApprovals({ owner = false, onPaid, bookingIds }: {
  bookingIds?: string[];
  owner?: boolean;
  onPaid?: (id: string) => void;
}) {
  const client = useQueryClient();
  const [review, setReview] = useState<Item | null>(null);
  const [minutes, setMinutes] = useState(60);
  const [message, setMessage] = useState("");
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(5);
  const busy = useRef(false);
  const { queryKey, list } = useWalletApprovals(owner);
  const action = useMutation({
    mutationFn: async (item: Item) => {
      if (owner) return request(endpoint, item.approvalId
        ? { bookingId: item.bookingId, revokeId: item.approvalId }
        : { bookingId: item.bookingId, snapshot: item.snapshot, minutes });
      const result = await request("/api/payments/admin-record", {
        bookingId: item.bookingId, amount: item.amount, method: "approved_wallet", checkoutId: item.approvalId,
      });
      if (result.payment?.status !== "verified") throw new Error("Refresh to confirm payment status.");
    },
    onSuccess: (_, item) => {
      setMessage(!owner ? "Wallet payment verified for " + item.reference : item.approvalId
        ? "Approval revoked." : "Approved once. The staff member can now complete payment.");
      if (!owner) onPaid?.(item.bookingId);
    },
    onError: (error: Error) => setMessage(error.message),
    onSettled: async () => {
      setReview(null);
      await Promise.all([queryKey, ["agent-wallet"], ["agent-clients"]].map(key =>
        client.invalidateQueries({ queryKey: key })));
      busy.current = false;
    },
  });
  const items = (list.data || []).filter(i => !bookingIds || bookingIds.includes(i.bookingId));
  const visible = items.filter(i => [i.name, i.reference, i.business, i.staff, i.packageName]
    .join(" ").toLowerCase().includes(search.trim().toLowerCase()));
  return <section className="rounded-2xl border border-indigo-100 bg-white p-4 text-left shadow-sm">
    <div className="flex items-center gap-2 text-indigo-950">
      <ShieldCheck size={21} className="shrink-0 text-[#2D3199]" />
      <h2 className="flex-1 font-bold">{owner ? "Staff booking approvals" : "Approved wallet payments"}</h2>
      <button type="button" aria-label="Refresh wallet approvals" disabled={list.isFetching}
        className="rounded-lg p-2 hover:bg-indigo-50" onClick={() => void list.refetch()}>
        <RefreshCw size={17} className={list.isFetching ? "animate-spin" : ""} />
      </button>
    </div>
    <p className="mb-2 text-xs leading-5 text-slate-600">{owner
      ? "Review each staff registration before authorizing a single payment. You can revoke approval until payment is taken."
      : "Only payments approved by the agent for your registrations appear here."}</p>
    {message && <p role="status" className="rounded-lg bg-indigo-50 p-3 text-sm text-indigo-950">{message}</p>}
    {list.isError ? <p role="alert" className="text-sm text-red-700">{list.error.message}</p>
      : list.isPending ? <p className="text-sm">Checking approvals…</p> : <>
      {(items.length > 5 || search) && <input type="search" aria-label="Find a wallet approval"
        className="mb-2 w-full rounded-lg border p-2 text-sm" value={search} placeholder="Search name or reference"
        onChange={e => { setSearch(e.target.value); setLimit(5); }} />}
      {!visible.length && <p className="text-sm font-medium text-slate-500">{search ? "No matches." : bookingIds ? "No approvals ready for these bookings. This list refreshes every 30 seconds." : "Nothing awaiting action."}</p>}
      {visible.slice(0, limit).map(item => {
        const editing = review?.bookingId === item.bookingId && review.snapshot === item.snapshot && review.approvalId === item.approvalId;
        const amount = currency.format(item.amount);
        const label = !owner ? "Charge wallet" : item.approvalId ? "Revoke" : "Review";
        return <article key={item.bookingId} className="space-y-2 border-t py-3 text-sm text-slate-700">
          <div className="flex flex-wrap justify-between gap-1 font-bold text-slate-900"><span>{item.name}</span><span>{amount}</span></div>
          <p>{item.packageName} · {item.reference}</p>
          <p className="text-xs">{owner ? "Registered by " + item.staff : item.business}
            {item.expiresAt && " · Expires " + new Date(item.expiresAt).toLocaleString("en-GB", { timeZone: "Africa/Lagos", dateStyle: "medium", timeStyle: "short" }) + " WAT"}</p>
          {editing && owner && !item.approvalId && <label className="block text-xs font-semibold">Allow payment for
            <select className="ml-2 rounded-lg border bg-white p-2" value={minutes} onChange={e => setMinutes(Number(e.target.value))}>
              <option value={15}>15 minutes</option><option value={60}>1 hour</option>
              <option value={360}>6 hours</option><option value={1440}>24 hours</option>
            </select>
          </label>}
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={action.isPending || list.isFetching}
              className="min-h-10 rounded-xl bg-[#2D3199] px-4 font-bold text-white disabled:opacity-60"
              onClick={() => {
                setMessage("");
                if (!editing) { setMinutes(60); setReview(item); return; }
                if (busy.current) return;
                busy.current = true;
                action.mutate(item);
              }}>
              {!editing ? label : !owner ? "Pay " + amount + " now" : item.approvalId ? "Confirm revocation" : "Approve " + amount + " once"}
            </button>
            {editing && <button type="button" disabled={action.isPending} className="px-3 font-semibold" onClick={() => setReview(null)}>Cancel</button>}
          </div>
        </article>;
      })}
      {visible.length > limit && <button type="button" className="font-bold text-indigo-800" onClick={() => setLimit(v => v + 5)}>Show more</button>}
    </>}
  </section>;
}
