import {
  CheckCircle2,
  Clock,
  AlertCircle,
  XCircle,
  RotateCcw,
  Globe,
  FileSpreadsheet,
  ShieldCheck,
} from "lucide-react";

const RECORD_STYLES: Record<
  string,
  { label: string; cls: string; icon: typeof Clock }
> = {
  unpaid: {
    label: "Unpaid",
    cls: "bg-slate-100 text-slate-700 border-slate-200",
    icon: Clock,
  },
  partially_paid: {
    label: "Partially Paid",
    cls: "bg-blue-50 text-blue-700 border-blue-200",
    icon: AlertCircle,
  },
  paid: {
    label: "Paid",
    cls: "bg-emerald-50 text-emerald-700 border-emerald-200",
    icon: CheckCircle2,
  },
  pending_verification: {
    label: "Pending Verification",
    cls: "bg-amber-50 text-amber-800 border-amber-200",
    icon: ShieldCheck,
  },
  cancelled: {
    label: "Cancelled",
    cls: "bg-red-50 text-red-700 border-red-200",
    icon: XCircle,
  },
};

const PAYMENT_STYLES: Record<
  string,
  { label: string; cls: string; icon: typeof Clock }
> = {
  completed: {
    label: "Completed",
    cls: "bg-emerald-50 text-emerald-700 border-emerald-200",
    icon: CheckCircle2,
  },
  pending_verification: {
    label: "Pending Verification",
    cls: "bg-amber-50 text-amber-800 border-amber-200",
    icon: ShieldCheck,
  },
  cancelled: {
    label: "Cancelled",
    cls: "bg-red-50 text-red-700 border-red-200",
    icon: XCircle,
  },
  reversed: {
    label: "Reversed",
    cls: "bg-rose-50 text-rose-700 border-rose-200",
    icon: RotateCcw,
  },
};

export function CommissionRecordStatusBadge({ status }: { status: string }) {
  const cfg = RECORD_STYLES[status] || RECORD_STYLES.unpaid;
  const Icon = cfg.icon;
  return (
    <span
      className={`inline-flex items-center gap-1 text-[11px] font-bold px-2.5 py-0.5 rounded-full border whitespace-nowrap ${cfg.cls}`}
    >
      <Icon className="w-3 h-3 shrink-0" />
      {cfg.label}
    </span>
  );
}

export function CommissionPaymentStatusBadge({ status }: { status: string }) {
  const cfg = PAYMENT_STYLES[status] || PAYMENT_STYLES.completed;
  const Icon = cfg.icon;
  return (
    <span
      className={`inline-flex items-center gap-1 text-[11px] font-bold px-2.5 py-0.5 rounded-full border whitespace-nowrap ${cfg.cls}`}
    >
      <Icon className="w-3 h-3 shrink-0" />
      {cfg.label}
    </span>
  );
}

export function BookingTypeBadge({ type }: { type: "online" | "offline" }) {
  if (type === "online") {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded-md bg-indigo-50 text-[#2D3199] border border-indigo-200">
        <Globe className="w-3 h-3" />
        Online
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-[10px] font-extrabold uppercase tracking-wider px-2 py-0.5 rounded-md bg-purple-50 text-purple-700 border border-purple-200">
      <FileSpreadsheet className="w-3 h-3" />
      Offline
    </span>
  );
}
