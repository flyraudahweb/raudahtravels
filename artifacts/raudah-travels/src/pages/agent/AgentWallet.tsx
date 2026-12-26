import { useState } from "react";
import { DigitalWalletHero } from "@/components/nusuk/DigitalWalletHero";
import { fetchAgentWallet } from "@/lib/agent-wallet";
import WalletApprovals from "@/components/booking/WalletApprovals";
import { useQuery } from "@tanstack/react-query";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { Link } from "wouter";
import {
  TrendingUp, ArrowDownLeft, ArrowUpRight, Clock, CheckCircle2,
  XCircle, MessageSquare, Plus, RefreshCw, Printer,
} from "lucide-react";

function escapeReceipt(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function printReceipt(t: WalletTransaction, balance: number) {
  const isCredit = ["topup", "commission"].includes(t.type);
  const typeLabel = t.type === "topup" ? "Wallet Top-Up" : t.type === "commission" ? "Commission Credit" : t.type === "debit" ? "Debit" : t.type === "withdrawal" ? "Withdrawal" : t.type === "booking_payment" ? "Booking Payment" : "Payment";
  const date = new Date(t.createdAt).toLocaleString("en-NG", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const w = window.open("", "_blank", "width=480,height=680");
  if (!w) return;
  w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Wallet Receipt</title>
<style>
  body{font-family:Arial,sans-serif;margin:0;padding:28px;color:#111;max-width:400px;margin:0 auto;}
  .header{text-align:center;border-bottom:3px solid #2D3199;padding-bottom:14px;margin-bottom:18px;}
  .logo{font-size:20px;font-weight:900;color:#2D3199;letter-spacing:1px;}
  .sub{font-size:10px;color:#64748B;text-transform:uppercase;letter-spacing:2px;margin-top:2px;}
  .badge{display:inline-block;padding:5px 14px;border-radius:999px;font-size:11px;font-weight:900;text-transform:uppercase;background:${isCredit ? "#D1FAE5" : "#FEE2E2"};color:${isCredit ? "#065F46" : "#991B1B"};margin:10px 0;}
  .amount{font-size:42px;font-weight:900;color:${isCredit ? "#059669" : "#EF4444"};text-align:center;margin:14px 0 18px;}
  .row{display:flex;justify-content:space-between;font-size:12px;padding:8px 0;border-bottom:1px solid #F1F5F9;}
  .label{color:#64748B;font-weight:600;}
  .val{font-weight:700;color:#0F172A;text-align:right;max-width:60%;}
  .footer{text-align:center;font-size:10px;color:#94A3B8;margin-top:18px;padding-top:12px;border-top:1px solid #E2E8F0;line-height:1.6;}
  @media print{body{padding:0;}}
</style></head><body>
<div class="header">
  <div class="logo">RAUDAH TRAVELS &amp; TOURS</div>
  <div class="sub">Agent Wallet Receipt</div>
</div>
<div style="text-align:center;"><div class="badge">${isCredit ? "CREDIT" : "DEBIT"}</div></div>
<div class="amount">${isCredit ? "+" : "−"}₦${Math.abs(t.amount).toLocaleString()}</div>
<div class="row"><span class="label">Transaction Type</span><span class="val">${typeLabel}</span></div>
<div class="row"><span class="label">Date &amp; Time</span><span class="val">${date}</span></div>
${t.description ? `<div class="row"><span class="label">Description</span><span class="val">${escapeReceipt(t.description)}</span></div>` : ""}
<div class="row"><span class="label">Reference</span><span class="val">${escapeReceipt(t.id.slice(0, 14).toUpperCase())}</span></div>
<div class="row"><span class="label">Status</span><span class="val">${escapeReceipt(t.status.charAt(0).toUpperCase() + t.status.slice(1))}</span></div>
<div class="row"><span class="label">Wallet Balance</span><span class="val">₦${balance.toLocaleString()}</span></div>
<div class="footer">Raudah Travels &amp; Tours · Official Hajj &amp; Umrah Operator<br>This is a computer-generated receipt and does not require a signature.</div>
<script>window.onload=()=>{window.print();}<\/script>
</body></html>`);
  w.document.close();
}

interface WalletTransaction {
  id: string; type: string; amount: number; description?: string;
  status: string; createdAt: string;
}
interface WalletData { balance: number; transactions: WalletTransaction[]; }

const TYPE_CFG: Record<string, { label: string; color: string; icon: typeof ArrowDownLeft; dir: "in" | "out" }> = {
  topup:      { label: "Top-up",      color: "text-emerald-600", icon: ArrowDownLeft, dir: "in" },
  commission: { label: "Commission",  color: "text-emerald-600", icon: ArrowDownLeft, dir: "in" },
  deduction:  { label: "Deduction", color: "text-red-500", icon: ArrowUpRight, dir: "out" },
  debit:      { label: "Debit",       color: "text-red-500",     icon: ArrowUpRight,  dir: "out" },
  withdrawal: { label: "Withdrawal",  color: "text-red-500",     icon: ArrowUpRight,  dir: "out" },
  payment:    { label: "Payment",     color: "text-[#2D3199]",   icon: ArrowUpRight,  dir: "out" },
  booking_payment: { label: "Booking Payment", color: "text-[#2D3199]", icon: ArrowUpRight, dir: "out" },
};

const STATUS_CFG: Record<string, { label: string; icon: typeof Clock }> = {
  pending:   { label: "Pending",   icon: Clock },
  completed: { label: "Completed", icon: CheckCircle2 },
  failed:    { label: "Failed",    icon: XCircle },
};

export function WalletPanel({ data, visible, toggle, home }: {
  data: WalletData; visible: boolean; toggle: (show: boolean) => void; home?: boolean;
}) {
  const format = (n: number) => "₦" + n.toLocaleString("en-NG", { maximumFractionDigits: 2 });
  const totals = { in: 0, out: 0 };
  for (const tx of data.transactions) {
    const dir = TYPE_CFG[tx.type]?.dir;
    if (tx.status === "completed" && dir) totals[dir] += Math.abs(tx.amount);
  }
  return <div className="agent-wallet">
    <DigitalWalletHero available={format(data.balance)} received={format(totals.in)} used={format(totals.out)}
      visible={visible} onVisibilityChange={toggle} href={home ? "/agent/wallet" : undefined}>
      <p className="mt-2 px-1 text-xs text-slate-600">Received and used include completed entries from the latest 50 transactions.</p>
    </DigitalWalletHero>
  </div>;
}

export default function AgentWallet() {
  const [visible, toggle] = useState(false);
  const { data, isError, isLoading, refetch, isFetching } = useQuery<WalletData>({
    queryKey: ["agent-wallet"],
    queryFn: fetchAgentWallet,
    refetchOnWindowFocus: true,
    refetchInterval: 30_000,
    staleTime: 0,
  });

  if (isError) return <div role="alert" className="rounded-xl bg-white p-5">Could not load your wallet. <Button onClick={() => void refetch()}>Retry</Button></div>;
  const balance = data?.balance ?? 0;
  const transactions = data?.transactions ?? [];

  return (
    <div className="space-y-5" data-testid="page-agent-wallet">
      <div className="flex items-center justify-between">
        <h1>Wallet</h1>
        <button type="button" onClick={() => void refetch()} disabled={isFetching} className="flex min-h-11 items-center gap-2 px-2 font-bold text-[#2D3199]">
          <RefreshCw size={16} className={isFetching ? "animate-spin" : ""}/> Refresh
        </button>
      </div>
      <div className="grid min-w-0 items-start gap-5 lg:grid-cols-2">
        <div className="space-y-4">
          {data ? <WalletPanel data={data} visible={visible} toggle={toggle}/> : <Skeleton className="h-60 rounded-3xl" />}
          <Link href="/agent/support" className="flex min-h-12 items-center gap-2 rounded-xl bg-[#E9EDFF] px-4 font-bold text-[#2D3199]">
            <Plus size={18}/> Contact support for a top-up <MessageSquare className="ml-auto" size={18}/>
          </Link>
        </div>
        <WalletApprovals owner />
      </div>
      {/* Transaction history */}
      <div className="bg-white rounded-2xl border border-[#E2E8F0] shadow-sm overflow-hidden">
        <div className="px-6 py-4 border-b border-[#F1F5F9]">
          <h2 className="font-black text-[#1C1F66] text-sm">Transaction History</h2>
          <p className="text-xs text-slate-600 mt-0.5">
            {isLoading ? "Loading…" : transactions.length > 0 ? `${transactions.length} transaction${transactions.length !== 1 ? "s" : ""}` : "No transactions yet"}
          </p>
        </div>

        {isLoading ? (
          <div className="p-5 space-y-3">{[1,2,3].map(i => <Skeleton key={i} className="h-14 rounded-xl" />)}</div>
        ) : transactions.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <div className="w-14 h-14 rounded-2xl bg-[#F8FAFC] border border-[#E2E8F0] flex items-center justify-center mb-3">
              <TrendingUp className="w-6 h-6 text-slate-600" />
            </div>
            <p className="font-black text-slate-600 text-sm">No transactions yet</p>
            <p className="text-xs text-slate-600 mt-1 max-w-xs">
              Transactions appear here when your wallet is topped up or when commissions are paid.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#F1F5F9]">
            {transactions.map(t => {
              const typeCfg = TYPE_CFG[t.type] || { label: t.type, color: "text-[#64748B]", icon: ArrowDownLeft, dir: "in" as const };
              const statusCfg = STATUS_CFG[t.status] || STATUS_CFG.completed;
              const TypeIcon = typeCfg.icon;
              const StatusIcon = statusCfg.icon;
              const isCredit = typeCfg.dir === "in";
              return (
                <div key={t.id} className="flex flex-wrap items-center justify-between gap-2 px-4 sm:px-6 py-4 hover:bg-[#FAFBFF] transition-colors">
                  <div className="flex items-center gap-4 min-w-0">
                    <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                      isCredit ? "bg-emerald-100" : "bg-red-50"
                    }`}>
                      <TypeIcon className={`w-4.5 h-4.5 ${typeCfg.color}`} />
                    </div>
                    <div className="min-w-0">
                      <p className="font-black text-[#1C1F66] text-sm capitalize">{typeCfg.label}</p>
                      {visible && t.description && <p className="text-xs text-slate-600 truncate">{t.description}</p>}
                      <p className="text-[10px] text-slate-600">
                        {new Date(t.createdAt).toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <div className="flex items-center gap-1">
                      <StatusIcon className={`w-3.5 h-3.5 ${t.status === "completed" ? "text-emerald-500" : t.status === "failed" ? "text-red-500" : "text-amber-500"}`} />
                      <p className={`text-[10px] font-black capitalize hidden sm:block ${t.status === "completed" ? "text-emerald-600" : t.status === "failed" ? "text-red-500" : "text-amber-600"}`}>
                        {statusCfg.label}
                      </p>
                    </div>
                    <p className={`font-black text-base tabular-nums ${isCredit ? "text-emerald-600" : "text-red-500"}`}>
                      {visible ? (isCredit ? "+" : "−") + "₦" + Math.abs(t.amount).toLocaleString() : "••••••"}
                    </p>
                    <button
                      onClick={() => printReceipt(t, balance)}
                      title="Print receipt" aria-label="Print receipt"
                      className="w-11 h-11 rounded-lg bg-[#F1F5F9] hover:bg-[#EEF0FF] flex items-center justify-center transition-colors"
                    >
                      <Printer className="w-3.5 h-3.5 text-[#64748B]" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
