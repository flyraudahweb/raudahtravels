import { fetchAgentWallet } from "@/lib/agent-wallet";
import { useGetAgentOverview, getGetAgentOverviewQueryKey, useGetAgentProfile, getGetAgentProfileQueryKey } from "@workspace/api-client-react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { WalletPanel } from "./AgentWallet";
import { useWalletApprovals } from "@/components/booking/WalletApprovals";
import { Skeleton } from "@/components/ui/skeleton";
import { ScanLine, Users, BookOpen, TrendingUp, ArrowUpRight, ShieldCheck, CheckCircle2, UserPlus, ArrowDownLeft, Printer } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";

interface WalletTx { status: string; id: string; type: string; amount: number; description?: string; createdAt: string; }

function escapeReceipt(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function printWalletReceipt(tx: WalletTx, agentBalance: number) {
  const isCredit = ["topup", "commission"].includes(tx.type);
  const typeLabel = tx.type === "topup" ? "Wallet Top-Up" : tx.type === "commission" ? "Commission Credit" : tx.type === "debit" ? "Debit" : tx.type === "booking_payment" ? "Booking Payment" : "Payment";
  const date = new Date(tx.createdAt).toLocaleString("en-NG", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const w = window.open("", "_blank", "width=480,height=640");
  if (!w) return;
  w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Wallet Receipt</title>
<style>
  body{font-family:Arial,sans-serif;margin:0;padding:24px;color:#111;}
  .header{text-align:center;border-bottom:2px solid #2D3199;padding-bottom:12px;margin-bottom:16px;}
  .logo{font-size:18px;font-weight:900;color:#2D3199;letter-spacing:1px;}
  .sub{font-size:10px;color:#64748B;text-transform:uppercase;letter-spacing:2px;}
  .receipt-title{font-size:13px;font-weight:700;color:#64748B;margin:12px 0 4px;}
  .amount{font-size:36px;font-weight:900;color:${isCredit ? "#059669" : "#EF4444"};text-align:center;margin:16px 0;}
  .row{display:flex;justify-content:space-between;font-size:12px;padding:6px 0;border-bottom:1px solid #F1F5F9;}
  .label{color:#64748B;font-weight:600;}
  .val{font-weight:700;color:#0F172A;}
  .footer{text-align:center;font-size:10px;color:#94A3B8;margin-top:16px;padding-top:12px;border-top:1px solid #E2E8F0;}
  @media print{body{padding:0;}}
</style></head><body>
<div class="header">
  <div class="logo">RAUDAH TRAVELS &amp; TOURS</div>
  <div class="sub">Agent Wallet Receipt</div>
</div>
<div style="text-align:center;margin-bottom:12px;">
  <div style="display:inline-block;padding:6px 16px;border-radius:999px;font-size:11px;font-weight:900;text-transform:uppercase;background:${isCredit ? "#D1FAE5" : "#FEE2E2"};color:${isCredit ? "#065F46" : "#991B1B"};">${isCredit ? "CREDIT" : "DEBIT"}</div>
</div>
<div class="amount">${isCredit ? "+" : "−"}₦${escapeReceipt(Math.abs(tx.amount).toLocaleString())}</div>
<div class="row"><span class="label">Transaction Type</span><span class="val">${escapeReceipt(typeLabel)}</span></div>
<div class="row"><span class="label">Date &amp; Time</span><span class="val">${escapeReceipt(date)}</span></div>
${tx.description ? `<div class="row"><span class="label">Description</span><span class="val">${escapeReceipt(tx.description)}</span></div>` : ""}
<div class="row"><span class="label">Reference</span><span class="val">${escapeReceipt(tx.id.slice(0, 12).toUpperCase())}</span></div>
<div class="row"><span class="label">Wallet Balance After</span><span class="val">₦${escapeReceipt(agentBalance.toLocaleString())}</span></div>
<div class="footer">Raudah Travels &amp; Tours · Official Hajj &amp; Umrah Operator<br>This is a computer-generated receipt.</div>
<script>window.onload=()=>{window.print();}<\/script>
</body></html>`);
  w.document.close();
}

const STATUS_PILL: Record<string, string> = {
  confirmed: "bg-emerald-100 text-emerald-700 border border-emerald-200",
  pending: "bg-amber-100 text-amber-700 border border-amber-200",
  cancelled: "bg-red-100 text-red-700 border border-red-200",
  completed: "bg-blue-100 text-blue-700 border border-blue-200",
};

import TravelUpdates from "@/components/ota/TravelUpdates";
import ChannelRegistrationCard from "@/components/ChannelRegistrationCard";

export default function AgentOverview() {
  const [visible, toggle] = useState(false);
  const { list } = useWalletApprovals(true);
  const waiting = list.data?.filter(item => !item.approvalId).length;
  const { data: overview, isLoading, isError, refetch } = useGetAgentOverview({ query: { queryKey: getGetAgentOverviewQueryKey() } });
  const { data: agentProfile } = useGetAgentProfile({ query: { queryKey: getGetAgentProfileQueryKey() } });
  const { data: walletData, isError: walletError, refetch: reloadWallet } = useQuery<{ balance: number; transactions: WalletTx[] }>({
    queryKey: ["agent-wallet"],
    queryFn: fetchAgentWallet,
    staleTime: 30000,
  });
  const recentTxs = (walletData?.transactions ?? []).slice(0, 4);

  const shortcuts = [
    { name: "Register client", href: "/agent/clients?register=single", icon: UserPlus, color: "bg-[#FF3B00] text-[#12143C]" },
    { name: "Batch passport upload", href: "/agent/clients?register=batch", icon: ScanLine, color: "bg-[#2D3199] text-white" },
    { name: "Packages & discounts", href: "/agent/packages", icon: BookOpen, color: "bg-[#1C1F66] text-white" },
    { name: "Client visas", href: "/agent/visas", icon: ShieldCheck, color: "bg-white text-[#1C1F66] border border-[#DCE3F0]" },
  ];
  return (
    <div className="space-y-5" data-testid="page-agent-overview">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1>{agentProfile?.businessName || "Agent overview"}</h1>
        <span className="flex items-center gap-2 text-sm font-semibold text-[#2D3199]"><CheckCircle2 size={17}/>Active agent</span>
      </div>
      <div className="grid gap-5 lg:grid-cols-[1.15fr_1fr]">
        <div className="min-w-0">
          {walletError ? <div role="alert">Wallet unavailable. <Button onClick={() => void reloadWallet()}>Retry</Button></div>
            : walletData ? <WalletPanel home data={walletData} visible={visible} toggle={toggle}/> : <Skeleton className="h-60 rounded-3xl"/>}
          <Link href="/agent/wallet" className="mt-3 flex min-h-12 items-center gap-2 rounded-xl bg-[#E9EDFF] px-3 text-sm font-bold text-[#1C1F66]">
            <ShieldCheck size={18}/>Staff approvals
            <span className="ml-auto">{list.isError ? "Check wallet" : waiting == null ? "Checking…" : waiting + " to review"}</span><ArrowUpRight size={16}/>
          </Link>
        </div>
        <div className="grid grid-cols-2 gap-3">
          {shortcuts.map(({name, icon: Icon, color, href}) =>
            <Link key={href} href={href} className={"flex min-h-28 flex-col justify-between gap-3 rounded-2xl p-4 text-sm font-bold transition-shadow hover:shadow-md sm:p-5 sm:text-base " + color}>
              <span className="flex justify-between"><Icon size={24}/><ArrowUpRight size={17}/></span>{name}
            </Link>)}
        </div>
      </div>
      {isError ? <div role="alert">Couldn’t load agency activity. <Button onClick={() => void refetch()}>Retry</Button></div> :
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {[
            {label: "Clients", value: overview?.totalClients, href:"/agent/clients", icon: Users},
            {label: "Active bookings", value: overview?.activeBookings, href:"/agent/bookings", icon: BookOpen},
            {label: "Commission earned", value: !visible ? "••••••" : overview?.totalCommissionsEarned != null ? "₦" + overview.totalCommissionsEarned.toLocaleString() : undefined, href:"/agent/commissions", icon: TrendingUp},
          ].map(({label,value,href,icon: Icon}) => <Link key={href} href={href} className="raudah-card p-4 last:col-span-2 sm:last:col-span-1">
            <span className="flex items-center gap-2 text-sm text-slate-600"><Icon size={16}/>{label}</span>
            <strong className="mt-1 block text-xl text-[#1C1F66] wrap-anywhere">{value ?? "—"}</strong>
          </Link>)}
        </div>}
      <TravelUpdates />
      <ChannelRegistrationCard mode="agent" compact />
      <div className="grid items-start gap-5 lg:grid-cols-2">
        <div className="raudah-card min-w-0 p-4">
          <div className="flex items-center justify-between"><h2 className="font-bold">Recent clients</h2><Link className="py-3 text-sm font-bold text-[#2D3199]" href="/agent/clients">All clients →</Link></div>
          {isLoading ? <Skeleton className="h-20"/> : isError ? <p>Client list unavailable</p> :
            !overview?.recentBookings?.length ? <p>No clients yet</p> : overview.recentBookings.slice(0,5).map(b =>
              <div key={b.id} className="flex items-center justify-between gap-2 border-t py-3 text-sm">
                <div className="min-w-0"><strong className="block truncate">{(b as {fullName?: string}).fullName || "Client"}</strong>
                <p className="truncate text-slate-600">{b.package?.name || "Package"}</p></div>
                <div className="text-right">{visible && <p>₦{b.totalPrice.toLocaleString()}</p>}<span className={"rounded-full px-2 py-1 text-xs capitalize " + STATUS_PILL[b.status]}>{b.status}</span></div>
              </div>)}
        </div>
        <div className="raudah-card min-w-0 p-4">
          <h2 className="py-3 font-bold">Recent transactions</h2>
          {!visible || walletError ? <p className="text-sm text-slate-600">Show balances to see wallet activity.</p> :
            !recentTxs.length ? <p>No transactions yet</p> : recentTxs.map(tx => {
              const credit = ["topup", "commission"].includes(tx.type);
              return <div key={tx.id} className="flex flex-wrap items-center gap-2 border-t py-2 text-sm">
                <ArrowDownLeft size={18} className={credit ? "text-emerald-700" : "rotate-180"}/>
                <span className="mr-auto capitalize">{tx.type.replaceAll("_"," ")}</span>
                <strong>{credit ? "+" : "−"}₦{Math.abs(tx.amount).toLocaleString()}</strong>
                <button className="grid size-11 place-items-center" title="Print receipt" onClick={() => printWalletReceipt(tx, walletData?.balance ?? 0)}><Printer size={18}/></button>
                {tx.description && <p className="w-full truncate text-slate-600">{tx.description}</p>}
              </div>;
            })}
        </div>
      </div>
    </div>
  );
}
