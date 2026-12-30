import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

type Review = {
  total: number;
  canReviewProvider: boolean;
  rows: Array<{reference: string; reasons: string[]; verified: string; amount_paid: string; total_price: string; awaiting: string}>;
};
type Comparison = {
  mode: string; pages: number; checked: number;
  issues: Array<{reference: string; reason: string; currency: string; amount: number; requested: number | null; status: string}>;
};

async function load<T>(params: URLSearchParams, signal: AbortSignal): Promise<T> {
  const res = await fetch("/api/payments/review?" + params, {credentials:"include", signal, cache:"no-store"});
  if (!res.ok) throw new Error("Review unavailable");
  const result = await res.json();
  if (!Array.isArray(params.has("month") ? result?.issues : result?.rows)) throw new Error("Invalid review");
  return result;
}

const button = "rounded-lg border border-indigo-200 bg-white px-3 py-2 font-semibold text-[#2D3199] disabled:opacity-50";
const money = (value: string) => "₦" + Number(value).toLocaleString("en-NG");

function GatewayReview() {
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0,7));
  const [page, setPage] = useState(1);
  const [requested, setRequested] = useState(false);
  const query = useQuery<Comparison>({
    queryKey:["finance-comparison",month,page], enabled:requested && !!month, retry:false, gcTime:0,
    refetchOnWindowFocus:false, refetchOnReconnect:false,
    queryFn:({signal}) => load(new URLSearchParams({month,page:String(page)}),signal),
  });
  const result = query.data;
  return <div className="border-t border-indigo-100 pt-4">
    <h3 className="font-bold">Compare with Paystack</h3>
    <p className="mt-1 text-slate-600">Read-only check of the configured account, by UTC month. Check every page before signing off. Bank deposits require separate confirmation.</p>
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <input className={button} aria-label="Paystack month" type="month" value={month}
        onChange={e => {setRequested(false);setMonth(e.target.value);setPage(1);}} />
      <button type="button" className={button} disabled={!month || query.isFetching} onClick={()=>requested ? void query.refetch() : setRequested(true)}>
        {query.isFetching ? "Checking…" : "Check Paystack"}
      </button>
    </div>
    {query.isError ? <p role="alert">Paystack could not be checked. Retry before signing off.</p> :
      requested && result && !query.isFetching && <div aria-live="polite" className="mt-3 space-y-2">
        <p>{result.mode} · {result.checked} checked on this page · {result.issues.length} for review</p>
        {result.issues.map(item => <div key={item.reference} className="rounded-xl bg-amber-50 p-3 break-all">
          <strong>{item.reason}</strong> · {item.status} · {item.currency} {item.amount.toLocaleString()}
          {item.requested != null && item.requested !== item.amount && <> · Requested {item.requested.toLocaleString()}</>}
          <p className="font-mono text-xs">{item.reference}</p>
        </div>)}
        {result.pages>1 && <div className="flex items-center gap-2">
          <button className={button} disabled={page===1} onClick={()=>setPage(page-1)}>Previous</button>
          Page {page} of {result.pages}
          <button className={button} disabled={page>=result.pages} onClick={()=>setPage(page+1)}>Next</button>
        </div>}
      </div>}
  </div>;
}

export function PaymentReview({onFind}: {onFind:(reference:string)=>void}) {
  const [open,setOpen]=useState(false);
  const [page,setPage]=useState(1);
  const query=useQuery<Review>({
    queryKey:["payments","review",page], retry:false, gcTime:0,
    queryFn:({signal})=>load(new URLSearchParams({page:String(page)}),signal),
  });
  const data=query.data;
  return <section className="rounded-2xl border border-indigo-100 bg-white p-4 text-sm text-slate-800">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h2 className="font-bold text-[#1C1F66]">Payment reconciliation</h2>
        {query.isError ? <button className="text-rose-800 underline" onClick={()=>query.refetch()}>Check failed. Retry</button> :
          <p>{data ? `${data.total} active bookings flagged for review` : "Checking booking credits…"}</p>}
      </div>
      <button type="button" aria-expanded={open} className={button} onClick={()=>setOpen(!open)}>{open ? "Close review" : "Review payments"}</button>
    </div>
    {open && data && !query.isError && <div className="mt-4 space-y-4">
      {data.canReviewProvider && <GatewayReview />}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>Check the original proof before recording any correction.</span>
        <button className={button} onClick={()=>query.refetch()}>Refresh</button>
      </div>
      <div className="max-h-96 divide-y overflow-auto">
        {data.rows.map(row=><div key={row.reference} className="flex flex-wrap items-center justify-between gap-2 py-3">
          <div className="min-w-0 break-words">
            <p className="font-semibold">{row.reference}</p>
            <p className="text-amber-900">{row.reasons.join(" · ")}</p>
            <p className="text-xs text-slate-600">Price {money(row.total_price)} · Saved {money(row.amount_paid)} · Verified {money(row.verified)} · Pending {money(row.awaiting)}</p>
          </div>
          <button className={button} onClick={()=>{onFind(row.reference);setOpen(false);}}>Find payments</button>
        </div>)}
      </div>
      {(page>1 || data.total>50) && <div className="flex items-center gap-2">
        <button className={button} disabled={page===1} onClick={()=>setPage(page-1)}>Previous</button>
        Page {page}
        <button className={button} disabled={page*50>=data.total} onClick={()=>setPage(page+1)}>Next</button>
      </div>}
    </div>}
  </section>;
}
