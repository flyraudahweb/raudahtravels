import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  commissionApi,
  downloadAgentCommissionStatementPdf,
  exportAgentStatementExcel,
  fmtDate,
  fmtDateTime,
  fmtNaira,
  methodLabel,
  type AgentCommissionStatement,
} from "@/lib/commissionPayments";
import {
  BookingTypeBadge,
  CommissionPaymentStatusBadge,
  CommissionRecordStatusBadge,
} from "./CommissionStatusBadge";
import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  TrendingUp,
  Wallet,
} from "lucide-react";

interface AgentStatementViewProps {
  /** Admin mode passes agentId; Agent self-service mode omits it and hits /api/agent/commission-statement */
  agentId?: string;
  onBack?: () => void;
  titlePrefix?: string;
}

export function AgentStatementView({
  agentId,
  onBack,
  titlePrefix = "AGENT COMMISSION STATEMENT",
}: AgentStatementViewProps) {
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  const endpoint = agentId
    ? `/api/admin/commission-payments/agents/${agentId}/statement`
    : "/api/agent/commission-statement";

  const { data: statement, isLoading, error } = useQuery<AgentCommissionStatement>({
    queryKey: ["commission-statement", agentId || "self", dateFrom, dateTo],
    queryFn: () => {
      const params = new URLSearchParams();
      if (dateFrom) params.set("dateFrom", dateFrom);
      if (dateTo) params.set("dateTo", dateTo);
      const qs = params.toString();
      return commissionApi<AgentCommissionStatement>(
        qs ? `${endpoint}?${qs}` : endpoint,
      );
    },
  });

  if (error) {
    return (
      <div className="bg-white rounded-2xl border border-red-200 p-8 text-center space-y-2">
        <p className="font-bold text-red-700">Unable to load commission statement</p>
        <p className="text-xs text-[#64748B]">{(error as Error).message}</p>
        {onBack && (
          <Button variant="outline" size="sm" onClick={onBack} className="mt-2">
            <ArrowLeft className="w-4 h-4 mr-1.5" /> Back
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header + Actions */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          {onBack && (
            <button
              onClick={onBack}
              className="inline-flex items-center gap-1.5 text-xs font-bold text-[#2D3199] hover:underline mb-2"
            >
              <ArrowLeft className="w-3.5 h-3.5" /> Back to Agents
            </button>
          )}
          <p className="text-xs font-black uppercase tracking-[0.18em] text-[#2D3199]/60">
            {titlePrefix}
          </p>
          <h2 className="text-2xl font-black text-[#1C1F66] tracking-tight">
            {statement?.agent.businessName || "Commission Statement"}
          </h2>
          {statement && (
            <p className="text-xs text-[#64748B] mt-1">
              {statement.agent.agentCode ? `Code: ${statement.agent.agentCode} · ` : ""}
              {statement.agent.contactPerson || statement.agent.email || ""}
              {statement.agent.phone ? ` · ${statement.agent.phone}` : ""}
            </p>
          )}
        </div>

        {/* Date range + Download buttons */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 bg-white border border-[#E2E8F0] rounded-xl px-2.5 py-1.5">
            <span className="text-[10px] font-bold uppercase text-[#94A3B8]">From</span>
            <Input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="h-7 w-32 border-0 p-0 text-xs focus-visible:ring-0"
            />
            <span className="text-[10px] font-bold uppercase text-[#94A3B8]">To</span>
            <Input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="h-7 w-32 border-0 p-0 text-xs focus-visible:ring-0"
            />
            {(dateFrom || dateTo) && (
              <button
                onClick={() => {
                  setDateFrom("");
                  setDateTo("");
                }}
                className="text-[10px] font-bold text-[#FF3B00] hover:underline pl-1"
              >
                Clear
              </button>
            )}
          </div>

          {statement && (
            <>
              <Button
                size="sm"
                variant="outline"
                className="rounded-xl"
                onClick={() => exportAgentStatementExcel(statement)}
              >
                <FileSpreadsheet className="w-4 h-4 mr-1.5 text-emerald-600" />
                Excel
              </Button>
              <Button
                size="sm"
                className="rounded-xl bg-[#2D3199] hover:bg-[#1C1F66] text-white"
                onClick={() => downloadAgentCommissionStatementPdf(statement)}
              >
                <Download className="w-4 h-4 mr-1.5" />
                Download PDF Statement
              </Button>
            </>
          )}
        </div>
      </div>

      {/* KPI Summary Cards */}
      {isLoading || !statement ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <Skeleton key={i} className="h-28 rounded-2xl" />
          ))}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-2xl p-5 text-white shadow-sm bg-gradient-to-br from-[#1C1F66] to-[#2D3199]">
              <div className="flex items-center justify-between mb-2">
                <p className="text-[10px] font-black uppercase tracking-wider text-white/70">
                  Total Commission Recorded
                </p>
                <TrendingUp className="w-4 h-4 text-white/80" />
              </div>
              <p className="text-2xl font-black tabular-nums">
                {fmtNaira(statement.summary.totalCommissionEarned)}
              </p>
              <p className="text-[11px] text-white/70 mt-1">
                Online: {fmtNaira(statement.summary.onlineCommissionEarned)} · Offline:{" "}
                {fmtNaira(statement.summary.offlineCommissionEarned)}
              </p>
            </div>

            <div className="rounded-2xl p-5 text-white shadow-sm bg-gradient-to-br from-emerald-500 to-teal-600">
              <div className="flex items-center justify-between mb-2">
                <p className="text-[10px] font-black uppercase tracking-wider text-white/70">
                  Total Commission Paid
                </p>
                <CheckCircle2 className="w-4 h-4 text-white/80" />
              </div>
              <p className="text-2xl font-black tabular-nums">
                {fmtNaira(statement.summary.totalCommissionPaid)}
              </p>
              <p className="text-[11px] text-white/70 mt-1">
                {statement.summary.completedPaymentsCount} completed payout
                {statement.summary.completedPaymentsCount === 1 ? "" : "s"}
              </p>
            </div>

            <div className="rounded-2xl p-5 text-white shadow-sm bg-gradient-to-br from-amber-500 to-orange-500">
              <div className="flex items-center justify-between mb-2">
                <p className="text-[10px] font-black uppercase tracking-wider text-white/70">
                  Outstanding Balance
                </p>
                <Wallet className="w-4 h-4 text-white/80" />
              </div>
              <p className="text-2xl font-black tabular-nums">
                {fmtNaira(statement.summary.outstandingBalance)}
              </p>
              <p className="text-[11px] text-white/70 mt-1">
                {statement.summary.pendingVerificationAmount > 0
                  ? `${fmtNaira(statement.summary.pendingVerificationAmount)} pending verification`
                  : "Awaiting settlement"}
              </p>
            </div>

            <div className="rounded-2xl p-5 bg-white border border-[#E2E8F0] shadow-sm">
              <div className="flex items-center justify-between mb-2">
                <p className="text-[10px] font-black uppercase tracking-wider text-[#94A3B8]">
                  Commission Records
                </p>
                <Clock className="w-4 h-4 text-[#2D3199]" />
              </div>
              <p className="text-2xl font-black text-[#1C1F66] tabular-nums">
                {statement.summary.recordsCount}
              </p>
              <p className="text-[11px] text-[#64748B] mt-1">
                Settlement rate:{" "}
                {statement.summary.totalCommissionEarned > 0
                  ? `${Math.round((statement.summary.totalCommissionPaid / statement.summary.totalCommissionEarned) * 100)}%`
                  : "0%"}
              </p>
            </div>
          </div>

          {/* Commission Records Table */}
          <div className="bg-white rounded-2xl border border-[#E2E8F0] shadow-sm overflow-hidden">
            <div className="px-5 py-4 border-b border-[#F1F5F9] flex items-center justify-between">
              <div>
                <h3 className="font-black text-[#1C1F66] text-sm">
                  Commission Records & Balances
                </h3>
                <p className="text-xs text-[#94A3B8]">
                  Every online and offline booking commission in this period
                </p>
              </div>
            </div>

            {statement.records.length === 0 ? (
              <div className="py-12 text-center text-sm text-[#94A3B8]">
                No commission records found for this period.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-[#F8FAFC] text-[#64748B] border-b border-[#E2E8F0]">
                    <tr>
                      <th className="text-left py-3 px-4 font-bold">Commission Ref</th>
                      <th className="text-left py-3 px-4 font-bold">Booking Ref</th>
                      <th className="text-left py-3 px-4 font-bold">Type</th>
                      <th className="text-left py-3 px-4 font-bold">Customer</th>
                      <th className="text-left py-3 px-4 font-bold">Recorded Date</th>
                      <th className="text-right py-3 px-4 font-bold">Recorded</th>
                      <th className="text-right py-3 px-4 font-bold">Paid</th>
                      <th className="text-right py-3 px-4 font-bold">Balance</th>
                      <th className="text-left py-3 px-4 font-bold">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F5F9]">
                    {statement.records.map((r) => (
                      <tr key={r.id} className="hover:bg-[#FAFBFF]">
                        <td data-label="Commission Ref" className="py-3 px-4 font-mono font-bold text-[#1C1F66]">
                          {r.commissionReference}
                        </td>
                        <td data-label="Booking Ref" className="py-3 px-4 font-mono text-[#334155]">
                          {r.bookingReference}
                        </td>
                        <td data-label="Type" className="py-3 px-4">
                          <BookingTypeBadge type={r.bookingType} />
                        </td>
                        <td data-label="Customer" className="py-3 px-4 text-[#334155]">
                          {r.customerName || "—"}
                        </td>
                        <td data-label="Recorded Date" className="py-3 px-4 text-[#64748B]">
                          {fmtDate(r.earnedAt)}
                        </td>
                        <td data-label="Recorded" className="py-3 px-4 text-right font-bold text-[#1C1F66] tabular-nums">
                          {fmtNaira(r.commissionAmount)}
                        </td>
                        <td data-label="Paid" className="py-3 px-4 text-right font-bold text-emerald-700 tabular-nums">
                          {fmtNaira(r.amountPaid)}
                        </td>
                        <td data-label="Balance" className="py-3 px-4 text-right font-bold text-rose-700 tabular-nums">
                          {fmtNaira(r.outstandingBalance)}
                        </td>
                        <td data-label="Status" className="py-3 px-4">
                          <CommissionRecordStatusBadge status={r.status} />
                          {r.payoutHold && <p className="mt-1 text-xs text-amber-900">{r.payoutHold}</p>}
                          {r.availableToPay > 0 && <p className="mt-1 text-xs text-slate-700">{r.possibleDiscount ? "Discount check required" : `Eligible ${fmtNaira(r.availableToPay)}`}</p>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Payment History Table */}
          <div className="bg-white rounded-2xl border border-[#E2E8F0] shadow-sm overflow-hidden">
            <div className="px-5 py-4 border-b border-[#F1F5F9]">
              <h3 className="font-black text-[#1C1F66] text-sm">
                Commission Payment History
              </h3>
              <p className="text-xs text-[#94A3B8]">
                Chronological disbursements with methods, dates, and payment references
              </p>
            </div>

            {statement.payments.length === 0 ? (
              <div className="py-12 text-center text-sm text-[#94A3B8]">
                No payments recorded for this period.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-[#F8FAFC] text-[#64748B] border-b border-[#E2E8F0]">
                    <tr>
                      <th className="text-left py-3 px-4 font-bold">Payment #</th>
                      <th className="text-left py-3 px-4 font-bold">Date & Time</th>
                      <th className="text-left py-3 px-4 font-bold">Method</th>
                      <th className="text-left py-3 px-4 font-bold">Reference</th>
                      <th className="text-left py-3 px-4 font-bold">Bookings Covered</th>
                      <th className="text-right py-3 px-4 font-bold">Amount</th>
                      <th className="text-left py-3 px-4 font-bold">Status</th>
                      <th className="text-left py-3 px-4 font-bold">Receipt</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F5F9]">
                    {statement.payments.map((p) => (
                      <tr key={p.id} className="hover:bg-[#FAFBFF]">
                        <td data-label="Payment #" className="py-3 px-4 font-mono font-bold text-[#1C1F66]">
                          {p.paymentNumber}
                        </td>
                        <td data-label="Date & Time" className="py-3 px-4 text-[#64748B] whitespace-nowrap">
                          {fmtDateTime(p.paymentDate)}
                        </td>
                        <td data-label="Method" className="py-3 px-4 font-semibold text-[#334155]">
                          {methodLabel(p.paymentMethod, p.paymentMethodLabel)}
                        </td>
                        <td data-label="Reference" className="py-3 px-4 font-mono text-[#334155]">
                          {p.transactionReference || p.cashVoucherNumber || "—"}
                        </td>
                        <td data-label="Bookings Covered" className="py-3 px-4 text-[#475569]">
                          {(p.allocations || []).map((a) => (
                            <span
                              key={a.commissionRecordId}
                              className="inline-block mr-1.5 mb-1 px-1.5 py-0.5 rounded bg-slate-100 font-mono text-[10px]"
                            >
                              {a.bookingReference} ({fmtNaira(a.amount)})
                            </span>
                          ))}
                        </td>
                        <td data-label="Amount" className="py-3 px-4 text-right font-black text-[#1C1F66] tabular-nums">
                          {fmtNaira(p.totalAmount)}
                        </td>
                        <td data-label="Status" className="py-3 px-4">
                          <div className="space-y-1">
                            <CommissionPaymentStatusBadge status={p.status} />
                            {p.cancellationReason && (
                              <p className="text-[10px] text-red-600 max-w-[180px]">
                                {p.cancellationReason}
                              </p>
                            )}
                          </div>
                        </td>
                        <td data-label="Receipt" className="py-3 px-4">
                          {p.evidenceUrl ? (
                            <a
                              href={p.evidenceUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-[#2D3199] font-semibold hover:underline"
                            >
                              <FileText className="w-3.5 h-3.5" />
                              View
                              <ExternalLink className="w-3 h-3" />
                            </a>
                          ) : (
                            <span className="text-[#CBD5E1]">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
