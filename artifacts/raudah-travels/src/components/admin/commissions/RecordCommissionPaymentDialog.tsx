import { useEffect, useMemo, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { uploadFile } from "@/lib/upload";
import {
  commissionApi,
  fmtNaira,
  type CommissionPaymentItem,
  type CommissionPaymentSettings,
  type CommissionRecordItem,
} from "@/lib/commissionPayments";
import {
  Banknote,
  Building2,
  CheckCircle2,
  Loader2,
  ShieldAlert,
  Upload,
  FileText,
  X,
} from "lucide-react";

interface StaffOption {
  id: string;
  fullName: string;
  role: string;
}

interface RecordCommissionPaymentDialogProps {
  open: boolean;
  onClose: () => void;
  records: CommissionRecordItem[];
  settings: CommissionPaymentSettings;
  staffOptions: StaffOption[];
  actorName: string;
  onSuccess: () => void;
}

function toLocalDateTimeInputValue(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function RecordCommissionPaymentDialog({
  open,
  onClose,
  records,
  settings,
  staffOptions,
  actorName,
  onSuccess,
}: RecordCommissionPaymentDialogProps) {
  const { toast } = useToast();

  const [allocAmounts, setAllocAmounts] = useState<Record<string, string>>({});
  const [paymentMethod, setPaymentMethod] = useState("bank_transfer");
  const [customMethodLabel, setCustomMethodLabel] = useState("");
  const [paymentDate, setPaymentDate] = useState(() =>
    toLocalDateTimeInputValue(),
  );
  const [transactionReference, setTransactionReference] = useState("");
  const [bankName, setBankName] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [cashRecipientName, setCashRecipientName] = useState("");
  const [cashVoucherNumber, setCashVoucherNumber] = useState("");
  const [authorizedBy, setAuthorizedBy] = useState("self");
  const [discountEvidence, setDiscountEvidence] = useState("");
  const needsReview = records.some(record => record.possibleDiscount);
  const [description, setDescription] = useState("");
  const [evidenceUrl, setEvidenceUrl] = useState("");
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const busy = useRef(false);

  useEffect(() => {
    if (open && records.length > 0) {
      const initial: Record<string, string> = {};
      for (const r of records) {
        initial[r.id] = String(r.availableToPay);
      }
      setAllocAmounts(initial);
      setPaymentMethod("bank_transfer");
      setCustomMethodLabel("");
      setPaymentDate(toLocalDateTimeInputValue());
      setTransactionReference("");
      setBankName("");
      setAccountNumber("");
      setCashRecipientName(records[0]?.agentContact || records[0]?.agentName || "");
      setCashVoucherNumber("");
      setAuthorizedBy("self");
      setDiscountEvidence("");
      setDescription("");
      setEvidenceUrl("");
      setIdempotencyKey(
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : `cpay-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      );
    }
  }, [open, records]);

  const activeCustomMethods = useMemo(
    () => (settings.customPaymentMethods || []).filter((m) => m.active),
    [settings.customPaymentMethods],
  );

  const selectedMethodRequiresRef = useMemo(() => {
    if (paymentMethod === "bank_transfer") return true;
    const match = activeCustomMethods.find((m) => m.key === paymentMethod);
    return Boolean(match?.requiresReference);
  }, [paymentMethod, activeCustomMethods]);

  const totalBeingPaid = useMemo(() => {
    return records.reduce((sum, r) => {
      const val = Number(allocAmounts[r.id] || 0);
      return sum + (Number.isFinite(val) && val > 0 ? val : 0);
    }, 0);
  }, [records, allocAmounts]);

  const willRequireApproval =
    settings.approvalWorkflowEnabled &&
    totalBeingPaid >= settings.approvalThresholdAmount;

  const agentName = records[0]?.agentName || "Agent";
  const agentId = records[0]?.agentId || "";

  const handleEvidenceUpload = async (file: File | null) => {
    if (!file || busy.current) return;
    busy.current = true;
    setUploading(true);
    try {
      const url = await uploadFile(file, "receipts");
      setEvidenceUrl(url);
      toast({ title: "Payment evidence uploaded" });
    } catch (err: any) {
      toast({
        title: "Upload failed",
        description: err.message || "Could not upload receipt",
        variant: "destructive",
      });
    } finally {
      busy.current = false;
      setUploading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy.current || !idempotencyKey || !agentId || records.length === 0) return;

    const allocations: { commissionRecordId: string; amount: number }[] = [];
    for (const r of records) {
      const amt = Number(allocAmounts[r.id]);
      if (!Number.isFinite(amt) || amt <= 0) {
        toast({
          title: "Invalid amount",
          description: `Enter a valid positive amount for ${r.commissionReference}`,
          variant: "destructive",
        });
        return;
      }
      if (amt > r.availableToPay + 0.001) {
        toast({
          title: "Overpayment prevented",
          description: `Amount for ${r.commissionReference} cannot exceed remaining balance (${fmtNaira(r.availableToPay)}).`,
          variant: "destructive",
        });
        return;
      }
      allocations.push({ commissionRecordId: r.id, amount: amt });
    }

    if (selectedMethodRequiresRef && !transactionReference.trim()) {
      toast({
        title: "Transaction reference required",
        description: "Please enter the bank transfer / transaction reference.",
        variant: "destructive",
      });
      return;
    }

    if (paymentMethod === "other" && !customMethodLabel.trim()) {
      toast({
        title: "Payment method description required",
        description: "Specify the custom payment method name.",
        variant: "destructive",
      });
      return;
    }

    const parsedDate = new Date(paymentDate);
    if (!Number.isFinite(parsedDate.getTime()) || parsedDate.getTime() > Date.now()) {
      toast({
        title: "Invalid payment date",
        description: "Enter the date and time the payout already happened.",
        variant: "destructive",
      });
      return;
    }

    busy.current = true;
    setSubmitting(true);
    try {
      const result = await commissionApi<{
        payment: CommissionPaymentItem;
        idempotentReplay: boolean;
      }>("/api/admin/commission-payments/payments", {
        method: "POST",
        body: JSON.stringify({
          agentId,
          allocations,
          paymentMethod,
          paymentMethodLabel:
            paymentMethod === "other" ? customMethodLabel.trim() : undefined,
          paymentDate: parsedDate.toISOString(),
          transactionReference: transactionReference.trim() || undefined,
          discountEvidence: needsReview ? discountEvidence.trim() : undefined,
          description: description.trim() || undefined,
          evidenceUrl: evidenceUrl || undefined,
          bankName:
            paymentMethod === "bank_transfer" ? bankName.trim() || undefined : undefined,
          accountNumber:
            paymentMethod === "bank_transfer"
              ? accountNumber.trim() || undefined
              : undefined,
          cashRecipientName:
            paymentMethod === "cash" ? cashRecipientName.trim() || undefined : undefined,
          cashVoucherNumber:
            paymentMethod === "cash" ? cashVoucherNumber.trim() || undefined : undefined,
          authorizedBy:
            !willRequireApproval && authorizedBy !== "self"
              ? authorizedBy
              : undefined,
          idempotencyKey,
        }),
      });

      const { payment } = result;
      let title = "Payout record saved";
      if (result.idempotentReplay) title = "Existing payout record found";
      if (payment.status === "pending_verification") title = "Payout awaiting verification";
      toast({
        title,
        description: `${payment.paymentNumber} · ${fmtNaira(payment.totalAmount)} · ${agentName}`,
      });
      onSuccess();
      onClose();
    } catch (err: any) {
      toast({
        title: "Payment could not be recorded",
        description: err.message || "Unexpected error",
        variant: "destructive",
      });
    } finally {
      busy.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && !busy.current && onClose()}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="font-black text-[#1C1F66] flex items-center gap-2">
            <Banknote className="w-5 h-5 text-[#FF3B00]" />
            Record an existing payout
          </DialogTitle>
          <DialogDescription>
            Enter the amount already paid to{" "}
            <span className="font-bold text-[#1C1F66]">{agentName}</span> and
            the original payment date. This form updates the commission ledger
            only.
          </DialogDescription>
        </DialogHeader>

        {willRequireApproval && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 flex items-start gap-2.5 text-xs text-amber-900">
            <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-bold">Approval Workflow Active</p>
              <p className="text-amber-800 mt-0.5">
                This payment will be saved as{" "}
                <strong>Pending Verification</strong> until an authorized Finance
                Manager or Admin approves it
                {settings.requireDualApproval
                  ? " (dual approval: another staff member must approve)."
                  : "."}
              </p>
            </div>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Allocations list */}
          <div className="space-y-2">
            <Label className="text-xs font-bold uppercase tracking-wider text-[#64748B]">
              Commission Record{records.length > 1 ? "s" : ""} & Allocation
            </Label>
            <div className="rounded-xl border border-[#E2E8F0] divide-y divide-[#F1F5F9] bg-[#F8FAFC]">
              {records.map((rec) => (
                <div
                  key={rec.id}
                  className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono text-xs font-bold text-[#1C1F66]">
                        {rec.commissionReference}
                      </span>
                      <span className="text-xs text-[#64748B]">
                        Booking: {rec.bookingReference}
                      </span>
                    </div>
                    <p className="text-xs text-[#64748B] mt-0.5">
                      Recorded: <strong>{fmtNaira(rec.commissionAmount)}</strong> ·
                      Paid: {fmtNaira(rec.amountPaid)} · Remaining payable:{" "}
                      <strong className="text-emerald-700">
                        {fmtNaira(rec.availableToPay)}
                      </strong>
                    </p>
                    {rec.possibleDiscount && <p className="mt-2 text-xs font-semibold text-amber-800">
                      The booking price plus commission matches the current package price. Check whether the agent already received a discount before paying.
                    </p>}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <div className="w-36">
                      <Input
                        type="number"
                        step="0.01"
                        min="0.01"
                        max={rec.availableToPay}
                        value={allocAmounts[rec.id] ?? ""}
                        onChange={(e) =>
                          setAllocAmounts((prev) => ({
                            ...prev,
                            [rec.id]: e.target.value,
                          }))
                        }
                        className="bg-white font-bold text-right"
                        required
                      />
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="text-xs h-9"
                      onClick={() =>
                        setAllocAmounts((prev) => ({
                          ...prev,
                          [rec.id]: String(rec.availableToPay),
                        }))
                      }
                    >
                      Full
                    </Button>
                  </div>
                </div>
              ))}
            </div>
            <div className="flex items-center justify-between px-3 py-2 rounded-xl bg-[#EEF0FF] border border-[#C7CCF5]">
              <span className="text-xs font-bold text-[#2D3199] uppercase tracking-wider">
                Total Payment Amount
              </span>
              <span className="text-lg font-black text-[#1C1F66] tabular-nums">
                {fmtNaira(totalBeingPaid)}
              </span>
            </div>
          </div>

          {/* Method & Date */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label className="text-xs font-bold text-[#334155]">
                Payment Method <span className="text-red-500">*</span>
              </Label>
              <Select value={paymentMethod} onValueChange={setPaymentMethod}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="bank_transfer">Bank Transfer</SelectItem>
                  <SelectItem value="cash">Cash Payment</SelectItem>
                  {activeCustomMethods.map((m) => (
                    <SelectItem key={m.key} value={m.key}>
                      {m.label}
                    </SelectItem>
                  ))}
                  <SelectItem value="other">Other (Specify)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-bold text-[#334155]">
                Payment Date & Time <span className="text-red-500">*</span>
              </Label>
              <Input
                type="datetime-local"
                value={paymentDate}
                max={toLocalDateTimeInputValue()}
                onChange={(e) => setPaymentDate(e.target.value)}
                required
              />
            </div>
          </div>

          {paymentMethod === "other" && (
            <div className="space-y-1.5">
              <Label className="text-xs font-bold text-[#334155]">
                Specify Payment Method <span className="text-red-500">*</span>
              </Label>
              <Input
                value={customMethodLabel}
                onChange={(e) => setCustomMethodLabel(e.target.value)}
                placeholder="e.g., POS Terminal, Certified Bank Draft"
                required
              />
            </div>
          )}

          {/* Bank Transfer specific fields */}
          {paymentMethod === "bank_transfer" && (
            <div className="rounded-xl border border-blue-100 bg-blue-50/40 p-3 space-y-3">
              <p className="text-xs font-bold text-blue-900 flex items-center gap-1.5">
                <Building2 className="w-3.5 h-3.5" /> Bank Transfer Details
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs text-[#334155]">
                    Transaction Reference <span className="text-red-500">*</span>
                  </Label>
                  <Input
                    value={transactionReference}
                    onChange={(e) => setTransactionReference(e.target.value)}
                    placeholder="NIP / FT / TRF-123456"
                    className="bg-white"
                    required
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs text-[#334155]">Bank Name</Label>
                  <Input
                    value={bankName}
                    onChange={(e) => setBankName(e.target.value)}
                    placeholder="e.g., GTBank, Zenith"
                    className="bg-white"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs text-[#334155]">Account Number</Label>
                  <Input
                    value={accountNumber}
                    onChange={(e) => setAccountNumber(e.target.value)}
                    placeholder="0123456789"
                    className="bg-white"
                  />
                </div>
              </div>
            </div>
          )}

          {/* Cash specific fields */}
          {paymentMethod === "cash" && (
            <div className="rounded-xl border border-emerald-100 bg-emerald-50/40 p-3 space-y-3">
              <p className="text-xs font-bold text-emerald-900 flex items-center gap-1.5">
                <Banknote className="w-3.5 h-3.5" /> Cash Disbursement Details
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs text-[#334155]">
                    Cash Collected By (Recipient)
                  </Label>
                  <Input
                    value={cashRecipientName}
                    onChange={(e) => setCashRecipientName(e.target.value)}
                    placeholder="Name of agent / representative"
                    className="bg-white"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs text-[#334155]">
                    Cash Voucher / Receipt Ref <span className="text-red-500">*</span>
                  </Label>
                  <Input
                    value={cashVoucherNumber}
                    onChange={(e) => setCashVoucherNumber(e.target.value)}
                    placeholder="CV-2026-001"
                    className="bg-white"
                    required
                  />
                </div>
              </div>
            </div>
          )}

          {/* Non-bank / non-cash reference */}
          {paymentMethod !== "bank_transfer" && paymentMethod !== "cash" && (
            <div className="space-y-1.5">
              <Label className="text-xs font-bold text-[#334155]">
                Payment Reference{" "}
                {selectedMethodRequiresRef && <span className="text-red-500">*</span>}
              </Label>
              <Input
                value={transactionReference}
                onChange={(e) => setTransactionReference(e.target.value)}
                placeholder="Transaction / cheque / voucher reference"
                required={selectedMethodRequiresRef}
              />
            </div>
          )}

          {/* Staff attribution */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label className="text-xs font-bold text-[#334155]">
                Processed By (Staff Responsible)
              </Label>
              <Input value={actorName} disabled className="bg-[#F8FAFC] font-medium" />
            </div>
            {!willRequireApproval && (
              <div className="space-y-1.5">
                <Label className="text-xs font-bold text-[#334155]">
                  Authorized By (Optional)
                </Label>
                <Select value={authorizedBy} onValueChange={setAuthorizedBy}>
                  <SelectTrigger>
                    <SelectValue placeholder="Self (Current User)" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="self">Self ({actorName})</SelectItem>
                    {staffOptions.map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        {s.fullName} ({s.role.replace(/_/g, " ")})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>

          {/* Evidence upload */}
          <div className="space-y-1.5">
            <Label className="text-xs font-bold text-[#334155]">
              Supporting Payment Evidence / Receipt (Optional)
            </Label>
            {evidenceUrl ? (
              <div className="flex items-center justify-between p-2.5 rounded-xl border border-emerald-200 bg-emerald-50 text-xs">
                <a
                  href={evidenceUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="flex items-center gap-2 font-semibold text-emerald-800 hover:underline truncate"
                >
                  <FileText className="w-4 h-4 shrink-0" />
                  Evidence uploaded — click to view
                </a>
                <button
                  type="button"
                  onClick={() => setEvidenceUrl("")}
                  className="text-slate-500 hover:text-red-600 p-1"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            ) : (
              <label className="flex items-center justify-center gap-2 p-3 border border-dashed border-[#CBD5E1] rounded-xl text-xs font-semibold text-[#64748B] hover:border-[#2D3199] hover:text-[#2D3199] cursor-pointer transition-colors">
                {uploading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Uploading evidence…
                  </>
                ) : (
                  <>
                    <Upload className="w-4 h-4" />
                    Upload Bank Slip, Transfer Receipt, or Cash Voucher (JPG, PNG, PDF)
                  </>
                )}
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp,application/pdf"
                  className="hidden"
                  disabled={uploading}
                  onChange={(e) => handleEvidenceUpload(e.target.files?.[0] || null)}
                />
              </label>
            )}
          </div>

          {needsReview && <div className="space-y-2 rounded-xl bg-amber-50 p-3 text-sm text-amber-950">
            <Label htmlFor="discount-evidence" className="font-bold">Agent discount review *</Label>
            <p>Check the original agreement for each flagged booking. Continue only if the agent did not already receive this commission as a discount.</p>
            <Input id="discount-evidence" className="bg-white" value={discountEvidence} required minLength={4} maxLength={100}
              onChange={e => setDiscountEvidence(e.target.value)}
              placeholder="Internal evidence reference, e.g. FIN-2041" />
            <p className="text-xs">Use a document or review reference only. Your name and the reference will be recorded in the audit trail.</p>
          </div>}

          {/* Notes */}
          <div className="space-y-1.5">
            <Label className="text-xs font-bold text-[#334155]">
              Payment Description / Notes
            </Label>
            <Textarea
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional payment narration or remarks…"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-[#F1F5F9]">
            <Button
              type="button"
              variant="outline"
              onClick={() => !busy.current && onClose()}
              disabled={submitting || uploading}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={submitting || uploading || totalBeingPaid <= 0 || (needsReview && discountEvidence.trim().length < 4)}
              className="bg-[#2D3199] hover:bg-[#1C1F66] text-white"
            >
              {submitting ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              ) : (
                <CheckCircle2 className="w-4 h-4 mr-2" />
              )}
              {willRequireApproval
                ? `Submit for Approval (${fmtNaira(totalBeingPaid)})`
                : `Record payout (${fmtNaira(totalBeingPaid)})`}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
