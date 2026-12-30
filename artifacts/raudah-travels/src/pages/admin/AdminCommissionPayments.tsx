import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useDebounce } from "use-debounce";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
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
  exportCommissionPayments,
  exportCommissionRecords,
  fmtDate,
  fmtDateTime,
  fmtNaira,
  methodLabel,
  type AgentCommissionSummary,
  type CommissionAccessInfo,
  type CommissionAuditLogItem,
  type CommissionDashboardSummary,
  type CommissionPaymentItem,
  type CommissionRecordItem,
} from "@/lib/commissionPayments";
import {
  BookingTypeBadge,
  CommissionPaymentStatusBadge,
  CommissionRecordStatusBadge,
} from "@/components/admin/commissions/CommissionStatusBadge";
import { RecordCommissionPaymentDialog } from "@/components/admin/commissions/RecordCommissionPaymentDialog";
import { OfflineCommissionDialog } from "@/components/admin/commissions/OfflineCommissionDialog";
import { CommissionDetailDialog } from "@/components/admin/commissions/CommissionDetailDialog";
import { AgentStatementView } from "@/components/admin/commissions/AgentStatementView";
import { CommissionReportsTab } from "@/components/admin/commissions/CommissionReportsTab";
import { CommissionSettingsTab } from "@/components/admin/commissions/CommissionSettingsTab";
import {
  AlertCircle,
  Banknote,
  BarChart3,
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  ExternalLink,
  Eye,
  FileSpreadsheet,
  FileText,
  Filter,
  History,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  TrendingUp,
  Users,
  Wallet,
  X,
  XCircle,
} from "lucide-react";

const PAGE_SIZE = 25;

export default function AdminCommissionPayments() {
  const { toast } = useToast();
  const qc = useQueryClient();

  const [activeTab, setActiveTab] = useState("records");
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);

  // Records filters (all 8 required filter dimensions)
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);
  const [search, setSearch] = useState("");
  const [filterAgent, setFilterAgent] = useState("all");
  const [eligibility, setEligibility] = useState("all");
  const [filterStatus, setFilterStatus] = useState("all");
  const [filterBookingType, setFilterBookingType] = useState("all");
  const [filterPaymentMethod, setFilterPaymentMethod] = useState("all");
  const [filterProcessedBy, setFilterProcessedBy] = useState("all");
  const [filterEarnedFrom, setFilterEarnedFrom] = useState("");
  const [filterEarnedTo, setFilterEarnedTo] = useState("");
  const [filterPayFrom, setFilterPayFrom] = useState("");
  const [filterPayTo, setFilterPayTo] = useState("");
  const [recordsPage, setRecordsPage] = useState(1);

  // Payment history filters
  const [paySearch, setPaySearch] = useState("");
  const [payStatus, setPayStatus] = useState("all");
  const [payMethod, setPayMethod] = useState("all");
  const [payAgent, setPayAgent] = useState("all");
  const [payStaff, setPayStaff] = useState("all");
  const [payDateFrom, setPayDateFrom] = useState("");
  const [payDateTo, setPayDateTo] = useState("");
  const [paymentsPage, setPaymentsPage] = useState(1);

  // Agent directory search
  const [agentSearch, setAgentSearch] = useState("");

  // Audit filter
  const [auditAction, setAuditAction] = useState("all");
  const [auditAgent, setAuditAgent] = useState("all");

  const [debouncedSearch] = useDebounce(search, 250);
  const [debouncedPaySearch] = useDebounce(paySearch, 250);

  // Multi-select records for batch payment
  const [selectedRecordIds, setSelectedRecordIds] = useState<string[]>([]);

  // Modals
  const [payModalRecords, setPayModalRecords] = useState<CommissionRecordItem[]>([]);
  const [offlineOpen, setOfflineOpen] = useState(false);
  const [detailRecordId, setDetailRecordId] = useState<string | null>(null);
  const [approveTarget, setApproveTarget] = useState<CommissionPaymentItem | null>(
    null,
  );
  const [approveNotes, setApproveNotes] = useState("");
  const [cancelTarget, setCancelTarget] = useState<CommissionPaymentItem | null>(
    null,
  );
  const [cancelReason, setCancelReason] = useState("");
  const [actionBusy, setActionBusy] = useState(false);

  // Queries
  const accessQuery = useQuery<CommissionAccessInfo>({
    queryKey: ["commission-payments", "access"],
    queryFn: () =>
      commissionApi<CommissionAccessInfo>("/api/admin/commission-payments/access"),
  });

  const dashboardQuery = useQuery<CommissionDashboardSummary>({
    queryKey: ["commission-payments", "dashboard"],
    enabled: !!accessQuery.data?.access.canView,
    queryFn: () =>
      commissionApi<CommissionDashboardSummary>(
        "/api/admin/commission-payments/dashboard",
      ),
  });

  const agentsQuery = useQuery<{ agents: AgentCommissionSummary[] }>({
    queryKey: ["commission-payments", "agents"],
    enabled: !!accessQuery.data?.access.canView,
    queryFn: () => commissionApi("/api/admin/commission-payments/agents"),
  });

  const staffOptionsQuery = useQuery<{
    staff: { id: string; fullName: string; role: string }[];
  }>({
    queryKey: ["commission-payments", "staff-options"],
    enabled: !!accessQuery.data?.access.canView,
    queryFn: () => commissionApi("/api/admin/commission-payments/staff-options"),
  });

  const recordsQuery = useQuery<{
    records: CommissionRecordItem[];
    total: number;
    page: number;
    limit: number;
  }>({
    queryKey: [
      "commission-payments",
      "records",
      debouncedSearch,
      filterAgent,
      eligibility,
      filterStatus,
      filterBookingType,
      filterPaymentMethod,
      filterProcessedBy,
      filterEarnedFrom,
      filterEarnedTo,
      filterPayFrom,
      filterPayTo,
      recordsPage,
    ],
    enabled: !!accessQuery.data?.access.canView,
    queryFn: () => {
      const p = new URLSearchParams({
        page: String(recordsPage),
        limit: String(PAGE_SIZE),
      });
      if (debouncedSearch.trim()) p.set("search", debouncedSearch.trim());
      if (filterAgent !== "all") p.set("agentId", filterAgent);
      if (eligibility !== "all") p.set("eligibility", eligibility);
      if (filterStatus !== "all") p.set("status", filterStatus);
      if (filterBookingType !== "all") p.set("bookingType", filterBookingType);
      if (filterPaymentMethod !== "all")
        p.set("paymentMethod", filterPaymentMethod);
      if (filterProcessedBy !== "all") p.set("processedBy", filterProcessedBy);
      if (filterEarnedFrom) p.set("earnedDateFrom", filterEarnedFrom);
      if (filterEarnedTo) p.set("earnedDateTo", filterEarnedTo);
      if (filterPayFrom) p.set("paymentDateFrom", filterPayFrom);
      if (filterPayTo) p.set("paymentDateTo", filterPayTo);
      return commissionApi(`/api/admin/commission-payments/records?${p}`);
    },
  });

  const paymentsQuery = useQuery<{
    payments: CommissionPaymentItem[];
    total: number;
    page: number;
    limit: number;
  }>({
    queryKey: [
      "commission-payments",
      "payments",
      debouncedPaySearch,
      payStatus,
      payMethod,
      payAgent,
      payStaff,
      payDateFrom,
      payDateTo,
      paymentsPage,
    ],
    enabled: !!accessQuery.data?.access.canView,
    queryFn: () => {
      const p = new URLSearchParams({
        page: String(paymentsPage),
        limit: String(PAGE_SIZE),
      });
      if (debouncedPaySearch.trim()) p.set("search", debouncedPaySearch.trim());
      if (payStatus !== "all") p.set("status", payStatus);
      if (payMethod !== "all") p.set("paymentMethod", payMethod);
      if (payAgent !== "all") p.set("agentId", payAgent);
      if (payStaff !== "all") p.set("processedBy", payStaff);
      if (payDateFrom) p.set("dateFrom", payDateFrom);
      if (payDateTo) p.set("dateTo", payDateTo);
      return commissionApi(`/api/admin/commission-payments/payments?${p}`);
    },
  });

  const auditQuery = useQuery<{
    logs: CommissionAuditLogItem[];
    total: number;
  }>({
    queryKey: ["commission-payments", "audit", auditAction, auditAgent],
    enabled: !!accessQuery.data?.access.canView && activeTab === "audit",
    queryFn: () => {
      const p = new URLSearchParams({ limit: "100" });
      if (auditAction !== "all") p.set("action", auditAction);
      if (auditAgent !== "all") p.set("agentId", auditAgent);
      return commissionApi(`/api/admin/commission-payments/audit-logs?${p}`);
    },
  });

  const refreshAll = () => {
    qc.invalidateQueries({ queryKey: ["commission-payments"] });
  };

  const access = accessQuery.data?.access;
  const settings = accessQuery.data?.settings;
  const actor = accessQuery.data?.actor;
  const summary = dashboardQuery.data;
  const records = recordsQuery.data?.records || [];
  const totalRecords = recordsQuery.data?.total || 0;
  const payments = paymentsQuery.data?.payments || [];
  const totalPayments = paymentsQuery.data?.total || 0;
  const agents = agentsQuery.data?.agents || [];
  const filteredAgents = useMemo(() => {
    const q = agentSearch.trim().toLowerCase();
    if (!q) return agents;
    return agents.filter(
      (a) =>
        a.businessName.toLowerCase().includes(q) ||
        (a.agentCode || "").toLowerCase().includes(q) ||
        (a.contactPerson || "").toLowerCase().includes(q) ||
        (a.email || "").toLowerCase().includes(q),
    );
  }, [agents, agentSearch]);
  const staffOptions = staffOptionsQuery.data?.staff || [];

  const selectedRecords = useMemo(
    () => records.filter((r) => selectedRecordIds.includes(r.id)),
    [records, selectedRecordIds],
  );

  const selectedAgentConflict = useMemo(() => {
    const ids = new Set(selectedRecords.map((r) => r.agentId));
    return ids.size > 1;
  }, [selectedRecords]);

  const toggleSelectRecord = (id: string) => {
    setSelectedRecordIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const resetRecordFilters = () => {
    setSearch("");
    setFilterAgent("all");
    setEligibility("all");
    setFilterStatus("all");
    setFilterBookingType("all");
    setFilterPaymentMethod("all");
    setFilterProcessedBy("all");
    setFilterEarnedFrom("");
    setFilterEarnedTo("");
    setFilterPayFrom("");
    setFilterPayTo("");
    setRecordsPage(1);
    setSelectedRecordIds([]);
  };

  const hasActiveFilters =
    !!search ||
    filterAgent !== "all" ||
    eligibility !== "all" ||
    filterStatus !== "all" ||
    filterBookingType !== "all" ||
    filterPaymentMethod !== "all" ||
    filterProcessedBy !== "all" ||
    !!filterEarnedFrom ||
    !!filterEarnedTo ||
    !!filterPayFrom ||
    !!filterPayTo;

  const handleApprovePayment = async () => {
    if (!approveTarget) return;
    setActionBusy(true);
    try {
      await commissionApi(
        `/api/admin/commission-payments/payments/${approveTarget.id}/approve`,
        {
          method: "POST",
          body: JSON.stringify({ notes: approveNotes.trim() || undefined }),
        },
      );
      toast({
        title: "Commission payment approved",
        description: `${approveTarget.paymentNumber} (${fmtNaira(approveTarget.totalAmount)}) is now completed.`,
      });
      setApproveTarget(null);
      setApproveNotes("");
      refreshAll();
    } catch (err: any) {
      toast({
        title: "Approval failed",
        description: err.message,
        variant: "destructive",
      });
    } finally {
      setActionBusy(false);
    }
  };

  const handleCancelOrReverse = async () => {
    if (!cancelTarget) return;
    if (cancelReason.trim().length < 3) {
      toast({
        title: "Reason required",
        description: "Provide a clear cancellation/reversal reason.",
        variant: "destructive",
      });
      return;
    }
    setActionBusy(true);
    try {
      await commissionApi(
        `/api/admin/commission-payments/payments/${cancelTarget.id}/cancel`,
        {
          method: "POST",
          body: JSON.stringify({
            reason: cancelReason.trim(),
            expectedStatus: cancelTarget.status,
          }),
        },
      );
      const isReversal = cancelTarget.status === "completed";
      toast({
        title: isReversal ? "Payment reversed" : "Payment cancelled",
        description: `${cancelTarget.paymentNumber} has been ${isReversal ? "reversed" : "cancelled"} and commission balances recalculated.`,
      });
      setCancelTarget(null);
      setCancelReason("");
      refreshAll();
    } catch (err: any) {
      toast({
        title: "Action failed",
        description: err.message,
        variant: "destructive",
      });
      refreshAll();
    } finally {
      setActionBusy(false);
    }
  };

  if (accessQuery.isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-14 rounded-2xl" />
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <Skeleton key={i} className="h-28 rounded-2xl" />
          ))}
        </div>
        <Skeleton className="h-80 rounded-2xl" />
      </div>
    );
  }

  if (accessQuery.error || !access?.canView) {
    return (
      <div className="bg-white rounded-2xl border border-red-200 p-10 text-center space-y-2">
        <ShieldCheck className="w-10 h-10 text-red-500 mx-auto" />
        <h2 className="text-lg font-black text-[#1C1F66]">Access Restricted</h2>
        <p className="text-sm text-[#64748B]">
          {(accessQuery.error as Error)?.message ||
            "You do not have permission to view the Commission Payment Management module."}
        </p>
      </div>
    );
  }

  const openAgentStatement = (agentId: string) => {
    setSelectedAgentId(agentId);
    setActiveTab("statements");
  };

  return (
    <div className="space-y-6" data-testid="page-admin-commission-payments">
      {/* Page Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <p className="text-xs font-black uppercase tracking-[0.18em] text-[#2D3199]/60">
              AGENTS & FINANCE
            </p>
            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-[#EEF0FF] text-[#2D3199] border border-[#C7CCF5]">
              {access.roleLabel}
            </span>
          </div>
          <h1 className="text-3xl font-black text-[#1C1F66] tracking-tight">
            Agent Commission Payments
          </h1>
          <p className="text-sm text-[#64748B] mt-1">
            Commissions are recorded at booking. Customer payments and agent payouts are tracked separately.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            className="rounded-xl bg-white"
            onClick={refreshAll}
          >
            <RefreshCw className="w-4 h-4 mr-1.5" />
            Sync & Refresh
          </Button>
          {access.canRecord && (
            <Button
              size="sm"
              variant="outline"
              className="rounded-xl border-purple-200 bg-purple-50 text-purple-800 hover:bg-purple-100"
              onClick={() => setOfflineOpen(true)}
            >
              <Plus className="w-4 h-4 mr-1.5" />
              Register Offline Commission
            </Button>
          )}
        </div>
      </div>

      {/* Pending Verification Alert Banner */}
      {(summary?.pendingVerificationPaymentsCount || 0) > 0 && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-100 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5 text-amber-700" />
            </div>
            <div>
              <p className="font-black text-amber-900 text-sm">
                {summary!.pendingVerificationPaymentsCount} Commission Payment
                {summary!.pendingVerificationPaymentsCount === 1 ? "" : "s"} Awaiting
                Verification ({fmtNaira(summary!.pendingVerificationTotal)})
              </p>
              <p className="text-xs text-amber-800">
                Review and approve pending disbursements before agent balances update
                to paid.
              </p>
            </div>
          </div>
          <Button
            size="sm"
            className="bg-amber-600 hover:bg-amber-700 text-white rounded-xl shrink-0"
            onClick={() => {
              setPayStatus("pending_verification");
              setActiveTab("payments");
            }}
          >
            Review Approvals
          </Button>
        </div>
      )}

      {summary?.payoutTotals && (
        <section aria-label="Commission eligibility" className="rounded-2xl border border-indigo-100 bg-white p-4">
          <h2 className="font-bold text-[#1C1F66]">Payout eligibility</h2>
          <p className="mt-1 text-xs text-slate-600">Check prior payouts before releasing funds. A possible agent discount requires an evidence reference.</p>
          <div className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
            {([
              ["Earned", summary.payoutTotals.earned, "Includes amounts already paid", "bg-indigo-50 text-[#1C1F66]"],
              ["Eligible now", summary.payoutTotals.eligible, "Available for payout", "bg-emerald-50 text-emerald-900"],
              ["Discount check", summary.payoutTotals.discount, "Check the original agreement", "bg-orange-50 text-orange-950"],
              ["Pending booking", summary.payoutTotals.waiting, "Awaiting payment or confirmation", "bg-amber-50 text-amber-900"],
              ["Disputed", summary.payoutTotals.disputed, "Finance review required", "bg-rose-50 text-rose-900"],
              ["Awaiting approval", summary.payoutTotals.reserved, "Reserved for existing payouts", "bg-sky-50 text-sky-900"],
            ] as const).map(([label, amount, hint, style]) => (
              <div key={label} className={`rounded-xl p-3 min-w-0 ${style}`}>
                <div className="text-xs font-semibold">{label}</div>
                <div className="mt-1 break-words font-black tabular-nums">{fmtNaira(amount)}</div>
                <div className="mt-1 text-xs">{hint}</div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 8 Dashboard KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-2xl p-5 text-white shadow-md bg-gradient-to-br from-[#12145C] to-[#2D3199]">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[10px] font-black uppercase tracking-wider text-white/70">
              Total Commission Recorded
            </span>
            <TrendingUp className="w-4 h-4 text-white/75" />
          </div>
          <p className="text-2xl font-black tabular-nums">
            {fmtNaira(summary?.totalCommissionEarned)}
          </p>
          <p className="text-[11px] text-white/70 mt-1">
            Online: {fmtNaira(summary?.byBookingType.online.earned)} · Offline:{" "}
            {fmtNaira(summary?.byBookingType.offline.earned)}
          </p>
        </div>

        <div className="rounded-2xl p-5 text-white shadow-md bg-gradient-to-br from-[#FF3B00] to-[#F97316]">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[10px] font-black uppercase tracking-wider text-white/80">
              Outstanding Commission
            </span>
            <Wallet className="w-4 h-4 text-white/80" />
          </div>
          <p className="text-2xl font-black tabular-nums">
            {fmtNaira(summary?.totalCommissionAwaitingPayment)}
          </p>
          <p className="text-[11px] text-white/80 mt-1">
            {summary?.pendingPaymentsCount ?? 0} pending record
            {(summary?.pendingPaymentsCount ?? 0) === 1 ? "" : "s"} (
            {summary?.unpaidRecordsCount ?? 0} unpaid)
          </p>
        </div>

        <div className="rounded-2xl p-5 text-white shadow-md bg-gradient-to-br from-emerald-600 to-teal-600">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[10px] font-black uppercase tracking-wider text-white/80">
              Total Commission Paid
            </span>
            <CheckCircle2 className="w-4 h-4 text-white/80" />
          </div>
          <p className="text-2xl font-black tabular-nums">
            {fmtNaira(summary?.totalCommissionPaid)}
          </p>
          <p className="text-[11px] text-white/80 mt-1">
            {summary?.completedPaymentsCount ?? 0} completed payout
            {(summary?.completedPaymentsCount ?? 0) === 1 ? "" : "s"} ·{" "}
            {summary?.paidRecordsCount ?? 0} settled
          </p>
        </div>

        <div className="rounded-2xl p-5 bg-white border border-[#E2E8F0] shadow-sm">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[10px] font-black uppercase tracking-wider text-[#94A3B8]">
              Partially Paid
            </span>
            <AlertCircle className="w-4 h-4 text-blue-600" />
          </div>
          <p className="text-2xl font-black text-[#1C1F66] tabular-nums">
            {fmtNaira(summary?.partiallyPaidAmount)}
          </p>
          <p className="text-[11px] text-[#64748B] mt-1">
            {summary?.partiallyPaidCount ?? 0} record
            {(summary?.partiallyPaidCount ?? 0) === 1 ? "" : "s"} ·{" "}
            {fmtNaira(summary?.partiallyPaidOutstanding)} balance left
          </p>
        </div>

        {/* Row 2 of KPI metrics */}
        <div className="rounded-2xl p-4 bg-white border border-[#E2E8F0] shadow-sm flex items-center justify-between">
          <div>
            <p className="text-[10px] font-black uppercase tracking-wider text-[#94A3B8]">
              Paid Today
            </p>
            <p className="text-xl font-black text-[#1C1F66] tabular-nums mt-0.5">
              {fmtNaira(summary?.totalPaidToday)}
            </p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-indigo-50 flex items-center justify-center">
            <Calendar className="w-5 h-5 text-[#2D3199]" />
          </div>
        </div>

        <div className="rounded-2xl p-4 bg-white border border-[#E2E8F0] shadow-sm flex items-center justify-between">
          <div>
            <p className="text-[10px] font-black uppercase tracking-wider text-[#94A3B8]">
              Paid This Month
            </p>
            <p className="text-xl font-black text-emerald-700 tabular-nums mt-0.5">
              {fmtNaira(summary?.totalPaidThisMonth)}
            </p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-emerald-50 flex items-center justify-center">
            <Banknote className="w-5 h-5 text-emerald-600" />
          </div>
        </div>

        <div className="rounded-2xl p-4 bg-white border border-[#E2E8F0] shadow-sm flex items-center justify-between">
          <div>
            <p className="text-[10px] font-black uppercase tracking-wider text-[#94A3B8]">
              Pending Payments
            </p>
            <p className="text-xl font-black text-amber-700 tabular-nums mt-0.5">
              {summary?.pendingPaymentsCount ?? 0}
            </p>
            <p className="text-[10px] text-[#64748B]">
              {summary?.pendingVerificationPaymentsCount ?? 0} awaiting approval
            </p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-amber-50 flex items-center justify-center">
            <Clock className="w-5 h-5 text-amber-600" />
          </div>
        </div>

        <div className="rounded-2xl p-4 bg-white border border-[#E2E8F0] shadow-sm flex items-center justify-between">
          <div>
            <p className="text-[10px] font-black uppercase tracking-wider text-[#94A3B8]">
              Completed Payments
            </p>
            <p className="text-xl font-black text-[#1C1F66] tabular-nums mt-0.5">
              {summary?.completedPaymentsCount ?? 0}
            </p>
            <p className="text-[10px] text-[#64748B]">
              {summary?.unreconciledCount ?? 0} unreconciled
            </p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-teal-50 flex items-center justify-center">
            <ShieldCheck className="w-5 h-5 text-teal-600" />
          </div>
        </div>
      </div>

      {/* Main Module Tabs */}
      <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
        <TabsList className="bg-white border border-[#E2E8F0] p-1 rounded-2xl h-auto flex max-w-full snap-x overflow-x-auto justify-start gap-1 [&>button]:min-h-11 [&>button]:shrink-0 [&>button]:snap-start md:flex-wrap">
          <TabsTrigger
            value="records"
            className="rounded-xl text-xs font-bold data-[state=active]:bg-[#2D3199] data-[state=active]:text-white"
          >
            <FileSpreadsheet className="w-3.5 h-3.5 mr-1.5" />
            Commission Records ({totalRecords})
          </TabsTrigger>
          <TabsTrigger
            value="payments"
            className="rounded-xl text-xs font-bold data-[state=active]:bg-[#2D3199] data-[state=active]:text-white"
          >
            <Banknote className="w-3.5 h-3.5 mr-1.5" />
            Payment History
            {(summary?.pendingVerificationPaymentsCount || 0) > 0 && (
              <span className="ml-1.5 px-1.5 py-0.2 rounded-full bg-amber-500 text-white text-[10px]">
                {summary!.pendingVerificationPaymentsCount}
              </span>
            )}
          </TabsTrigger>
          <TabsTrigger
            value="statements"
            className="rounded-xl text-xs font-bold data-[state=active]:bg-[#2D3199] data-[state=active]:text-white"
          >
            <Users className="w-3.5 h-3.5 mr-1.5" />
            Agent Statements
          </TabsTrigger>
          <TabsTrigger
            value="reports"
            className="rounded-xl text-xs font-bold data-[state=active]:bg-[#2D3199] data-[state=active]:text-white"
          >
            <BarChart3 className="w-3.5 h-3.5 mr-1.5" />
            Reports & Reconciliation
          </TabsTrigger>
          <TabsTrigger
            value="audit"
            className="rounded-xl text-xs font-bold data-[state=active]:bg-[#2D3199] data-[state=active]:text-white"
          >
            <History className="w-3.5 h-3.5 mr-1.5" />
            Audit Trail
          </TabsTrigger>
          <TabsTrigger
            value="settings"
            className="rounded-xl text-xs font-bold data-[state=active]:bg-[#2D3199] data-[state=active]:text-white"
          >
            <Settings className="w-3.5 h-3.5 mr-1.5" />
            Workflow Settings
          </TabsTrigger>
        </TabsList>

        {/* ═══════════════════ TAB 1: COMMISSION RECORDS ═══════════════════ */}
        <TabsContent value="records" className="space-y-4">
          {/* Filter Bar */}
          <div className="bg-white rounded-2xl border border-[#E2E8F0] p-4 shadow-sm space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[220px]">
                <Search className="w-4 h-4 text-[#94A3B8] absolute left-3 top-1/2 -translate-y-1/2" />
                <Input
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setRecordsPage(1);
                  }}
                  placeholder="Search booking ref, commission ref, passenger, or agent…"
                  className="pl-9 h-9 text-xs"
                />
              </div>

              <Select
                value={filterAgent}
                onValueChange={(v) => {
                  setFilterAgent(v);
                  setRecordsPage(1);
                }}
              >
                <SelectTrigger className="w-44 h-9 text-xs">
                  <SelectValue placeholder="All Agents" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Agents</SelectItem>
                  {agents.map((a) => (
                    <SelectItem key={a.agentId} value={a.agentId}>
                      {a.businessName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <Select value={eligibility} onValueChange={v => {
                setEligibility(v); setRecordsPage(1); setSelectedRecordIds([]);
              }}>
                <SelectTrigger aria-label="Payout eligibility" className="w-44 h-9 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All payout groups</SelectItem>
                  <SelectItem value="eligible">Eligible now</SelectItem>
                  <SelectItem value="discount">Discount check</SelectItem>
                  <SelectItem value="waiting">Pending booking</SelectItem>
                  <SelectItem value="disputed">Disputed</SelectItem>
                  <SelectItem value="reserved">Awaiting approval</SelectItem>
                </SelectContent>
              </Select>
              <Select
                value={filterStatus}
                onValueChange={(v) => {
                  setFilterStatus(v);
                  setRecordsPage(1);
                }}
              >
                <SelectTrigger className="w-40 h-9 text-xs">
                  <SelectValue placeholder="Payment Status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Statuses</SelectItem>
                  <SelectItem value="unpaid">Unpaid</SelectItem>
                  <SelectItem value="partially_paid">Partially Paid</SelectItem>
                  <SelectItem value="pending_verification">
                    Pending Verification
                  </SelectItem>
                  <SelectItem value="paid">Paid</SelectItem>
                  <SelectItem value="cancelled">Cancelled</SelectItem>
                </SelectContent>
              </Select>

              <Select
                value={filterBookingType}
                onValueChange={(v) => {
                  setFilterBookingType(v);
                  setRecordsPage(1);
                }}
              >
                <SelectTrigger className="w-36 h-9 text-xs">
                  <SelectValue placeholder="Booking Type" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Online & Offline</SelectItem>
                  <SelectItem value="online">Online Only</SelectItem>
                  <SelectItem value="offline">Offline Only</SelectItem>
                </SelectContent>
              </Select>

              <Button
                variant="outline"
                size="sm"
                className="h-9 text-xs rounded-xl"
                onClick={() => setShowAdvancedFilters((v) => !v)}
              >
                <Filter className="w-3.5 h-3.5 mr-1.5" />
                {showAdvancedFilters ? "Hide Filters" : "More Filters"}
              </Button>

              {hasActiveFilters && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-9 text-xs text-[#FF3B00]"
                  onClick={resetRecordFilters}
                >
                  <X className="w-3.5 h-3.5 mr-1" /> Reset
                </Button>
              )}
            </div>

            {showAdvancedFilters && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 pt-3 border-t border-[#F1F5F9]">
                <div className="space-y-1">
                  <Label className="text-[10px] font-bold uppercase text-[#64748B]">
                    Payment Method
                  </Label>
                  <Select
                    value={filterPaymentMethod}
                    onValueChange={(v) => {
                      setFilterPaymentMethod(v);
                      setRecordsPage(1);
                    }}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">Any Method</SelectItem>
                      <SelectItem value="bank_transfer">Bank Transfer</SelectItem>
                      <SelectItem value="cash">Cash Payment</SelectItem>
                      {(settings?.customPaymentMethods || [])
                        .filter((m) => m.active)
                        .map((m) => (
                          <SelectItem key={m.key} value={m.key}>
                            {m.label}
                          </SelectItem>
                        ))}
                      <SelectItem value="other">Other</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label className="text-[10px] font-bold uppercase text-[#64748B]">
                    Processed By Staff
                  </Label>
                  <Select
                    value={filterProcessedBy}
                    onValueChange={(v) => {
                      setFilterProcessedBy(v);
                      setRecordsPage(1);
                    }}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">Any Staff</SelectItem>
                      {staffOptions.map((s) => (
                        <SelectItem key={s.id} value={s.id}>
                          {s.fullName}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label className="text-[10px] font-bold uppercase text-[#64748B]">
                    Recorded Date Range
                  </Label>
                  <div className="flex gap-1">
                    <Input
                      type="date"
                      value={filterEarnedFrom}
                      onChange={(e) => {
                        setFilterEarnedFrom(e.target.value);
                        setRecordsPage(1);
                      }}
                      className="h-8 text-xs px-2"
                    />
                    <Input
                      type="date"
                      value={filterEarnedTo}
                      onChange={(e) => {
                        setFilterEarnedTo(e.target.value);
                        setRecordsPage(1);
                      }}
                      className="h-8 text-xs px-2"
                    />
                  </div>
                </div>

                <div className="space-y-1 lg:col-span-2">
                  <Label className="text-[10px] font-bold uppercase text-[#64748B]">
                    Payment Date Range
                  </Label>
                  <div className="flex gap-1">
                    <Input
                      type="date"
                      value={filterPayFrom}
                      onChange={(e) => {
                        setFilterPayFrom(e.target.value);
                        setRecordsPage(1);
                      }}
                      className="h-8 text-xs px-2"
                    />
                    <Input
                      type="date"
                      value={filterPayTo}
                      onChange={(e) => {
                        setFilterPayTo(e.target.value);
                        setRecordsPage(1);
                      }}
                      className="h-8 text-xs px-2"
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Batch payout recording and exports */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#F1F5F9]">
              <div className="flex items-center gap-2">
                {access.canRecord && selectedRecords.length > 0 && (
                  <>
                    <Button
                      size="sm"
                      disabled={selectedAgentConflict}
                      className="bg-[#2D3199] hover:bg-[#1C1F66] text-white h-8 text-xs rounded-xl"
                      onClick={() => setPayModalRecords(selectedRecords)}
                    >
                      <Banknote className="w-3.5 h-3.5 mr-1.5" />
                      Record payout for selected ({selectedRecords.length} ·{" "}
                      {fmtNaira(
                        selectedRecords.reduce((s, r) => s + r.availableToPay, 0),
                      )}
                      )
                    </Button>
                    {selectedAgentConflict && (
                      <span className="text-xs text-red-600 font-semibold">
                        Select records belonging to the same agent for batch payment.
                      </span>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-8 text-xs"
                      onClick={() => setSelectedRecordIds([])}
                    >
                      Clear selection
                    </Button>
                  </>
                )}
              </div>

              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs rounded-xl"
                  disabled={records.length === 0}
                  onClick={() => exportCommissionRecords(records, "csv")}
                >
                  <Download className="w-3.5 h-3.5 mr-1" /> CSV
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs rounded-xl"
                  disabled={records.length === 0}
                  onClick={() => exportCommissionRecords(records, "xlsx")}
                >
                  <FileSpreadsheet className="w-3.5 h-3.5 mr-1 text-emerald-600" />{" "}
                  Excel
                </Button>
              </div>
            </div>
          </div>

          {/* Commission Records Table */}
          <div className="bg-white rounded-2xl border border-[#E2E8F0] shadow-sm overflow-hidden">
            {recordsQuery.isLoading ? (
              <div className="p-6 space-y-3">
                {[1, 2, 3, 4].map((i) => (
                  <Skeleton key={i} className="h-12 rounded-xl" />
                ))}
              </div>
            ) : records.length === 0 ? (
              <div className="py-16 text-center space-y-2">
                <Wallet className="w-10 h-10 text-[#CBD5E1] mx-auto" />
                <p className="font-bold text-[#64748B]">
                  No commission records match your filters
                </p>
                <p className="text-xs text-[#94A3B8]">
                  Online agent booking commissions sync automatically; register
                  offline commissions using the button above.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="ops-records w-full text-xs">
                  <thead className="bg-[#F8FAFC] text-[#64748B] border-b border-[#E2E8F0]">
                    <tr>
                      {access.canRecord && <th className="py-3 px-3 w-8" />}
                      <th className="text-left py-3 px-3 font-bold">
                        Commission / Booking
                      </th>
                      <th className="text-left py-3 px-3 font-bold">Agent</th>
                      <th className="text-left py-3 px-3 font-bold">Customer</th>
                      <th className="text-left py-3 px-3 font-bold">Type</th>
                      <th className="text-right py-3 px-3 font-bold">Recorded</th>
                      <th className="text-right py-3 px-3 font-bold">Paid</th>
                      <th className="text-right py-3 px-3 font-bold">Balance</th>
                      <th className="text-left py-3 px-3 font-bold">Status</th>
                      <th className="text-right py-3 px-3 font-bold">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F5F9]">
                    {records.map((rec) => {
                      const payable =
                        rec.availableToPay > 0 && rec.status !== "cancelled";
                      const isChecked = selectedRecordIds.includes(rec.id);
                      return (
                        <tr
                          key={rec.id}
                          className={`hover:bg-[#FAFBFF] transition-colors ${isChecked ? "bg-indigo-50/40" : ""}`}
                        >
                          {access.canRecord && (
                            <td data-field="Select" className="py-3 px-3">
                              <Checkbox
                                disabled={!payable}
                                checked={isChecked}
                                onCheckedChange={() => toggleSelectRecord(rec.id)}
                              />
                            </td>
                          )}
                          <td data-field="Commission / Booking" className="py-3 px-3">
                            <p className="font-mono font-bold text-[#1C1F66]">
                              {rec.commissionReference}
                            </p>
                            <p className="font-mono text-[11px] text-[#64748B]">
                              {rec.bookingReference} · {fmtDate(rec.earnedAt)}
                            </p>
                          </td>
                          <td data-field="Agent" className="py-3 px-3">
                            <button
                              onClick={() => openAgentStatement(rec.agentId)}
                              className="font-bold text-[#2D3199] hover:underline text-left"
                            >
                              {rec.agentName}
                            </button>
                            {rec.agentCode && (
                              <p className="text-[10px] font-mono text-[#94A3B8]">
                                {rec.agentCode}
                              </p>
                            )}
                          </td>
                          <td data-field="Customer" className="py-3 px-3">
                            <p className="font-medium text-[#0F172A] max-w-[160px] truncate">
                              {rec.customerName || "—"}
                            </p>
                            <p className="text-[10px] text-[#94A3B8] max-w-[160px] truncate">
                              {rec.packageOrService || "—"}
                            </p>
                          </td>
                          <td data-field="Type" className="py-3 px-3">
                            <BookingTypeBadge type={rec.bookingType} />
                          </td>
                          <td data-field="Recorded" className="py-3 px-3 text-right font-bold text-[#1C1F66] tabular-nums">
                            {fmtNaira(rec.commissionAmount)}
                            <p className="text-[10px] font-normal text-[#94A3B8]">
                              Book: {fmtNaira(rec.bookingAmount)}
                            </p>
                            {rec.payoutHold ? <span className="block text-xs text-rose-800">{rec.payoutHold}</span>
                              : rec.possibleDiscount && rec.availableToPay > 0 && <span className="text-xs text-amber-700">Check agent discount</span>}
                          </td>
                          <td data-field="Paid" className="py-3 px-3 text-right font-bold text-emerald-700 tabular-nums">
                            {fmtNaira(rec.amountPaid)}
                            {rec.pendingVerificationAmount > 0 && (
                              <p className="text-[10px] text-amber-700">
                                +{fmtNaira(rec.pendingVerificationAmount)} pend.
                              </p>
                            )}
                          </td>
                          <td data-field="Balance" className="py-3 px-3 text-right font-black text-rose-700 tabular-nums">
                            {fmtNaira(rec.outstandingBalance)}
                          </td>
                          <td data-field="Status" className="py-3 px-3">
                            <CommissionRecordStatusBadge status={rec.status} />
                          </td>
                          <td data-field="Actions" className="py-3 px-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 px-2 text-xs text-[#2D3199]"
                                onClick={() => setDetailRecordId(rec.id)}
                              >
                                <Eye className="w-3.5 h-3.5 mr-1" /> Details
                              </Button>
                              {access.canRecord && payable && (
                                <Button
                                  size="sm"
                                  className="h-7 px-2.5 text-xs bg-[#2D3199] hover:bg-[#1C1F66] text-white rounded-lg"
                                  onClick={() => setPayModalRecords([rec])}
                                >
                                  Record an existing payout
                                </Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Pagination */}
            {totalRecords > PAGE_SIZE && (
              <div className="px-4 py-3 border-t border-[#F1F5F9] flex items-center justify-between text-xs text-[#64748B]">
                <span>
                  Showing {(recordsPage - 1) * PAGE_SIZE + 1}–
                  {Math.min(recordsPage * PAGE_SIZE, totalRecords)} of{" "}
                  {totalRecords}
                </span>
                <div className="flex items-center gap-1">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 px-2"
                    disabled={recordsPage <= 1}
                    onClick={() => {
                      setRecordsPage((p) => p - 1);
                      setSelectedRecordIds([]);
                    }}
                  >
                    <ChevronLeft className="w-4 h-4" />
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 px-2"
                    disabled={recordsPage * PAGE_SIZE >= totalRecords}
                    onClick={() => {
                      setRecordsPage((p) => p + 1);
                      setSelectedRecordIds([]);
                    }}
                  >
                    <ChevronRight className="w-4 h-4" />
                  </Button>
                </div>
              </div>
            )}
          </div>
        </TabsContent>

        {/* ═══════════════════ TAB 2: PAYMENT HISTORY & APPROVALS ═══════════════════ */}
        <TabsContent value="payments" className="space-y-4">
          <div className="bg-white rounded-2xl border border-[#E2E8F0] p-4 shadow-sm flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 text-[#94A3B8] absolute left-3 top-1/2 -translate-y-1/2" />
              <Input
                value={paySearch}
                onChange={(e) => {
                  setPaySearch(e.target.value);
                  setPaymentsPage(1);
                }}
                placeholder="Search payment #, bank ref, agent, or staff…"
                className="pl-9 h-9 text-xs"
              />
            </div>

            <Select
              value={payStatus}
              onValueChange={(v) => {
                setPayStatus(v);
                setPaymentsPage(1);
              }}
            >
              <SelectTrigger className="w-44 h-9 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Payment Statuses</SelectItem>
                <SelectItem value="pending_verification">
                  Pending Verification
                </SelectItem>
                <SelectItem value="completed">Completed</SelectItem>
                <SelectItem value="cancelled">Cancelled</SelectItem>
                <SelectItem value="reversed">Reversed</SelectItem>
              </SelectContent>
            </Select>

            <Select
              value={payMethod}
              onValueChange={(v) => {
                setPayMethod(v);
                setPaymentsPage(1);
              }}
            >
              <SelectTrigger className="w-40 h-9 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Methods</SelectItem>
                <SelectItem value="bank_transfer">Bank Transfer</SelectItem>
                <SelectItem value="cash">Cash Payment</SelectItem>
                {(settings?.customPaymentMethods || [])
                  .filter((m) => m.active)
                  .map((m) => (
                    <SelectItem key={m.key} value={m.key}>
                      {m.label}
                    </SelectItem>
                  ))}
                <SelectItem value="other">Other</SelectItem>
              </SelectContent>
            </Select>

            <Select
              value={payAgent}
              onValueChange={(v) => {
                setPayAgent(v);
                setPaymentsPage(1);
              }}
            >
              <SelectTrigger className="w-40 h-9 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Agents</SelectItem>
                {agents.map((a) => (
                  <SelectItem key={a.agentId} value={a.agentId}>
                    {a.businessName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select
              value={payStaff}
              onValueChange={(v) => {
                setPayStaff(v);
                setPaymentsPage(1);
              }}
            >
              <SelectTrigger className="w-40 h-9 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Any Staff</SelectItem>
                {staffOptions.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.fullName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <div className="flex items-center gap-1 border border-[#E2E8F0] rounded-xl px-2 h-9 bg-[#F8FAFC]">
              <Input
                type="date"
                value={payDateFrom}
                onChange={(e) => {
                  setPayDateFrom(e.target.value);
                  setPaymentsPage(1);
                }}
                className="h-7 w-28 border-0 bg-transparent p-0 text-xs focus-visible:ring-0"
                title="Payment date from"
              />
              <span className="text-[10px] text-[#94A3B8]">–</span>
              <Input
                type="date"
                value={payDateTo}
                onChange={(e) => {
                  setPayDateTo(e.target.value);
                  setPaymentsPage(1);
                }}
                className="h-7 w-28 border-0 bg-transparent p-0 text-xs focus-visible:ring-0"
                title="Payment date to"
              />
            </div>

            <Button
              size="sm"
              variant="outline"
              className="h-9 text-xs rounded-xl"
              disabled={payments.length === 0}
              onClick={() => exportCommissionPayments(payments, "csv")}
            >
              <Download className="w-3.5 h-3.5 mr-1" />
              CSV
            </Button>

            <Button
              size="sm"
              variant="outline"
              className="h-9 text-xs rounded-xl"
              disabled={payments.length === 0}
              onClick={() => exportCommissionPayments(payments, "xlsx")}
            >
              <FileSpreadsheet className="w-3.5 h-3.5 mr-1 text-emerald-600" />
              Excel
            </Button>
          </div>

          <div className="bg-white rounded-2xl border border-[#E2E8F0] shadow-sm overflow-hidden">
            {paymentsQuery.isLoading ? (
              <div className="p-6 space-y-3">
                {[1, 2, 3].map((i) => (
                  <Skeleton key={i} className="h-14 rounded-xl" />
                ))}
              </div>
            ) : payments.length === 0 ? (
              <div className="py-16 text-center text-sm text-[#94A3B8]">
                No commission payments found.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="ops-records w-full text-xs">
                  <thead className="bg-[#F8FAFC] text-[#64748B] border-b border-[#E2E8F0]">
                    <tr>
                      <th className="text-left py-3 px-4 font-bold">
                        Payment # & Date
                      </th>
                      <th className="text-left py-3 px-4 font-bold">
                        Agent & Bookings
                      </th>
                      <th className="text-left py-3 px-4 font-bold">
                        Method & Reference
                      </th>
                      <th className="text-left py-3 px-4 font-bold">
                        Staff & Approval
                      </th>
                      <th className="text-right py-3 px-4 font-bold">Amount</th>
                      <th className="text-left py-3 px-4 font-bold">Status</th>
                      <th className="text-right py-3 px-4 font-bold">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F5F9]">
                    {payments.map((p) => {
                      const canDualApprove =
                        !settings?.requireDualApproval ||
                        p.processedBy !== actor?.id;
                      return (
                        <tr key={p.id} className="hover:bg-[#FAFBFF]">
                          <td data-field="Payment & date" className="py-3 px-4">
                            <p className="font-mono font-bold text-[#1C1F66]">
                              {p.paymentNumber}
                            </p>
                            <p className="text-[11px] text-[#64748B]">
                              {fmtDateTime(p.paymentDate)}
                            </p>
                          </td>
                          <td data-field="Agent & bookings" className="py-3 px-4">
                            <button
                              onClick={() => openAgentStatement(p.agentId)}
                              className="font-bold text-[#2D3199] hover:underline"
                            >
                              {p.agentName}
                            </button>
                            <div className="flex flex-wrap gap-1 mt-1">
                              {(p.allocations || []).map((a) => (
                                <span
                                  key={a.commissionRecordId}
                                  className="px-1.5 py-0.5 rounded bg-slate-100 font-mono text-[10px] text-[#334155]"
                                >
                                  {a.bookingReference} ({fmtNaira(a.amount)})
                                </span>
                              ))}
                            </div>
                          </td>
                          <td data-field="Method & reference" className="py-3 px-4">
                            <p className="font-bold text-[#0F172A]">
                              {methodLabel(p.paymentMethod, p.paymentMethodLabel)}
                            </p>
                            <p className="font-mono text-[11px] text-[#64748B]">
                              {p.transactionReference || p.cashVoucherNumber || "—"}
                            </p>
                            {p.evidenceUrl && (
                              <a
                                href={p.evidenceUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#2D3199] hover:underline mt-0.5"
                              >
                                <FileText className="w-3 h-3" /> Receipt
                                <ExternalLink className="w-2.5 h-2.5" />
                              </a>
                            )}
                          </td>
                          <td data-field="Staff & approval" className="py-3 px-4 text-[11px] text-[#475569] space-y-0.5">
                            <p>
                              <strong>By:</strong> {p.processedByName || "—"}
                            </p>
                            {p.authorizedByName && (
                              <p>
                                <strong>Auth:</strong> {p.authorizedByName}
                              </p>
                            )}
                            {p.reconciled && (
                              <span className="inline-flex items-center gap-1 text-teal-700 font-bold">
                                <ShieldCheck className="w-3 h-3" /> Reconciled
                              </span>
                            )}
                          </td>
                          <td data-field="Amount" className="py-3 px-4 text-right font-black text-sm text-[#1C1F66] tabular-nums">
                            {fmtNaira(p.totalAmount)}
                          </td>
                          <td data-field="Status" className="py-3 px-4">
                            <div className="space-y-1">
                              <CommissionPaymentStatusBadge status={p.status} />
                              {p.cancellationReason && (
                                <p className="text-[10px] text-red-700 max-w-[180px]">
                                  {p.cancellationReason}
                                </p>
                              )}
                            </div>
                          </td>
                          <td data-field="Actions" className="py-3 px-4 text-right whitespace-nowrap">
                            {access.canApprove && (
                              <div className="inline-flex items-center gap-1">
                                {p.status === "pending_verification" && (
                                  <>
                                    <Button
                                      size="sm"
                                      disabled={!canDualApprove}
                                      title={
                                        !canDualApprove
                                          ? "Dual approval enabled: another finance officer must approve"
                                          : "Approve and complete payment"
                                      }
                                      className="h-7 px-2.5 text-xs bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg"
                                      onClick={() => setApproveTarget(p)}
                                    >
                                      <CheckCircle2 className="w-3.5 h-3.5 mr-1" />
                                      Approve
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      className="h-7 px-2 text-xs text-red-600 border-red-200 hover:bg-red-50 rounded-lg"
                                      onClick={() => setCancelTarget(p)}
                                    >
                                      <XCircle className="w-3.5 h-3.5 mr-1" />
                                      Cancel
                                    </Button>
                                  </>
                                )}
                                {p.status === "completed" && (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    className="h-7 px-2 text-xs text-rose-700 border-rose-200 hover:bg-rose-50 rounded-lg"
                                    onClick={() => setCancelTarget(p)}
                                  >
                                    <RotateCcw className="w-3.5 h-3.5 mr-1" />
                                    Reverse
                                  </Button>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {totalPayments > PAGE_SIZE && (
              <div className="px-4 py-3 border-t border-[#F1F5F9] flex items-center justify-between text-xs text-[#64748B]">
                <span>
                  Showing {(paymentsPage - 1) * PAGE_SIZE + 1}–
                  {Math.min(paymentsPage * PAGE_SIZE, totalPayments)} of{" "}
                  {totalPayments}
                </span>
                <div className="flex items-center gap-1">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 px-2"
                    disabled={paymentsPage <= 1}
                    onClick={() => setPaymentsPage((p) => p - 1)}
                  >
                    <ChevronLeft className="w-4 h-4" />
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 px-2"
                    disabled={paymentsPage * PAGE_SIZE >= totalPayments}
                    onClick={() => setPaymentsPage((p) => p + 1)}
                  >
                    <ChevronRight className="w-4 h-4" />
                  </Button>
                </div>
              </div>
            )}
          </div>
        </TabsContent>

        {/* ═══════════════════ TAB 3: AGENT PROFILES & STATEMENTS ═══════════════════ */}
        <TabsContent value="statements" className="space-y-4">
          {selectedAgentId ? (
            <AgentStatementView
              agentId={selectedAgentId}
              onBack={() => setSelectedAgentId(null)}
            />
          ) : (
            <div className="space-y-4">
              <div className="bg-white rounded-2xl border border-[#E2E8F0] p-4 shadow-sm flex items-center gap-3">
                <div className="relative flex-1 max-w-md">
                  <Search className="w-4 h-4 text-[#94A3B8] absolute left-3 top-1/2 -translate-y-1/2" />
                  <Input
                    value={agentSearch}
                    onChange={(e) => setAgentSearch(e.target.value)}
                    placeholder="Search agent name, code, contact, or email…"
                    className="pl-9 h-9 text-xs"
                  />
                </div>
                <span className="text-xs text-[#64748B] font-semibold">
                  {filteredAgents.length} agent{filteredAgents.length === 1 ? "" : "s"}
                </span>
              </div>

              <div className="bg-white rounded-2xl border border-[#E2E8F0] shadow-sm overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="ops-records w-full text-xs">
                    <thead className="bg-[#F8FAFC] text-[#64748B] border-b border-[#E2E8F0]">
                      <tr>
                        <th className="text-left py-3 px-4 font-bold">Agent</th>
                        <th className="text-center py-3 px-4 font-bold">
                          Online / Offline
                        </th>
                        <th className="text-right py-3 px-4 font-bold">
                          Total Recorded
                        </th>
                        <th className="text-right py-3 px-4 font-bold">Paid</th>
                        <th className="text-right py-3 px-4 font-bold">
                          Outstanding
                        </th>
                        <th className="text-right py-3 px-4 font-bold">
                          Statement
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F1F5F9]">
                      {filteredAgents.map((a) => (
                        <tr key={a.agentId} className="hover:bg-[#FAFBFF]">
                          <td data-field="Agent" className="py-3 px-4">
                            <p className="font-bold text-[#1C1F66]">
                              {a.businessName}
                            </p>
                            <p className="text-[11px] text-[#64748B]">
                              {a.agentCode ? `${a.agentCode} · ` : ""}
                              {a.contactPerson || a.email || "—"}
                            </p>
                          </td>
                          <td data-field="Online / Offline" className="py-3 px-4 text-center">
                            <span className="px-2 py-0.5 rounded bg-indigo-50 text-[#2D3199] font-bold mr-1">
                              {a.onlineRecords} Online
                            </span>
                            <span className="px-2 py-0.5 rounded bg-purple-50 text-purple-700 font-bold">
                              {a.offlineRecords} Offline
                            </span>
                          </td>
                          <td data-field="Total earned" className="py-3 px-4 text-right font-bold text-[#1C1F66] tabular-nums">
                            {fmtNaira(a.totalEarned)}
                          </td>
                          <td data-field="Paid" className="py-3 px-4 text-right font-bold text-emerald-700 tabular-nums">
                            {fmtNaira(a.totalPaid)}
                          </td>
                          <td data-field="Outstanding" className="py-3 px-4 text-right font-black text-rose-700 tabular-nums">
                            {fmtNaira(a.outstandingBalance)}
                          </td>
                          <td data-field="Statement" className="py-3 px-4 text-right">
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs rounded-lg text-[#2D3199] border-indigo-200 hover:bg-indigo-50"
                              onClick={() => setSelectedAgentId(a.agentId)}
                            >
                              <FileText className="w-3.5 h-3.5 mr-1" />
                              Open Statement
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </TabsContent>

        {/* ═══════════════════ TAB 4: REPORTS & RECONCILIATION ═══════════════════ */}
        <TabsContent value="reports">
          <CommissionReportsTab
            canApprove={access.canApprove}
            onSelectAgent={openAgentStatement}
          />
        </TabsContent>

        {/* ═══════════════════ TAB 5: IMMUTABLE AUDIT TRAIL ═══════════════════ */}
        <TabsContent value="audit" className="space-y-4">
          <div className="bg-white rounded-2xl border border-[#E2E8F0] p-4 shadow-sm flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-black text-[#1C1F66] text-sm">
                Permanent Commission Audit Trail
              </h3>
              <p className="text-xs text-[#64748B]">
                Immutable log of every commission registration, payout, approval,
                reversal, reconciliation, and configuration update.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Select value={auditAgent} onValueChange={setAuditAgent}>
                <SelectTrigger className="w-44 h-9 text-xs font-bold">
                  <SelectValue placeholder="All Agents" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Agents</SelectItem>
                  {agents.map((a) => (
                    <SelectItem key={a.agentId} value={a.agentId}>
                      {a.businessName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={auditAction} onValueChange={setAuditAction}>
                <SelectTrigger className="w-48 h-9 text-xs font-bold">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Events</SelectItem>
                  <SelectItem value="offline_created">Offline Registered</SelectItem>
                  <SelectItem value="offline_cancelled">Offline Cancelled</SelectItem>
                  <SelectItem value="payment_initiated">Payment Initiated</SelectItem>
                  <SelectItem value="payment_completed">Payment Completed</SelectItem>
                  <SelectItem value="payment_approved">Payment Approved</SelectItem>
                  <SelectItem value="payment_cancelled">Payment Cancelled</SelectItem>
                  <SelectItem value="payment_reversed">Payment Reversed</SelectItem>
                  <SelectItem value="payment_reconciled">Payment Reconciled</SelectItem>
                  <SelectItem value="settings_updated">Settings Updated</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="bg-white rounded-2xl border border-[#E2E8F0] shadow-sm overflow-hidden">
            {auditQuery.isLoading ? (
              <div className="p-6 space-y-2">
                {[1, 2, 3].map((i) => (
                  <Skeleton key={i} className="h-12 rounded-xl" />
                ))}
              </div>
            ) : (auditQuery.data?.logs || []).length === 0 ? (
              <div className="py-12 text-center text-sm text-[#94A3B8]">
                No audit events logged yet.
              </div>
            ) : (
              <div className="divide-y divide-[#F1F5F9]">
                {(auditQuery.data?.logs || []).map((log) => (
                  <div
                    key={log.id}
                    className="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs hover:bg-[#FAFBFF]"
                  >
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-black text-[#1C1F66] uppercase text-[11px] px-2 py-0.5 rounded bg-slate-100">
                          {log.action.replace(/_/g, " ")}
                        </span>
                        {log.agentName && (
                          <span className="font-bold text-[#2D3199]">
                            {log.agentName}
                          </span>
                        )}
                        {typeof log.details?.paymentNumber === "string" && (
                          <span className="font-mono text-[#64748B]">
                            {log.details.paymentNumber}
                          </span>
                        )}
                        {typeof log.details?.totalAmount === "number" && (
                          <span className="font-black text-[#1C1F66]">
                            {fmtNaira(log.details.totalAmount)}
                          </span>
                        )}
                      </div>
                      <p className="text-[#64748B]">
                        Actor: <strong>{log.actorName}</strong> (
                        {log.actorRole.replace(/_/g, " ")})
                        {typeof log.details?.reason === "string"
                          ? ` · Reason: ${log.details.reason}`
                          : ""}
                        {typeof log.details?.discountEvidence === "string" && (
                          <span className="break-all"> · Discount review {log.details.discountEvidence}</span>
                        )}
                        {typeof log.details?.transactionReference === "string"
                          ? ` · Ref: ${log.details.transactionReference}`
                          : ""}
                      </p>
                    </div>
                    <span className="text-[11px] text-[#94A3B8] whitespace-nowrap">
                      {fmtDateTime(log.createdAt)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </TabsContent>

        {/* ═══════════════════ TAB 6: WORKFLOW SETTINGS ═══════════════════ */}
        <TabsContent value="settings">
          {settings && (
            <CommissionSettingsTab
              settings={settings}
              canConfigure={access.canConfigure}
              onUpdated={refreshAll}
            />
          )}
        </TabsContent>
      </Tabs>

      {/* Dialogs */}
      {settings && (
        <RecordCommissionPaymentDialog
          open={payModalRecords.length > 0}
          onClose={() => setPayModalRecords([])}
          records={payModalRecords}
          settings={settings}
          staffOptions={staffOptions}
          actorName={actor?.fullName || "Staff"}
          onSuccess={() => {
            setSelectedRecordIds([]);
            refreshAll();
          }}
        />
      )}

      <OfflineCommissionDialog
        open={offlineOpen}
        onClose={() => setOfflineOpen(false)}
        agents={agents}
        onSuccess={refreshAll}
      />

      <CommissionDetailDialog
        recordId={detailRecordId}
        onClose={() => setDetailRecordId(null)}
        canRecord={access.canRecord}
        canApprove={access.canApprove}
        onPayNow={(rec) => setPayModalRecords([rec])}
        onUpdated={refreshAll}
      />

      {/* Approve Payment Modal */}
      <Dialog
        open={!!approveTarget}
        onOpenChange={(v) => {
          if (!v) {
            setApproveTarget(null);
            setApproveNotes("");
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="font-black text-[#1C1F66]">
              Approve & Confirm Commission Payment
            </DialogTitle>
            <DialogDescription>
              Approve {approveTarget?.paymentNumber} of{" "}
              <strong>{fmtNaira(approveTarget?.totalAmount)}</strong> to{" "}
              <strong>{approveTarget?.agentName}</strong> initiated by{" "}
              {approveTarget?.processedByName}.
              {approveTarget?.discountEvidence && <span className="mt-2 block break-all font-bold">
                Check the agent discount review before approving · {approveTarget.discountEvidence}
              </span>}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label className="text-xs font-bold">
                Approval Notes (Optional)
              </Label>
              <Textarea
                rows={2}
                value={approveNotes}
                onChange={(e) => setApproveNotes(e.target.value)}
                placeholder="Verified transfer receipt / cash voucher…"
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => {
                  setApproveTarget(null);
                  setApproveNotes("");
                }}
              >
                Cancel
              </Button>
              <Button
                disabled={actionBusy}
                className="bg-emerald-600 hover:bg-emerald-700 text-white"
                onClick={handleApprovePayment}
              >
                {actionBusy && <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />}
                Approve & Complete
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Cancel / Reverse Payment Modal */}
      <Dialog
        open={!!cancelTarget}
        onOpenChange={(v) => {
          if (!v) {
            setCancelTarget(null);
            setCancelReason("");
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="font-black text-rose-700">
              {cancelTarget?.status === "completed"
                ? "Reverse Commission Payment"
                : "Cancel Pending Payment"}
            </DialogTitle>
            <DialogDescription>
              Historical payment records are never deleted.{" "}
              {cancelTarget?.paymentNumber} ({fmtNaira(cancelTarget?.totalAmount)})
              will be permanently marked as{" "}
              <strong>
                {cancelTarget?.status === "completed" ? "Reversed" : "Cancelled"}
              </strong>{" "}
              and the commission balance restored.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label className="text-xs font-bold">
                Reason <span className="text-red-500">*</span>
              </Label>
              <Textarea
                rows={3}
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="Explain why this payment is being cancelled or reversed…"
                required
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => {
                  setCancelTarget(null);
                  setCancelReason("");
                }}
              >
                Close
              </Button>
              <Button
                disabled={actionBusy || cancelReason.trim().length < 3}
                className="bg-rose-600 hover:bg-rose-700 text-white"
                onClick={handleCancelOrReverse}
              >
                {actionBusy && <Loader2 className="w-4 h-4 mr-1.5 animate-spin" />}
                {cancelTarget?.status === "completed"
                  ? "Confirm Reversal"
                  : "Confirm Cancellation"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
