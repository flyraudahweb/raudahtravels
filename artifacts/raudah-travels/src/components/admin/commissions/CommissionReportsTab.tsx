import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Legend,
} from "recharts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import {
  commissionApi,
  downloadCommissionFinancialReportPdf,
  exportCommissionReportWorkbook,
  fmtDateTime,
  fmtNaira,
  methodLabel,
  type CommissionPaymentItem,
  type CommissionReportData,
} from "@/lib/commissionPayments";
import {
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Globe,
  Loader2,
  Scale,
  ShieldCheck,
  Undo2,
} from "lucide-react";

interface CommissionReportsTabProps {
  canApprove: boolean;
  onSelectAgent: (agentId: string) => void;
}

function localDateStr(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function CommissionReportsTab({
  canApprove,
  onSelectAgent,
}: CommissionReportsTabProps) {
  const { toast } = useToast();
  const qc = useQueryClient();

  const [period, setPeriod] = useState<"daily" | "weekly" | "monthly">("daily");
  const [dateFrom, setDateFrom] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return localDateStr(d);
  });
  const [dateTo, setDateTo] = useState(() => localDateStr(new Date()));
  const [reconFilter, setReconFilter] = useState<"all" | "false" | "true">("false");

  const [reconcileTarget, setReconcileTarget] =
    useState<CommissionPaymentItem | null>(null);
  const [reconRef, setReconRef] = useState("");
  const [reconNotes, setReconNotes] = useState("");
  const [savingRecon, setSavingRecon] = useState(false);

  const reportQuery = useQuery<CommissionReportData>({
    queryKey: ["commission-payments", "reports", period, dateFrom, dateTo],
    queryFn: () => {
      const p = new URLSearchParams({ period });
      if (dateFrom) p.set("dateFrom", dateFrom);
      if (dateTo) p.set("dateTo", dateTo);
      return commissionApi<CommissionReportData>(
        `/api/admin/commission-payments/reports?${p}`,
      );
    },
  });

  const reconPaymentsQuery = useQuery<{
    payments: CommissionPaymentItem[];
    total: number;
  }>({
    queryKey: [
      "commission-payments",
      "reconciliation-list",
      reconFilter,
      dateFrom,
      dateTo,
    ],
    queryFn: () => {
      const p = new URLSearchParams({
        status: "completed",
        limit: "100",
      });
      if (reconFilter !== "all") p.set("reconciled", reconFilter);
      if (dateFrom) p.set("dateFrom", dateFrom);
      if (dateTo) p.set("dateTo", dateTo);
      return commissionApi(`/api/admin/commission-payments/payments?${p}`);
    },
  });

  const openReconcile = (p: CommissionPaymentItem) => {
    setReconcileTarget(p);
    setReconRef(p.reconciliationReference || p.transactionReference || p.cashVoucherNumber || "");
    setReconNotes(p.reconciliationNotes || "");
  };

  const handleSaveReconcile = async (markReconciled: boolean) => {
    if (!reconcileTarget) return;
    setSavingRecon(true);
    try {
      await commissionApi(
        `/api/admin/commission-payments/payments/${reconcileTarget.id}/reconcile`,
        {
          method: "POST",
          body: JSON.stringify({
            reconciled: markReconciled,
            reconciliationReference: reconRef.trim() || undefined,
            reconciliationNotes: reconNotes.trim() || undefined,
          }),
        },
      );
      toast({
        title: markReconciled
          ? "Payment marked as reconciled"
          : "Reconciliation cleared",
      });
      setReconcileTarget(null);
      qc.invalidateQueries({ queryKey: ["commission-payments"] });
    } catch (err: any) {
      toast({
        title: "Reconciliation failed",
        description: err.message,
        variant: "destructive",
      });
    } finally {
      setSavingRecon(false);
    }
  };

  const report = reportQuery.data;

  return (
    <div className="space-y-6">
      {/* Toolbar */}
      <div className="bg-white rounded-2xl border border-[#E2E8F0] p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={period}
            onValueChange={(v) => setPeriod(v as "daily" | "weekly" | "monthly")}
          >
            <SelectTrigger className="w-36 h-9 text-xs font-bold">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="daily">Daily Breakdown</SelectItem>
              <SelectItem value="weekly">Weekly Breakdown</SelectItem>
              <SelectItem value="monthly">Monthly Breakdown</SelectItem>
            </SelectContent>
          </Select>

          <div className="flex items-center gap-1.5 border border-[#E2E8F0] rounded-xl px-2.5 py-1 bg-[#F8FAFC]">
            <span className="text-[10px] font-bold uppercase text-[#94A3B8]">
              From
            </span>
            <Input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="h-7 w-32 border-0 bg-transparent p-0 text-xs focus-visible:ring-0"
            />
            <span className="text-[10px] font-bold uppercase text-[#94A3B8]">
              To
            </span>
            <Input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="h-7 w-32 border-0 bg-transparent p-0 text-xs focus-visible:ring-0"
            />
          </div>
        </div>

        {report && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              className="rounded-xl"
              onClick={() => exportCommissionReportWorkbook(report)}
            >
              <FileSpreadsheet className="w-4 h-4 mr-1.5 text-emerald-600" />
              Export Excel Report
            </Button>
            <Button
              size="sm"
              className="rounded-xl bg-[#2D3199] hover:bg-[#1C1F66] text-white"
              onClick={() => downloadCommissionFinancialReportPdf(report)}
            >
              <Download className="w-4 h-4 mr-1.5" />
              Download PDF Report
            </Button>
          </div>
        )}
      </div>

      {reportQuery.error ? (
        <div className="bg-white rounded-2xl border border-red-200 p-8 text-center space-y-1">
          <p className="font-bold text-red-700 text-sm">
            Could not load financial report
          </p>
          <p className="text-xs text-[#64748B]">
            {(reportQuery.error as Error).message}
          </p>
        </div>
      ) : reportQuery.isLoading || !report ? (
        <div className="space-y-4">
          <Skeleton className="h-64 rounded-2xl" />
          <Skeleton className="h-48 rounded-2xl" />
        </div>
      ) : (
        <>
          {/* Time Series Chart */}
          <div className="bg-white rounded-2xl border border-[#E2E8F0] p-5 shadow-sm">
            <div className="mb-4">
              <h3 className="font-black text-[#1C1F66] text-sm capitalize">
                {period} Commission Payments Trend
              </h3>
              <p className="text-xs text-[#94A3B8]">
                Completed disbursements by payment method over selected range
              </p>
            </div>
            {report.timeSeries.length === 0 ? (
              <p className="text-xs text-[#94A3B8] py-10 text-center">
                No completed commission payments in this date range.
              </p>
            ) : (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={report.timeSeries}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" />
                    <XAxis dataKey="bucket" tick={{ fontSize: 11 }} />
                    <YAxis
                      tick={{ fontSize: 11 }}
                      tickFormatter={(v) =>
                        v >= 1_000_000
                          ? `₦${(v / 1_000_000).toFixed(1)}M`
                          : v >= 1000
                            ? `₦${(v / 1000).toFixed(0)}K`
                            : `₦${v}`
                      }
                    />
                    <Tooltip
                      formatter={(val: any) => fmtNaira(Number(val))}
                    />
                    <Legend wrapperStyle={{ fontSize: "12px" }} />
                    <Bar
                      dataKey="bankTransferTotal"
                      name="Bank Transfer"
                      stackId="a"
                      fill="#2D3199"
                      radius={[0, 0, 0, 0]}
                    />
                    <Bar
                      dataKey="cashTotal"
                      name="Cash Payment"
                      stackId="a"
                      fill="#059669"
                    />
                    <Bar
                      dataKey="otherTotal"
                      name="Other Methods"
                      stackId="a"
                      fill="#FF3B00"
                      radius={[4, 4, 0, 0]}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>

          {/* Online vs Offline + By Payment Method */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="bg-white rounded-2xl border border-[#E2E8F0] p-5 shadow-sm space-y-3">
              <h3 className="font-black text-[#1C1F66] text-sm flex items-center gap-2">
                <Globe className="w-4 h-4 text-[#2D3199]" />
                Online vs. Offline Booking Commissions
              </h3>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-[#F8FAFC] text-[#64748B] border-b border-[#E2E8F0]">
                    <tr>
                      <th className="text-left py-2 px-3 font-bold">Channel</th>
                      <th className="text-right py-2 px-3 font-bold">Records</th>
                      <th className="text-right py-2 px-3 font-bold">Earned</th>
                      <th className="text-right py-2 px-3 font-bold">Paid</th>
                      <th className="text-right py-2 px-3 font-bold">Outstanding</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F5F9]">
                    {report.onlineVsOffline.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-6 text-center text-[#94A3B8]">
                          No records in range
                        </td>
                      </tr>
                    ) : (
                      report.onlineVsOffline.map((row) => (
                        <tr key={row.bookingType}>
                          <td className="py-2.5 px-3 font-bold text-[#1C1F66] capitalize">
                            {row.bookingType === "online"
                              ? "Online Platform"
                              : "Offline / Manual"}
                          </td>
                          <td className="py-2.5 px-3 text-right">{row.recordsCount}</td>
                          <td className="py-2.5 px-3 text-right font-bold">
                            {fmtNaira(row.totalEarned)}
                          </td>
                          <td className="py-2.5 px-3 text-right text-emerald-700 font-bold">
                            {fmtNaira(row.totalPaid)}
                          </td>
                          <td className="py-2.5 px-3 text-right text-rose-700 font-bold">
                            {fmtNaira(row.totalOutstanding)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="bg-white rounded-2xl border border-[#E2E8F0] p-5 shadow-sm space-y-3">
              <h3 className="font-black text-[#1C1F66] text-sm flex items-center gap-2">
                <Scale className="w-4 h-4 text-[#2D3199]" />
                Payments by Method & Reconciliation
              </h3>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-[#F8FAFC] text-[#64748B] border-b border-[#E2E8F0]">
                    <tr>
                      <th className="text-left py-2 px-3 font-bold">Method</th>
                      <th className="text-right py-2 px-3 font-bold">Reconciled</th>
                      <th className="text-right py-2 px-3 font-bold">Unreconciled</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F5F9]">
                    {report.reconciliationSummary.length === 0 ? (
                      <tr>
                        <td colSpan={3} className="py-6 text-center text-[#94A3B8]">
                          No completed payments in range
                        </td>
                      </tr>
                    ) : (
                      report.reconciliationSummary.map((row) => (
                        <tr key={row.method}>
                          <td className="py-2.5 px-3 font-bold text-[#1C1F66]">
                            {row.label}
                          </td>
                          <td className="py-2.5 px-3 text-right text-emerald-700 font-bold">
                            {fmtNaira(row.reconciledTotal)} ({row.reconciledCount})
                          </td>
                          <td className="py-2.5 px-3 text-right text-amber-700 font-bold">
                            {fmtNaira(row.unreconciledTotal)} ({row.unreconciledCount})
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* By Staff & By Agent */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="bg-white rounded-2xl border border-[#E2E8F0] p-5 shadow-sm space-y-3">
              <h3 className="font-black text-[#1C1F66] text-sm">
                Disbursements by Staff Member
              </h3>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-[#F8FAFC] text-[#64748B] border-b border-[#E2E8F0]">
                    <tr>
                      <th className="text-left py-2 px-3 font-bold">Staff Member</th>
                      <th className="text-right py-2 px-3 font-bold">Payments</th>
                      <th className="text-right py-2 px-3 font-bold">Reconciled</th>
                      <th className="text-right py-2 px-3 font-bold">Total Disbursed</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F5F9]">
                    {report.byStaff.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="py-6 text-center text-[#94A3B8]">
                          No staff disbursements in range
                        </td>
                      </tr>
                    ) : (
                      report.byStaff.map((s) => (
                        <tr key={s.staffId}>
                          <td className="py-2.5 px-3 font-semibold text-[#1C1F66]">
                            {s.staffName}
                          </td>
                          <td className="py-2.5 px-3 text-right">{s.paymentCount}</td>
                          <td className="py-2.5 px-3 text-right text-emerald-700">
                            {s.reconciledCount}/{s.paymentCount}
                          </td>
                          <td className="py-2.5 px-3 text-right font-black text-[#1C1F66]">
                            {fmtNaira(s.totalPaid)}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="bg-white rounded-2xl border border-[#E2E8F0] p-5 shadow-sm space-y-3">
              <h3 className="font-black text-[#1C1F66] text-sm">
                Outstanding Agent Commissions
              </h3>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-[#F8FAFC] text-[#64748B] border-b border-[#E2E8F0]">
                    <tr>
                      <th className="text-left py-2 px-3 font-bold">Agent</th>
                      <th className="text-right py-2 px-3 font-bold">Unpaid #</th>
                      <th className="text-right py-2 px-3 font-bold">Outstanding</th>
                      <th className="text-right py-2 px-3 font-bold">Statement</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F5F9]">
                    {report.outstandingByAgent.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="py-6 text-center text-emerald-700 font-semibold">
                          All agent commissions are fully settled
                        </td>
                      </tr>
                    ) : (
                      report.outstandingByAgent.map((a) => (
                        <tr key={a.agentId}>
                          <td className="py-2.5 px-3 font-semibold text-[#1C1F66]">
                            {a.businessName}
                          </td>
                          <td className="py-2.5 px-3 text-right">{a.unpaidRecords}</td>
                          <td className="py-2.5 px-3 text-right font-black text-rose-700">
                            {fmtNaira(a.outstandingBalance)}
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            <button
                              onClick={() => onSelectAgent(a.agentId)}
                              className="text-[#2D3199] font-bold hover:underline"
                            >
                              View
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* Bank Transfer & Cash Reconciliation Workspace */}
          <div className="bg-white rounded-2xl border border-[#E2E8F0] shadow-sm overflow-hidden">
            <div className="px-5 py-4 border-b border-[#F1F5F9] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="font-black text-[#1C1F66] text-sm flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-teal-600" />
                  Bank Transfer & Cash Reconciliation Workspace
                </h3>
                <p className="text-xs text-[#94A3B8]">
                  Match completed commission payouts against actual bank statements
                  and cash disbursement vouchers
                </p>
              </div>
              <Select
                value={reconFilter}
                onValueChange={(v) => setReconFilter(v as any)}
              >
                <SelectTrigger className="w-44 h-8 text-xs font-bold">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="false">Unreconciled Only</SelectItem>
                  <SelectItem value="true">Reconciled Only</SelectItem>
                  <SelectItem value="all">All Completed</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-[#F8FAFC] text-[#64748B] border-b border-[#E2E8F0]">
                  <tr>
                    <th className="text-left py-3 px-4 font-bold">Payment #</th>
                    <th className="text-left py-3 px-4 font-bold">Date</th>
                    <th className="text-left py-3 px-4 font-bold">Agent</th>
                    <th className="text-left py-3 px-4 font-bold">Method & Ref</th>
                    <th className="text-right py-3 px-4 font-bold">Amount</th>
                    <th className="text-left py-3 px-4 font-bold">Reconciliation</th>
                    {canApprove && (
                      <th className="text-right py-3 px-4 font-bold">Action</th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F1F5F9]">
                  {(reconPaymentsQuery.data?.payments || []).length === 0 ? (
                    <tr>
                      <td
                        colSpan={canApprove ? 7 : 6}
                        className="py-8 text-center text-[#94A3B8]"
                      >
                        No payments match this reconciliation filter.
                      </td>
                    </tr>
                  ) : (
                    (reconPaymentsQuery.data?.payments || []).map((p) => (
                      <tr key={p.id} className="hover:bg-[#FAFBFF]">
                        <td className="py-3 px-4 font-mono font-bold text-[#1C1F66]">
                          {p.paymentNumber}
                        </td>
                        <td className="py-3 px-4 text-[#64748B] whitespace-nowrap">
                          {fmtDateTime(p.paymentDate)}
                        </td>
                        <td className="py-3 px-4 font-semibold text-[#334155]">
                          {p.agentName}
                        </td>
                        <td className="py-3 px-4">
                          <span className="font-semibold text-[#1C1F66]">
                            {methodLabel(p.paymentMethod, p.paymentMethodLabel)}
                          </span>
                          <p className="text-[11px] font-mono text-[#64748B]">
                            {p.transactionReference || p.cashVoucherNumber || "No ref"}
                          </p>
                        </td>
                        <td className="py-3 px-4 text-right font-black text-[#1C1F66] tabular-nums">
                          {fmtNaira(p.totalAmount)}
                        </td>
                        <td className="py-3 px-4">
                          {p.reconciled ? (
                            <div className="text-teal-700">
                              <span className="inline-flex items-center gap-1 font-bold">
                                <CheckCircle2 className="w-3.5 h-3.5" /> Reconciled
                              </span>
                              <p className="text-[10px] text-[#64748B]">
                                {p.reconciliationReference || "Verified"} ·{" "}
                                {p.reconciledByName}
                              </p>
                            </div>
                          ) : (
                            <span className="text-amber-700 font-bold">
                              Unreconciled
                            </span>
                          )}
                        </td>
                        {canApprove && (
                          <td className="py-3 px-4 text-right">
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs"
                              onClick={() => openReconcile(p)}
                            >
                              {p.reconciled ? "Update" : "Reconcile"}
                            </Button>
                          </td>
                        )}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* Reconciliation Dialog */}
      <Dialog
        open={!!reconcileTarget}
        onOpenChange={(v) => !v && setReconcileTarget(null)}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="font-black text-[#1C1F66]">
              Reconcile Commission Payment
            </DialogTitle>
            <DialogDescription>
              Confirm {reconcileTarget?.paymentNumber} ({fmtNaira(reconcileTarget?.totalAmount)}) against your bank statement or cash disbursement book.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label className="text-xs font-bold">
                Bank Statement / Cashbook Reference
              </Label>
              <Input
                value={reconRef}
                onChange={(e) => setReconRef(e.target.value)}
                placeholder="e.g., GTB-STMT-2026-1201 or CASHBOOK-PG14"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs font-bold">Reconciliation Notes</Label>
              <Textarea
                rows={2}
                value={reconNotes}
                onChange={(e) => setReconNotes(e.target.value)}
                placeholder="Matched amount and date on corporate bank statement…"
              />
            </div>
            <div className="flex justify-between gap-2 pt-2">
              {reconcileTarget?.reconciled ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={savingRecon}
                  onClick={() => handleSaveReconcile(false)}
                >
                  <Undo2 className="w-4 h-4 mr-1.5" /> Unmark
                </Button>
              ) : (
                <div />
              )}
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setReconcileTarget(null)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  disabled={savingRecon}
                  className="bg-teal-600 hover:bg-teal-700 text-white"
                  onClick={() => handleSaveReconcile(true)}
                >
                  {savingRecon && (
                    <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />
                  )}
                  Confirm Reconciled
                </Button>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
