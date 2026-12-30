import { RecordPanel } from "@/components/admin/RecordPanel";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Dialog,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import {
  commissionApi,
  fmtDate,
  fmtDateTime,
  fmtNaira,
  methodLabel,
  type CommissionAuditLogItem,
  type CommissionPaymentItem,
  type CommissionRecordItem,
} from "@/lib/commissionPayments";
import {
  BookingTypeBadge,
  CommissionPaymentStatusBadge,
  CommissionRecordStatusBadge,
} from "./CommissionStatusBadge";
import {
  Banknote,
  ExternalLink,
  History,
  Loader2,
  Receipt,
  ShieldCheck,
  User,
  XCircle,
} from "lucide-react";

interface CommissionDetailDialogProps {
  recordId: string | null;
  onClose: () => void;
  canRecord: boolean;
  canApprove?: boolean;
  onPayNow: (record: CommissionRecordItem) => void;
  onUpdated?: () => void;
}

interface DetailResponse {
  record: CommissionRecordItem;
  payments: CommissionPaymentItem[];
  auditLogs: CommissionAuditLogItem[];
}

export function CommissionDetailDialog({
  recordId,
  onClose,
  canRecord,
  canApprove = false,
  onPayNow,
  onUpdated,
}: CommissionDetailDialogProps) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [showCancelOffline, setShowCancelOffline] = useState(false);
  const [cancelOfflineReason, setCancelOfflineReason] = useState("");
  const [cancellingOffline, setCancellingOffline] = useState(false);

  useEffect(() => {
    setShowCancelOffline(false);
    setCancelOfflineReason("");
  }, [recordId]);

  const { data, isLoading } = useQuery<DetailResponse>({
    queryKey: ["commission-payments", "record-detail", recordId],
    enabled: !!recordId,
    queryFn: () =>
      commissionApi<DetailResponse>(
        `/api/admin/commission-payments/records/${recordId}`,
      ),
  });

  const rec = data?.record;
  const pct =
    rec && rec.commissionAmount > 0
      ? Math.min(100, Math.round((rec.amountPaid / rec.commissionAmount) * 100))
      : 0;

  const canCancelOfflineRecord =
    canApprove &&
    rec?.bookingType === "offline" &&
    rec?.status === "unpaid" &&
    rec?.amountPaid === 0 &&
    rec?.pendingVerificationAmount === 0;

  const handleCancelOfflineRecord = async () => {
    if (!rec || cancelOfflineReason.trim().length < 3) return;
    setCancellingOffline(true);
    try {
      await commissionApi(
        `/api/admin/commission-payments/records/${rec.id}/cancel-offline`,
        {
          method: "POST",
          body: JSON.stringify({ reason: cancelOfflineReason.trim() }),
        },
      );
      toast({
        title: "Offline commission cancelled",
        description: `${rec.commissionReference} has been marked cancelled.`,
      });
      setShowCancelOffline(false);
      setCancelOfflineReason("");
      qc.invalidateQueries({ queryKey: ["commission-payments"] });
      onUpdated?.();
    } catch (err: any) {
      toast({
        title: "Could not cancel record",
        description: err.message,
        variant: "destructive",
      });
    } finally {
      setCancellingOffline(false);
    }
  };

  return (
    <Dialog open={!!recordId} onOpenChange={(v) => !v && onClose()}>
      <RecordPanel wide>
        <DialogHeader className="ops-panel-title text-left">
          <DialogTitle className="font-black text-[#1C1F66] flex items-center gap-2 flex-wrap">
            <span>Commission Record Detail</span>
            {rec && (
              <span className="font-mono text-xs px-2.5 py-1 rounded-lg bg-[#EEF0FF] text-[#2D3199]">
                {rec.commissionReference}
              </span>
            )}
          </DialogTitle>
        </DialogHeader>
        <div className="ops-panel-body p-4 sm:p-6">

          {isLoading || !rec ? (
            <div className="space-y-3 py-4">
              <Skeleton className="h-24 rounded-xl" />
              <Skeleton className="h-32 rounded-xl" />
            </div>
          ) : (
            <div className="space-y-5">
              {/* Top Summary Banner */}
              <div className="rounded-2xl border border-[#E2E8F0] bg-[#F8FAFC] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <BookingTypeBadge type={rec.bookingType} />
                    <CommissionRecordStatusBadge status={rec.status} />
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    {canCancelOfflineRecord && !showCancelOffline && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-red-600 border-red-200 hover:bg-red-50"
                        onClick={() => setShowCancelOffline(true)}
                      >
                        <XCircle className="w-4 h-4 mr-1.5" />
                        Cancel Offline Record
                      </Button>
                    )}
                    {rec.payoutHold && <p className="text-sm text-rose-800">{rec.payoutHold}</p>}
                    {canRecord && rec.availableToPay > 0 && rec.status !== "cancelled" && (
                      <Button
                        size="sm"
                        className="bg-[#2D3199] hover:bg-[#1C1F66] text-white"
                        onClick={() => {
                          onClose();
                          onPayNow(rec);
                        }}
                      >
                        <Banknote className="w-4 h-4 mr-1.5" />
                        Record an existing payout
                      </Button>
                    )}
                  </div>
                </div>

                {rec.bookingType === "online" &&
                  !rec.sourceCommissionId &&
                  rec.outstandingBalance > 0 &&
                  rec.status !== "cancelled" && (
                    <p className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
                      The source commission changed. Review the booking before recording another payout.
                    </p>
                  )}

                {showCancelOffline && canCancelOfflineRecord && (
                  <div className="rounded-xl border border-red-200 bg-red-50 p-3 space-y-2">
                    <p className="text-xs font-bold text-red-800">
                      Cancel Offline Commission Record (Reason Required)
                    </p>
                    <Textarea
                      rows={2}
                      value={cancelOfflineReason}
                      onChange={(e) => setCancelOfflineReason(e.target.value)}
                      placeholder="Enter reason for cancelling this offline commission…"
                      className="bg-white text-xs"
                    />
                    <div className="flex justify-end gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setShowCancelOffline(false);
                          setCancelOfflineReason("");
                        }}
                      >
                        Close
                      </Button>
                      <Button
                        size="sm"
                        disabled={cancellingOffline || cancelOfflineReason.trim().length < 3}
                        className="bg-red-600 hover:bg-red-700 text-white"
                        onClick={handleCancelOfflineRecord}
                      >
                        {cancellingOffline && (
                          <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" />
                        )}
                        Confirm Cancel
                      </Button>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-1">
                  <div>
                    <p className="text-[10px] font-bold uppercase text-[#94A3B8]">
                      Agent
                    </p>
                    <p className="font-bold text-sm text-[#0F172A]">{rec.agentName}</p>
                    {rec.agentCode && (
                      <p className="text-xs font-mono text-[#64748B]">{rec.agentCode}</p>
                    )}
                  </div>
                  <div>
                    <p className="text-[10px] font-bold uppercase text-[#94A3B8]">
                      Booking Reference
                    </p>
                    <p className="font-mono font-bold text-sm text-[#1C1F66]">
                      {rec.bookingReference}
                    </p>
                    <p className="text-xs text-[#64748B] truncate">
                      {rec.packageOrService || "—"}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] font-bold uppercase text-[#94A3B8]">
                      Customer / Passenger
                    </p>
                    <p className="font-semibold text-sm text-[#0F172A]">
                      {rec.customerName || "—"}
                    </p>
                    <p className="text-xs text-[#64748B]">
                      Recorded {fmtDate(rec.earnedAt)}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] font-bold uppercase text-[#94A3B8]">
                      Original Booking Amt
                    </p>
                    <p className="font-bold text-sm text-[#0F172A]">
                      {fmtNaira(rec.bookingAmount)}
                    </p>
                  </div>
                </div>

                {/* Financial breakdown bar */}
                <div className="pt-2 border-t border-[#E2E8F0] space-y-2">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
                    <div className="rounded-xl bg-white border border-[#E2E8F0] p-2.5">
                      <p className="text-[10px] font-bold uppercase text-[#94A3B8]">
                        Commission Recorded
                      </p>
                      <p className="font-black text-base text-[#1C1F66]">
                        {fmtNaira(rec.commissionAmount)}
                      </p>
                    </div>
                    <div className="rounded-xl bg-emerald-50/70 border border-emerald-200 p-2.5">
                      <p className="text-[10px] font-bold uppercase text-emerald-700">
                        Amount Paid
                      </p>
                      <p className="font-black text-base text-emerald-700">
                        {fmtNaira(rec.amountPaid)}
                      </p>
                    </div>
                    <div className="rounded-xl bg-amber-50/70 border border-amber-200 p-2.5">
                      <p className="text-[10px] font-bold uppercase text-amber-700">
                        Pending Verif.
                      </p>
                      <p className="font-black text-base text-amber-700">
                        {fmtNaira(rec.pendingVerificationAmount)}
                      </p>
                    </div>
                    <div className="rounded-xl bg-rose-50/70 border border-rose-200 p-2.5">
                      <p className="text-[10px] font-bold uppercase text-rose-700">
                        Outstanding
                      </p>
                      <p className="font-black text-base text-rose-700">
                        {fmtNaira(rec.outstandingBalance)}
                      </p>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <div className="flex justify-between text-xs">
                      <span className="text-[#64748B] font-semibold">
                        Settlement Progress
                      </span>
                      <span className="font-black text-[#1C1F66]">{pct}%</span>
                    </div>
                    <div className="h-2 rounded-full bg-[#E2E8F0] overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all"
                        style={{
                          width: `${pct}%`,
                          background: pct >= 100 ? "#059669" : "#2D3199",
                        }}
                      />
                    </div>
                  </div>
                </div>

                {rec.notes && (
                  <p className="text-xs text-[#475569] bg-white rounded-lg p-2.5 border border-[#E2E8F0]">
                    <strong>Notes:</strong> {rec.notes}
                  </p>
                )}
                {rec.cancelledReason && (
                  <p className="text-xs text-red-700 bg-red-50 rounded-lg p-2.5 border border-red-200">
                    <strong>Cancellation Reason:</strong> {rec.cancelledReason}
                  </p>
                )}
              </div>

              {/* Related Payment Transactions */}
              <div className="space-y-2">
                <h3 className="text-xs font-black uppercase tracking-wider text-[#1C1F66] flex items-center gap-1.5">
                  <Receipt className="w-4 h-4 text-[#2D3199]" />
                  Related Payment Transactions ({data.payments.length})
                </h3>
                {data.payments.length === 0 ? (
                  <p className="text-xs text-[#94A3B8] py-4 text-center border border-dashed border-[#E2E8F0] rounded-xl">
                    No payments recorded against this commission yet.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {data.payments.map((p) => (
                      <div
                        key={p.id}
                        className="rounded-xl border border-[#E2E8F0] p-3 bg-white space-y-1.5 text-xs"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-mono font-bold text-[#1C1F66]">
                              {p.paymentNumber}
                            </span>
                            <CommissionPaymentStatusBadge status={p.status} />
                            <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold">
                              {methodLabel(p.paymentMethod, p.paymentMethodLabel)}
                            </span>
                            {p.reconciled && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-teal-50 text-teal-700 border border-teal-200 font-semibold">
                                <ShieldCheck className="w-3 h-3" /> Reconciled
                              </span>
                            )}
                          </div>
                          <span className="font-black text-sm text-[#1C1F66]">
                            {fmtNaira(p.allocatedAmount ?? p.totalAmount)}
                          </span>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-1 text-[#64748B]">
                          <span>Date: {fmtDateTime(p.paymentDate)}</span>
                          <span>
                            Ref: {p.transactionReference || p.cashVoucherNumber || "—"}
                          </span>
                          <span>Processed by: {p.processedByName || "—"}</span>
                          {p.authorizedByName && (
                            <span>Authorized by: {p.authorizedByName}</span>
                          )}
                          {p.confirmedByName && (
                            <span>Confirmed by: {p.confirmedByName}</span>
                          )}
                          {p.cashRecipientName && (
                            <span>Cash recipient: {p.cashRecipientName}</span>
                          )}
                        </div>
                        {p.description && (
                          <p className="text-[#475569]">Note: {p.description}</p>
                        )}
                        {p.evidenceUrl && (
                          <a
                            href={p.evidenceUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-[#2D3199] font-semibold hover:underline"
                          >
                            <ExternalLink className="w-3 h-3" />
                            View Payment Receipt / Evidence
                          </a>
                        )}
                        {p.cancellationReason && (
                          <p className="text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-1.5">
                            <strong>
                              {p.status === "reversed" ? "Reversed" : "Cancelled"} by{" "}
                              {p.cancelledByName || "Staff"}:
                            </strong>{" "}
                            {p.cancellationReason} ({fmtDateTime(p.cancelledAt)})
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Audit Trail */}
              <div className="space-y-2">
                <h3 className="text-xs font-black uppercase tracking-wider text-[#1C1F66] flex items-center gap-1.5">
                  <History className="w-4 h-4 text-[#2D3199]" />
                  Audit Trail ({data.auditLogs.length})
                </h3>
                {data.auditLogs.length === 0 ? (
                  <p className="text-xs text-[#94A3B8] py-3 text-center">
                    No audit events logged yet.
                  </p>
                ) : (
                  <div className="divide-y divide-[#F1F5F9] rounded-xl border border-[#E2E8F0] bg-white">
                    {data.auditLogs.map((log) => (
                      <div
                        key={log.id}
                        className="p-2.5 flex items-start justify-between gap-3 text-xs"
                      >
                        <div className="space-y-0.5">
                          <span className="font-bold text-[#1C1F66] capitalize">
                            {log.action.replace(/_/g, " ")}
                          </span>
                          <p className="text-[#64748B] flex items-center gap-1">
                            <User className="w-3 h-3" />
                            {log.actorName} ({log.actorRole.replace(/_/g, " ")})
                          </p>
                          {typeof log.details?.discountEvidence === "string" && (
                            <p className="text-xs break-words">Discount review · {log.details.discountEvidence}</p>
                          )}
                          {typeof log.details?.reason === "string" && (
                            <p className="text-red-700">
                              Reason: {log.details.reason}
                            </p>
                          )}
                        </div>
                        <span className="text-[11px] text-[#94A3B8] shrink-0">
                          {fmtDateTime(log.createdAt)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </RecordPanel>
    </Dialog>
  );
}
