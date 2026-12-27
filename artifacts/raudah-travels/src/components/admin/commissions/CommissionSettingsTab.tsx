import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import {
  commissionApi,
  type CommissionPaymentSettings,
  type CustomPaymentMethodConfig,
} from "@/lib/commissionPayments";
import { Loader2, Plus, Save, ShieldCheck, Trash2 } from "lucide-react";

interface CommissionSettingsTabProps {
  settings: CommissionPaymentSettings;
  canConfigure: boolean;
  onUpdated: () => void;
}

export function CommissionSettingsTab({
  settings,
  canConfigure,
  onUpdated,
}: CommissionSettingsTabProps) {
  const { toast } = useToast();
  const [form, setForm] = useState<CommissionPaymentSettings>(settings);
  const [newMethodLabel, setNewMethodLabel] = useState("");
  const [newMethodRequiresRef, setNewMethodRequiresRef] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setForm(settings);
  }, [settings]);

  const addCustomMethod = () => {
    const label = newMethodLabel.trim();
    if (!label) return;
    const key = label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "");
    if (!key || ["bank_transfer", "cash", "other"].includes(key)) {
      toast({
        title: "Reserved method name",
        description: "Choose a distinct custom payment method name.",
        variant: "destructive",
      });
      return;
    }
    if (form.customPaymentMethods.some((m) => m.key === key)) {
      toast({ title: "Payment method already exists", variant: "destructive" });
      return;
    }
    const nextMethod: CustomPaymentMethodConfig = {
      key,
      label,
      requiresReference: newMethodRequiresRef,
      active: true,
    };
    setForm((f) => ({
      ...f,
      customPaymentMethods: [...f.customPaymentMethods, nextMethod],
    }));
    setNewMethodLabel("");
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await commissionApi("/api/admin/commission-payments/settings", {
        method: "PUT",
        body: JSON.stringify(form),
      });
      toast({ title: "Commission workflow settings saved" });
      onUpdated();
    } catch (err: any) {
      toast({
        title: "Could not save settings",
        description: err.message,
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="grid min-w-0 gap-5 2xl:grid-cols-2">
      {/* Approval Workflow Card */}
      <div className="bg-white rounded-2xl border border-[#E2E8F0] p-6 shadow-sm space-y-5">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="font-black text-[#1C1F66] text-base flex items-center gap-2">
              <ShieldCheck className="w-5 h-5 text-[#2D3199]" />
              Payment Approval Workflow & Controls
            </h3>
            <p className="text-xs text-[#64748B] mt-1">
              Configure maker-checker verification before commission disbursements
              are finalized.
            </p>
          </div>
        </div>

        <div className="space-y-4">
          <div className="flex items-center justify-between p-4 rounded-xl bg-[#F8FAFC] border border-[#E2E8F0]">
            <div>
              <p className="font-bold text-sm text-[#0F172A]">
                Enable Payment Approval Workflow
              </p>
              <p className="text-xs text-[#64748B]">
                When enabled, recorded commission payments enter{" "}
                <strong>Pending Verification</strong> until approved by a Finance
                Manager or Admin.
              </p>
            </div>
            <Switch
              disabled={!canConfigure}
              checked={form.approvalWorkflowEnabled}
              onCheckedChange={(v) =>
                setForm((f) => ({ ...f, approvalWorkflowEnabled: v }))
              }
            />
          </div>

          <div className="flex items-center justify-between p-4 rounded-xl bg-[#F8FAFC] border border-[#E2E8F0]">
            <div>
              <p className="font-bold text-sm text-[#0F172A]">
                Enforce Dual Approval (Maker-Checker)
              </p>
              <p className="text-xs text-[#64748B]">
                Prevents the staff member who initiated a payment from approving
                the same payment.
              </p>
            </div>
            <Switch
              disabled={!canConfigure || !form.approvalWorkflowEnabled}
              checked={form.requireDualApproval}
              onCheckedChange={(v) =>
                setForm((f) => ({ ...f, requireDualApproval: v }))
              }
            />
          </div>

          <div className="p-4 rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] space-y-2">
            <Label className="text-xs font-bold text-[#0F172A]">
              Approval Threshold Amount (₦)
            </Label>
            <p className="text-xs text-[#64748B]">
              Set to <strong>0</strong> to require approval on all commission
              payments, or enter a threshold (e.g., ₦50,000) so only payouts at or
              above that amount require approval.
            </p>
            <Input
              type="number"
              min="0"
              step="100"
              disabled={!canConfigure || !form.approvalWorkflowEnabled}
              value={form.approvalThresholdAmount}
              onChange={(e) =>
                setForm((f) => ({
                  ...f,
                  approvalThresholdAmount: Math.max(0, Number(e.target.value) || 0),
                }))
              }
              className="max-w-xs bg-white"
            />
          </div>

          <div className="flex items-center justify-between p-4 rounded-xl bg-[#F8FAFC] border border-[#E2E8F0]">
            <div>
              <p className="font-bold text-sm text-[#0F172A]">
                Agent Portal Read-Only Commission Statements
              </p>
              <p className="text-xs text-[#64748B]">
                Allows active agents to view their own commission balances, payment
                statuses, and download PDF statements.
              </p>
            </div>
            <Switch
              disabled={!canConfigure}
              checked={form.allowAgentPortalStatements}
              onCheckedChange={(v) =>
                setForm((f) => ({ ...f, allowAgentPortalStatements: v }))
              }
            />
          </div>
        </div>
      </div>

      {/* Configurable Payment Methods */}
      <div className="bg-white rounded-2xl border border-[#E2E8F0] p-6 shadow-sm space-y-4">
        <div>
          <h3 className="font-black text-[#1C1F66] text-base">
            Supported Payment Methods
          </h3>
          <p className="text-xs text-[#64748B] mt-1">
            <strong>Bank Transfer</strong> and <strong>Cash Payment</strong> are
            built-in. Configure additional payout methods below.
          </p>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between p-3 rounded-xl bg-blue-50/60 border border-blue-200 text-xs">
            <div>
              <span className="font-bold text-[#1C1F66]">Bank Transfer</span>
              <span className="ml-2 text-[#64748B]">
                Built-in · Transaction reference required
              </span>
            </div>
            <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-bold">
              Active
            </span>
          </div>
          <div className="flex items-center justify-between p-3 rounded-xl bg-emerald-50/60 border border-emerald-200 text-xs">
            <div>
              <span className="font-bold text-[#1C1F66]">Cash Payment</span>
              <span className="ml-2 text-[#64748B]">
                Built-in · Records recipient & staff responsible
              </span>
            </div>
            <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-bold">
              Active
            </span>
          </div>

          {form.customPaymentMethods.map((m, idx) => (
            <div
              key={m.key}
              className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] text-xs"
            >
              <div>
                <span className="font-bold text-[#0F172A]">{m.label}</span>
                <span className="ml-2 font-mono text-[10px] text-[#94A3B8]">
                  ({m.key})
                </span>
                <span className="ml-2 text-[#64748B]">
                  · {m.requiresReference ? "Reference required" : "Reference optional"}
                </span>
              </div>
              <div className="flex items-center gap-3">
                <div className="flex items-center gap-1.5">
                  <span className="text-[#64748B]">Active</span>
                  <Switch
                    disabled={!canConfigure}
                    checked={m.active}
                    onCheckedChange={(v) =>
                      setForm((f) => ({
                        ...f,
                        customPaymentMethods: f.customPaymentMethods.map((item, i) =>
                          i === idx ? { ...item, active: v } : item,
                        ),
                      }))
                    }
                  />
                </div>
                {canConfigure && (
                  <button
                    type="button"
                    onClick={() =>
                      setForm((f) => ({
                        ...f,
                        customPaymentMethods: f.customPaymentMethods.filter(
                          (_, i) => i !== idx,
                        ),
                      }))
                    }
                    className="text-slate-400 hover:text-red-600 p-1"
                    title="Remove custom method"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>

        {canConfigure && (
          <div className="flex flex-wrap items-end gap-2 pt-2 border-t border-[#F1F5F9]">
            <div className="flex-1 min-w-[180px] space-y-1">
              <Label className="text-xs font-bold">Add Custom Method</Label>
              <Input
                value={newMethodLabel}
                onChange={(e) => setNewMethodLabel(e.target.value)}
                placeholder="e.g., Corporate Cheque, Mobile Money"
              />
            </div>
            <label className="flex items-center gap-2 text-xs font-semibold text-[#334155] pb-2.5 px-2">
              <Switch
                checked={newMethodRequiresRef}
                onCheckedChange={setNewMethodRequiresRef}
              />
              Require Ref #
            </label>
            <Button
              type="button"
              variant="outline"
              onClick={addCustomMethod}
              className="rounded-xl"
            >
              <Plus className="w-4 h-4 mr-1" /> Add
            </Button>
          </div>
        )}
      </div>

      {canConfigure && (
        <div className="flex justify-end 2xl:col-span-2">
          <Button
            onClick={handleSave}
            disabled={saving}
            className="bg-[#2D3199] hover:bg-[#1C1F66] text-white rounded-xl"
          >
            {saving ? (
              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
            ) : (
              <Save className="w-4 h-4 mr-2" />
            )}
            Save Workflow Settings
          </Button>
        </div>
      )}
    </div>
  );
}
