import { useEffect, useState } from "react";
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
import {
  commissionApi,
  type AgentCommissionSummary,
} from "@/lib/commissionPayments";
import { Calculator, FileSpreadsheet, Loader2, Plus } from "lucide-react";

interface OfflineCommissionDialogProps {
  open: boolean;
  onClose: () => void;
  agents: AgentCommissionSummary[];
  onSuccess: () => void;
}

function localTodayStr(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function OfflineCommissionDialog({
  open,
  onClose,
  agents,
  onSuccess,
}: OfflineCommissionDialogProps) {
  const { toast } = useToast();
  const [agentId, setAgentId] = useState("");
  const [bookingReference, setBookingReference] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [packageOrService, setPackageOrService] = useState("");
  const [bookingAmount, setBookingAmount] = useState("");
  const [commissionAmount, setCommissionAmount] = useState("");
  const [earnedAt, setEarnedAt] = useState(() => localTodayStr());
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setAgentId("");
      setBookingReference("");
      setCustomerName("");
      setPackageOrService("");
      setBookingAmount("");
      setCommissionAmount("");
      setEarnedAt(localTodayStr());
      setNotes("");
    }
  }, [open]);

  const selectedAgent = agents.find((a) => a.agentId === agentId);

  const applyAgentDefaultRate = () => {
    if (!selectedAgent || !selectedAgent.commissionRate) return;
    const base = Number(bookingAmount || 0);
    if (selectedAgent.commissionType === "percentage") {
      if (base <= 0) {
        toast({
          title: "Enter booking amount first",
          description: "Booking amount is needed to compute percentage commission.",
          variant: "destructive",
        });
        return;
      }
      const computed = Math.round(base * (selectedAgent.commissionRate / 100) * 100) / 100;
      setCommissionAmount(String(computed));
    } else {
      setCommissionAmount(String(selectedAgent.commissionRate));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!agentId) {
      toast({ title: "Select an agent", variant: "destructive" });
      return;
    }

    setSubmitting(true);
    try {
      await commissionApi("/api/admin/commission-payments/records/offline", {
        method: "POST",
        body: JSON.stringify({
          agentId,
          bookingReference: bookingReference.trim(),
          customerName: customerName.trim(),
          packageOrService: packageOrService.trim() || "Offline Booking",
          bookingAmount: Number(bookingAmount || 0),
          commissionAmount: Number(commissionAmount),
          earnedAt: earnedAt ? new Date(`${earnedAt}T12:00:00Z`).toISOString() : undefined,
          notes: notes.trim() || undefined,
        }),
      });
      toast({
        title: "Offline commission registered",
        description: `Booking ${bookingReference.trim()} added to the commission ledger.`,
      });
      onSuccess();
      onClose();
    } catch (err: any) {
      toast({
        title: "Could not register offline commission",
        description: err.message || "Unexpected error",
        variant: "destructive",
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="font-black text-[#1C1F66] flex items-center gap-2">
            <FileSpreadsheet className="w-5 h-5 text-purple-600" />
            Register Offline Booking Commission
          </DialogTitle>
          <DialogDescription>
            Record a commission earned from an offline or manually processed
            booking so it can be tracked and paid using the same payment workflow.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <Label className="text-xs font-bold text-[#334155]">
              Agent <span className="text-red-500">*</span>
            </Label>
            <Select value={agentId} onValueChange={setAgentId}>
              <SelectTrigger>
                <SelectValue placeholder="Select an agent…" />
              </SelectTrigger>
              <SelectContent>
                {agents.map((a) => (
                  <SelectItem key={a.agentId} value={a.agentId}>
                    {a.businessName}
                    {a.agentCode ? ` (${a.agentCode})` : ""}
                    {a.commissionRate > 0
                      ? ` · ${a.commissionType === "percentage" ? `${a.commissionRate}%` : `₦${a.commissionRate.toLocaleString()}`}`
                      : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label className="text-xs font-bold text-[#334155]">
                Booking Reference <span className="text-red-500">*</span>
              </Label>
              <Input
                value={bookingReference}
                onChange={(e) => setBookingReference(e.target.value)}
                placeholder="e.g., OFF-2026-0412 or PNR"
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-bold text-[#334155]">
                Commission Earning Date <span className="text-red-500">*</span>
              </Label>
              <Input
                type="date"
                value={earnedAt}
                onChange={(e) => setEarnedAt(e.target.value)}
                required
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label className="text-xs font-bold text-[#334155]">
                Customer / Passenger Name <span className="text-red-500">*</span>
              </Label>
              <Input
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                placeholder="Full passenger name"
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-bold text-[#334155]">
                Service / Package Description
              </Label>
              <Input
                value={packageOrService}
                onChange={(e) => setPackageOrService(e.target.value)}
                placeholder="e.g., Offline Umrah, Ticket LOS-JED"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label className="text-xs font-bold text-[#334155]">
                Original Booking Amount (₦) <span className="text-red-500">*</span>
              </Label>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={bookingAmount}
                onChange={(e) => setBookingAmount(e.target.value)}
                placeholder="0.00"
                required
              />
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label className="text-xs font-bold text-[#334155]">
                  Commission Earned (₦) <span className="text-red-500">*</span>
                </Label>
                {selectedAgent && selectedAgent.commissionRate > 0 && (
                  <button
                    type="button"
                    onClick={applyAgentDefaultRate}
                    className="inline-flex items-center gap-1 text-[10px] font-bold text-[#2D3199] hover:underline"
                  >
                    <Calculator className="w-3 h-3" />
                    Use {selectedAgent.commissionType === "percentage" ? `${selectedAgent.commissionRate}%` : `₦${selectedAgent.commissionRate.toLocaleString()}`}
                  </button>
                )}
              </div>
              <Input
                type="number"
                step="0.01"
                min="0.01"
                value={commissionAmount}
                onChange={(e) => setCommissionAmount(e.target.value)}
                placeholder="0.00"
                required
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs font-bold text-[#334155]">Notes</Label>
            <Textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Offline invoice reference, airline/hotel details, or remarks…"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-[#F1F5F9]">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={submitting}
              className="bg-purple-700 hover:bg-purple-800 text-white"
            >
              {submitting ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
              ) : (
                <Plus className="w-4 h-4 mr-2" />
              )}
              Register Offline Commission
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
