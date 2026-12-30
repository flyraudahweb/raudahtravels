import { jsPDF } from "jspdf";
import { autoTable } from "jspdf-autotable";
import * as XLSX from "xlsx";

/* ── Types ────────────────────────────────────────────────────────────────── */

export type CommissionRecordStatus =
  | "unpaid"
  | "partially_paid"
  | "paid"
  | "pending_verification"
  | "cancelled";

export type CommissionPaymentStatus =
  | "pending_verification"
  | "completed"
  | "cancelled"
  | "reversed";

export interface CustomPaymentMethodConfig {
  key: string;
  label: string;
  requiresReference: boolean;
  active: boolean;
}

export interface CommissionPaymentSettings {
  approvalWorkflowEnabled: boolean;
  requireDualApproval: boolean;
  approvalThresholdAmount: number;
  allowAgentPortalStatements: boolean;
  customPaymentMethods: CustomPaymentMethodConfig[];
}

export interface CommissionAccessInfo {
  access: {
    canView: boolean;
    canRecord: boolean;
    canApprove: boolean;
    canConfigure: boolean;
    roleLabel: string;
  };
  actor: {
    id: string;
    fullName: string;
    role: string;
  };
  settings: CommissionPaymentSettings;
}

export interface CommissionDashboardSummary {
  payoutTotals?: { earned: number; eligible: number; discount: number; waiting: number; disputed: number; reserved: number };
  cancelledBookingCount: number;
  cancelledBookingCommission: number;
  unpaidBookingCount: number;
  unpaidBookingCommission: number;
  totalCommissionEarned: number;
  totalCommissionAwaitingPayment: number;
  totalCommissionPaid: number;
  partiallyPaidAmount: number;
  partiallyPaidOutstanding: number;
  partiallyPaidCount: number;
  pendingPaymentsCount: number;
  unpaidRecordsCount: number;
  paidRecordsCount: number;
  pendingVerificationRecordsCount: number;
  pendingVerificationPaymentsCount: number;
  pendingVerificationTotal: number;
  completedPaymentsCount: number;
  cancelledReversedCount: number;
  totalPaidToday: number;
  totalPaidThisMonth: number;
  unreconciledCount: number;
  unreconciledAmount: number;
  activeRecordsCount: number;
  byBookingType: {
    online: { count: number; earned: number; paid: number; outstanding: number };
    offline: { count: number; earned: number; paid: number; outstanding: number };
  };
  byPaymentMethod: { method: string; label: string; count: number; total: number }[];
}

export interface CommissionRecordPaymentRef {
  commissionRecordId: string;
  allocatedAmount: number;
  paymentId: string;
  paymentNumber: string;
  paymentMethod: string;
  paymentMethodLabel: string | null;
  paymentDate: string;
  transactionReference: string | null;
  status: CommissionPaymentStatus;
  processedBy: string;
  processedByName: string;
  authorizedByName: string | null;
  reconciled: boolean;
}

export interface CommissionRecordItem {
  payoutHold?: string | null;
  possibleDiscount?: boolean;
  bookingCancelled?: boolean;
  id: string;
  commissionReference: string;
  sourceCommissionId: string | null;
  bookingType: "online" | "offline";
  agentId: string;
  agentName: string;
  agentCode: string | null;
  agentContact: string | null;
  agentEmail: string | null;
  agentPhone: string | null;
  bookingId: string | null;
  bookingReference: string;
  customerName: string | null;
  packageOrService: string | null;
  bookingAmount: number;
  commissionAmount: number;
  amountPaid: number;
  pendingVerificationAmount: number;
  outstandingBalance: number;
  availableToPay: number;
  status: CommissionRecordStatus;
  earnedAt: string;
  notes: string | null;
  cancelledReason: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  payments?: CommissionRecordPaymentRef[];
}

export interface CommissionPaymentAllocationItem {
  paymentId?: string;
  allocationId?: string;
  commissionRecordId: string;
  amount: number;
  commissionReference: string;
  bookingReference: string;
  bookingType: "online" | "offline";
  customerName?: string | null;
}

export interface CommissionPaymentItem {
  discountEvidence?: string | null;
  id: string;
  paymentNumber: string;
  agentId: string;
  agentName?: string;
  agentCode?: string | null;
  totalAmount: number;
  allocatedAmount?: number;
  paymentMethod: string;
  paymentMethodLabel: string | null;
  paymentDate: string;
  transactionReference: string | null;
  description: string | null;
  evidenceUrl: string | null;
  bankName?: string | null;
  accountNumber?: string | null;
  cashRecipientName?: string | null;
  cashVoucherNumber?: string | null;
  status: CommissionPaymentStatus;
  processedBy?: string;
  processedByName?: string;
  authorizedBy?: string | null;
  authorizedByName?: string | null;
  authorizedAt?: string | null;
  confirmedBy?: string | null;
  confirmedByName?: string | null;
  confirmedAt?: string | null;
  cancelledBy?: string | null;
  cancelledByName?: string | null;
  cancelledAt?: string | null;
  cancellationReason?: string | null;
  reconciled?: boolean;
  reconciledByName?: string | null;
  reconciledAt?: string | null;
  reconciliationReference?: string | null;
  reconciliationNotes?: string | null;
  createdAt?: string;
  allocations?: CommissionPaymentAllocationItem[];
}

export interface CommissionAuditLogItem {
  id: string;
  paymentId: string | null;
  commissionRecordId: string | null;
  agentId: string | null;
  agentName?: string | null;
  action: string;
  actorId: string | null;
  actorName: string;
  actorRole: string;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface AgentCommissionSummary {
  agentId: string;
  businessName: string;
  contactPerson: string | null;
  email: string | null;
  phone: string | null;
  agentCode: string | null;
  commissionRate: number;
  commissionType: string | null;
  agentStatus: string;
  totalRecords: number;
  onlineRecords: number;
  offlineRecords: number;
  totalEarned: number;
  totalPaid: number;
  pendingVerification: number;
  outstandingBalance: number;
  lastEarnedAt: string | null;
}

export interface AgentCommissionStatement {
  generatedAt: string;
  period: { dateFrom: string | null; dateTo: string | null };
  agent: {
    id: string;
    businessName: string;
    contactPerson: string | null;
    email: string | null;
    phone: string | null;
    agentCode: string | null;
    commissionRate: number;
    commissionType: string | null;
    status: string;
  };
  summary: {
    totalCommissionEarned: number;
    totalCommissionPaid: number;
    periodDisbursedAmount?: number;
    pendingVerificationAmount: number;
    outstandingBalance: number;
    onlineCommissionEarned: number;
    offlineCommissionEarned: number;
    recordsCount: number;
    completedPaymentsCount: number;
  };
  records: CommissionRecordItem[];
  payments: CommissionPaymentItem[];
}

export interface CommissionReportData {
  period: "daily" | "weekly" | "monthly";
  dateFrom: string;
  dateTo: string;
  timeSeries: {
    bucket: string;
    paymentCount: number;
    totalPaid: number;
    bankTransferTotal: number;
    cashTotal: number;
    otherTotal: number;
  }[];
  byAgent: {
    agentId: string;
    businessName: string;
    agentCode: string | null;
    paymentCount: number;
    totalPaid: number;
  }[];
  byStaff: {
    staffId: string;
    staffName: string;
    paymentCount: number;
    totalPaid: number;
    reconciledCount: number;
  }[];
  byPaymentMethod: {
    method: string;
    label: string;
    paymentCount: number;
    totalPaid: number;
    reconciledCount: number;
    reconciledAmount: number;
  }[];
  onlineVsOffline: {
    bookingType: "online" | "offline";
    recordsCount: number;
    totalBookingAmount: number;
    totalEarned: number;
    totalPaid: number;
    totalOutstanding: number;
  }[];
  outstandingByAgent: {
    agentId: string;
    businessName: string;
    agentCode: string | null;
    unpaidRecords: number;
    totalEarned: number;
    totalPaid: number;
    pendingVerification: number;
    outstandingBalance: number;
  }[];
  reconciliationSummary: {
    method: string;
    label: string;
    reconciledCount: number;
    reconciledTotal: number;
    unreconciledCount: number;
    unreconciledTotal: number;
  }[];
}

/* ── API Helper ───────────────────────────────────────────────────────────── */

export async function commissionApi<T>(
  url: string,
  options?: RequestInit,
): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(options?.headers || {}),
    },
    ...options,
  });
  const text = await res.text();
  let data: any = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (!res.ok) {
    throw new Error(data?.error || `Request failed (${res.status})`);
  }
  return data as T;
}

/* ── Formatters ───────────────────────────────────────────────────────────── */

export function fmtNaira(n: number | null | undefined): string {
  const val = Number(n ?? 0);
  return `₦${val.toLocaleString("en-NG", {
    minimumFractionDigits: val % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

export function fmtPdfNgn(n: number | null | undefined): string {
  const val = Number(n ?? 0);
  return `NGN ${val.toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function fmtDate(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

export function fmtDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function methodLabel(method: string, customLabel?: string | null): string {
  if (customLabel?.trim()) return customLabel.trim();
  if (method === "bank_transfer") return "Bank Transfer";
  if (method === "cash") return "Cash Payment";
  return method.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function statusLabel(status: string): string {
  const map: Record<string, string> = {
    unpaid: "Unpaid",
    partially_paid: "Partially Paid",
    paid: "Paid",
    pending_verification: "Pending Verification",
    completed: "Completed",
    cancelled: "Cancelled",
    reversed: "Reversed",
  };
  return map[status] || status;
}

/* ── Excel & CSV Exports ──────────────────────────────────────────────────── */

function downloadCsv(rows: Record<string, unknown>[], filename: string) {
  if (rows.length === 0) return;
  const headers = Object.keys(rows[0]);
  const esc = (v: unknown) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [
    headers.map(esc).join(","),
    ...rows.map((r) => headers.map((h) => esc(r[h])).join(",")),
  ].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function exportCommissionRecords(
  records: CommissionRecordItem[],
  format: "csv" | "xlsx",
) {
  const rows = records.map((r) => ({
    "Commission Ref": r.commissionReference,
    "Agent Name": r.agentName,
    "Agent Code": r.agentCode || "",
    "Booking Ref": r.bookingReference,
    "Booking Type": r.bookingType === "online" ? "Online" : "Offline",
    "Customer / Passenger": r.customerName || "",
    "Package / Service": r.packageOrService || "",
    "Booking Amount (NGN)": r.bookingAmount,
    "Commission Recorded (NGN)": r.commissionAmount,
    "Eligible (NGN)": r.possibleDiscount ? 0 : r.availableToPay,
    "Payout hold": r.payoutHold || (r.possibleDiscount && r.availableToPay > 0 ? "Check discount" : ""),
    "Amount Paid (NGN)": r.amountPaid,
    "Pending Verification (NGN)": r.pendingVerificationAmount,
    "Outstanding Balance (NGN)": r.outstandingBalance,
    Status: statusLabel(r.status),
    "Recorded Date": fmtDate(r.earnedAt),
    Notes: r.notes || "",
  }));

  const stamp = new Date().toISOString().slice(0, 10);
  if (format === "csv") {
    downloadCsv(rows, `raudah-commission-records-${stamp}.csv`);
    return;
  }
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, "Commission Records");
  XLSX.writeFile(wb, `raudah-commission-records-${stamp}.xlsx`);
}

export function exportCommissionPayments(
  payments: CommissionPaymentItem[],
  format: "csv" | "xlsx",
) {
  const rows = payments.map((p) => ({
    "Payment Number": p.paymentNumber,
    Agent: p.agentName || "",
    "Agent Code": p.agentCode || "",
    "Amount (NGN)": p.totalAmount,
    "Payment Method": methodLabel(p.paymentMethod, p.paymentMethodLabel),
    "Payment Date": fmtDateTime(p.paymentDate),
    "Transaction Reference": p.transactionReference || "",
    "Cash Recipient": p.cashRecipientName || "",
    "Cash Voucher": p.cashVoucherNumber || "",
    Status: statusLabel(p.status),
    "Processed By": p.processedByName || "",
    "Authorized By": p.authorizedByName || "",
    "Confirmed By": p.confirmedByName || "",
    Reconciled: p.reconciled ? "Yes" : "No",
    "Reconciliation Ref": p.reconciliationReference || "",
    "Cancellation / Reversal Reason": p.cancellationReason || "",
    "Booking References": (p.allocations || [])
      .map((a) => `${a.bookingReference} (${a.amount})`)
      .join("; "),
  }));

  const stamp = new Date().toISOString().slice(0, 10);
  if (format === "csv") {
    downloadCsv(rows, `raudah-commission-payments-${stamp}.csv`);
    return;
  }
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, "Commission Payments");
  XLSX.writeFile(wb, `raudah-commission-payments-${stamp}.xlsx`);
}

export function exportCommissionReportWorkbook(report: CommissionReportData) {
  const wb = XLSX.utils.book_new();
  const addSheet = (name: string, rows: Record<string, unknown>[]) => {
    const ws = XLSX.utils.json_to_sheet(
      rows.length > 0 ? rows : [{ Note: "No records in selected period" }],
    );
    XLSX.utils.book_append_sheet(wb, ws, name.slice(0, 31));
  };

  addSheet(
    "Period Payments",
    report.timeSeries.map((t) => ({
      Period: t.bucket,
      "Payments Count": t.paymentCount,
      "Total Paid (NGN)": t.totalPaid,
      "Bank Transfer (NGN)": t.bankTransferTotal,
      "Cash (NGN)": t.cashTotal,
      "Other (NGN)": t.otherTotal,
    })),
  );
  addSheet(
    "Outstanding Agents",
    report.outstandingByAgent.map((a) => ({
      Agent: a.businessName,
      "Agent Code": a.agentCode || "",
      "Unpaid Records": a.unpaidRecords,
      "Total Recorded (NGN)": a.totalEarned,
      "Total Paid (NGN)": a.totalPaid,
      "Pending Verification (NGN)": a.pendingVerification,
      "Outstanding Balance (NGN)": a.outstandingBalance,
    })),
  );
  addSheet(
    "Payments By Agent",
    report.byAgent.map((a) => ({
      Agent: a.businessName,
      "Agent Code": a.agentCode || "",
      "Payment Count": a.paymentCount,
      "Total Paid (NGN)": a.totalPaid,
    })),
  );
  addSheet(
    "Payments By Staff",
    report.byStaff.map((s) => ({
      "Staff Member": s.staffName,
      "Payments Processed": s.paymentCount,
      "Total Disbursed (NGN)": s.totalPaid,
      "Reconciled Count": s.reconciledCount,
    })),
  );
  addSheet(
    "By Payment Method",
    report.byPaymentMethod.map((m) => ({
      Method: m.label,
      "Payment Count": m.paymentCount,
      "Total Paid (NGN)": m.totalPaid,
      "Reconciled Count": m.reconciledCount,
      "Reconciled Amount (NGN)": m.reconciledAmount,
    })),
  );
  addSheet(
    "Online vs Offline",
    report.onlineVsOffline.map((o) => ({
      "Booking Type": o.bookingType === "online" ? "Online Platform" : "Offline / Manual",
      Records: o.recordsCount,
      "Booking Volume (NGN)": o.totalBookingAmount,
      "Commission Recorded (NGN)": o.totalEarned,
      "Commission Paid (NGN)": o.totalPaid,
      "Outstanding (NGN)": o.totalOutstanding,
    })),
  );
  addSheet(
    "Reconciliation",
    report.reconciliationSummary.map((r) => ({
      "Payment Method": r.label,
      "Reconciled Count": r.reconciledCount,
      "Reconciled Total (NGN)": r.reconciledTotal,
      "Unreconciled Count": r.unreconciledCount,
      "Unreconciled Total (NGN)": r.unreconciledTotal,
    })),
  );

  const stamp = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(wb, `raudah-commission-report-${report.period}-${stamp}.xlsx`);
}

export function exportAgentStatementExcel(statement: AgentCommissionStatement) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet([
      { Metric: "Agent Name", Value: statement.agent.businessName },
      { Metric: "Agent Code", Value: statement.agent.agentCode || "—" },
      {
        Metric: "Statement Period",
        Value: `${statement.period.dateFrom ? fmtDate(statement.period.dateFrom) : "All Time"} to ${statement.period.dateTo ? fmtDate(statement.period.dateTo) : "Present"}`,
      },
      { Metric: "Total Commission Recorded (NGN)", Value: statement.summary.totalCommissionEarned },
      { Metric: "Total Commission Paid (NGN)", Value: statement.summary.totalCommissionPaid },
      { Metric: "Pending Verification (NGN)", Value: statement.summary.pendingVerificationAmount },
      { Metric: "Outstanding Balance (NGN)", Value: statement.summary.outstandingBalance },
    ]),
    "Summary",
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(
      statement.records.map((r) => ({
        "Commission Ref": r.commissionReference,
        "Booking Ref": r.bookingReference,
        Type: r.bookingType === "online" ? "Online" : "Offline",
        Customer: r.customerName || "",
        "Booking Amount (NGN)": r.bookingAmount,
        "Commission Recorded (NGN)": r.commissionAmount,
        "Eligible (NGN)": r.possibleDiscount ? 0 : r.availableToPay,
        "Payout hold": r.payoutHold || (r.possibleDiscount && r.availableToPay > 0 ? "Check discount" : ""),
        "Paid (NGN)": r.amountPaid,
        "Outstanding (NGN)": r.outstandingBalance,
        Status: statusLabel(r.status),
        "Recorded Date": fmtDate(r.earnedAt),
      })),
    ),
    "Commissions",
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(
      statement.payments.map((p) => ({
        "Payment #": p.paymentNumber,
        Date: fmtDateTime(p.paymentDate),
        Method: methodLabel(p.paymentMethod, p.paymentMethodLabel),
        Reference: p.transactionReference || "",
        "Amount (NGN)": p.totalAmount,
        Status: statusLabel(p.status),
        "Booking Refs": (p.allocations || []).map((a) => a.bookingReference).join(", "),
      })),
    ),
    "Payment History",
  );
  const safeName = statement.agent.businessName.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
  XLSX.writeFile(wb, `commission-statement-${safeName}-${new Date().toISOString().slice(0, 10)}.xlsx`);
}

/* ── Professional PDF Generators ──────────────────────────────────────────── */

function drawPdfHeader(doc: jsPDF, title: string, subtitle: string) {
  doc.setFillColor(28, 31, 102);
  doc.rect(0, 0, 210, 42, "F");
  doc.setFillColor(255, 59, 0);
  doc.rect(0, 42, 210, 2, "F");

  doc.setTextColor(255, 255, 255);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(10);
  doc.text("RAUDAH TRAVELS & TOURS (FLYRAUDAH)", 14, 14);
  doc.setFontSize(20);
  doc.text(title, 14, 26);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9.5);
  doc.text(subtitle, 14, 35);
}

function ensurePdfSectionY(doc: jsPDF, nextY: number, minRemaining = 38): number {
  if (nextY > 282 - minRemaining) {
    doc.addPage();
    return 20;
  }
  return nextY;
}

function addPdfFooters(doc: jsPDF, docTitle: string) {
  const totalPages = doc.getNumberOfPages();
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setDrawColor(226, 232, 240);
    doc.line(14, 282, 196, 282);
    doc.setTextColor(100, 116, 139);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.text(
      `FlyRaudah Finance · ${docTitle} · Generated ${fmtDateTime(new Date().toISOString())}`,
      14,
      287,
    );
    doc.text(`Page ${i} of ${totalPages}`, 196, 287, { align: "right" });
  }
}

export function downloadAgentCommissionStatementPdf(
  statement: AgentCommissionStatement,
) {
  const doc = new jsPDF({ compress: true });
  const periodLabel =
    statement.period.dateFrom || statement.period.dateTo
      ? `Period: ${statement.period.dateFrom ? fmtDate(statement.period.dateFrom) : "Beginning"} to ${statement.period.dateTo ? fmtDate(statement.period.dateTo) : "Present"}`
      : "Statement Period: All Time";

  doc.setProperties({
    title: `Commission Statement - ${statement.agent.businessName}`,
    creator: "FlyRaudah Commission Payment System",
  });

  drawPdfHeader(doc, "Agent Commission Statement", periodLabel);

  // Agent & Summary table
  autoTable(doc, {
    startY: 50,
    margin: { left: 14, right: 14 },
    theme: "plain",
    styles: { fontSize: 9, cellPadding: 2.2 },
    body: [
      [
        { content: "Agency / Agent:", styles: { fontStyle: "bold", textColor: [28, 31, 102] } },
        statement.agent.businessName,
        { content: "Agent Code:", styles: { fontStyle: "bold", textColor: [28, 31, 102] } },
        statement.agent.agentCode || "N/A",
      ],
      [
        { content: "Contact Person:", styles: { fontStyle: "bold", textColor: [28, 31, 102] } },
        statement.agent.contactPerson || "—",
        { content: "Email / Phone:", styles: { fontStyle: "bold", textColor: [28, 31, 102] } },
        [statement.agent.email, statement.agent.phone].filter(Boolean).join(" / ") || "—",
      ],
    ],
  });

  // Financial Summary KPI Grid
  const afterInfoY = (doc as any).lastAutoTable.finalY + 4;
  autoTable(doc, {
    startY: afterInfoY,
    margin: { left: 14, right: 14 },
    theme: "grid",
    headStyles: { fillColor: [45, 49, 153], textColor: 255, fontSize: 8.5 },
    bodyStyles: { fontSize: 9.5, fontStyle: "bold", textColor: [15, 23, 42] },
    head: [
      [
        "Total Recorded",
        "Total Paid",
        "Pending Verification",
        "Outstanding Balance",
      ],
    ],
    body: [
      [
        fmtPdfNgn(statement.summary.totalCommissionEarned),
        fmtPdfNgn(statement.summary.totalCommissionPaid),
        fmtPdfNgn(statement.summary.pendingVerificationAmount),
        fmtPdfNgn(statement.summary.outstandingBalance),
      ],
    ],
  });

  // Commission Records Section
  const afterKpiY = (doc as any).lastAutoTable.finalY + 8;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(28, 31, 102);
  doc.text("1. Commission Records & Balances", 14, afterKpiY);

  autoTable(doc, {
    startY: afterKpiY + 3,
    margin: { left: 14, right: 14, bottom: 20 },
    theme: "striped",
    styles: { fontSize: 7.8, cellPadding: 2.5, overflow: "linebreak" },
    headStyles: { fillColor: [28, 31, 102], textColor: 255 },
    head: [
      [
        "Comm. Ref",
        "Booking Ref",
        "Type",
        "Customer",
        "Recorded Date",
        "Recorded",
        "Paid",
        "Balance",
        "Status",
      ],
    ],
    body:
      statement.records.length > 0
        ? statement.records.map((r) => [
            r.commissionReference,
            r.bookingReference,
            r.bookingType === "online" ? "Online" : "Offline",
            r.customerName || "—",
            fmtDate(r.earnedAt),
            fmtPdfNgn(r.commissionAmount),
            fmtPdfNgn(r.amountPaid),
            fmtPdfNgn(r.outstandingBalance),
            r.payoutHold ? `${statusLabel(r.status)} - on hold` : r.possibleDiscount && r.availableToPay > 0 ? "Check discount" : statusLabel(r.status),
          ])
        : [["No commission records in this period", "", "", "", "", "", "", "", ""]],
  });

  // Payment History Section
  const afterRecordsY = ensurePdfSectionY(
    doc,
    (doc as any).lastAutoTable.finalY + 10,
  );
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(28, 31, 102);
  doc.text("2. Commission Payment History", 14, afterRecordsY);

  autoTable(doc, {
    startY: afterRecordsY + 3,
    margin: { left: 14, right: 14, bottom: 20 },
    theme: "striped",
    styles: { fontSize: 7.8, cellPadding: 2.5, overflow: "linebreak" },
    headStyles: { fillColor: [16, 128, 90], textColor: 255 },
    head: [
      [
        "Payment #",
        "Date",
        "Method",
        "Reference",
        "Bookings Covered",
        "Amount",
        "Status",
      ],
    ],
    body:
      statement.payments.length > 0
        ? statement.payments.map((p) => [
            p.paymentNumber,
            fmtDate(p.paymentDate),
            methodLabel(p.paymentMethod, p.paymentMethodLabel),
            p.transactionReference || p.cashVoucherNumber || "—",
            (p.allocations || []).map((a) => a.bookingReference).join(", ") || "—",
            fmtPdfNgn(p.totalAmount),
            statusLabel(p.status),
          ])
        : [["No commission payments recorded in this period", "", "", "", "", "", ""]],
  });

  addPdfFooters(doc, `Commission Statement (${statement.agent.businessName})`);
  const safeName = statement.agent.businessName
    .replace(/[^a-z0-9]+/gi, "-")
    .toLowerCase();
  doc.save(
    `raudah-commission-statement-${safeName}-${new Date().toISOString().slice(0, 10)}.pdf`,
  );
}

export function downloadCommissionFinancialReportPdf(
  report: CommissionReportData,
) {
  const doc = new jsPDF({ compress: true });
  doc.setProperties({
    title: "FlyRaudah Commission Financial & Reconciliation Report",
    creator: "FlyRaudah Commission Payment System",
  });

  drawPdfHeader(
    doc,
    "Commission Financial Report",
    `Cadence: ${report.period.toUpperCase()} · Range: ${fmtDate(report.dateFrom)} to ${fmtDate(report.dateTo)}`,
  );

  // 1. Online vs Offline
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(28, 31, 102);
  doc.text("1. Online vs. Offline Booking Commissions", 14, 52);

  autoTable(doc, {
    startY: 55,
    margin: { left: 14, right: 14 },
    theme: "striped",
    styles: { fontSize: 8.5, cellPadding: 2.5 },
    headStyles: { fillColor: [28, 31, 102] },
    head: [["Channel", "Records", "Booking Value", "Commission Recorded", "Paid", "Outstanding"]],
    body:
      report.onlineVsOffline.length > 0
        ? report.onlineVsOffline.map((o) => [
            o.bookingType === "online" ? "Online Platform" : "Offline / Manual",
            String(o.recordsCount),
            fmtPdfNgn(o.totalBookingAmount),
            fmtPdfNgn(o.totalEarned),
            fmtPdfNgn(o.totalPaid),
            fmtPdfNgn(o.totalOutstanding),
          ])
        : [["No data in selected period", "", "", "", "", ""]],
  });

  // 2. Payment Method & Reconciliation
  const y2 = ensurePdfSectionY(doc, (doc as any).lastAutoTable.finalY + 9);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(28, 31, 102);
  doc.text("2. Payments by Method & Reconciliation Status", 14, y2);

  autoTable(doc, {
    startY: y2 + 3,
    margin: { left: 14, right: 14 },
    theme: "striped",
    styles: { fontSize: 8.5, cellPadding: 2.5 },
    headStyles: { fillColor: [45, 49, 153] },
    head: [["Method", "Reconciled #", "Reconciled Total", "Unreconciled #", "Unreconciled Total"]],
    body:
      report.reconciliationSummary.length > 0
        ? report.reconciliationSummary.map((r) => [
            r.label,
            String(r.reconciledCount),
            fmtPdfNgn(r.reconciledTotal),
            String(r.unreconciledCount),
            fmtPdfNgn(r.unreconciledTotal),
          ])
        : [["No completed payments in selected period", "", "", "", ""]],
  });

  // 3. Outstanding Agent Commissions
  const y3 = ensurePdfSectionY(doc, (doc as any).lastAutoTable.finalY + 9);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(28, 31, 102);
  doc.text("3. Outstanding Agent Commissions", 14, y3);

  autoTable(doc, {
    startY: y3 + 3,
    margin: { left: 14, right: 14, bottom: 20 },
    theme: "striped",
    styles: { fontSize: 8.5, cellPadding: 2.5 },
    headStyles: { fillColor: [180, 83, 9] },
    head: [["Agent", "Unpaid Records", "Recorded", "Paid", "Pending Verif.", "Outstanding"]],
    body:
      report.outstandingByAgent.length > 0
        ? report.outstandingByAgent.map((a) => [
            a.businessName,
            String(a.unpaidRecords),
            fmtPdfNgn(a.totalEarned),
            fmtPdfNgn(a.totalPaid),
            fmtPdfNgn(a.pendingVerification),
            fmtPdfNgn(a.outstandingBalance),
          ])
        : [["All agent commissions are settled", "", "", "", "", ""]],
  });

  // 4. Payments by Staff Member
  const y4 = ensurePdfSectionY(doc, (doc as any).lastAutoTable.finalY + 9);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.setTextColor(28, 31, 102);
  doc.text("4. Disbursements by Staff Member", 14, y4);

  autoTable(doc, {
    startY: y4 + 3,
    margin: { left: 14, right: 14, bottom: 20 },
    theme: "striped",
    styles: { fontSize: 8.5, cellPadding: 2.5 },
    headStyles: { fillColor: [16, 128, 90] },
    head: [["Staff Member", "Payments Processed", "Total Disbursed", "Reconciled"]],
    body:
      report.byStaff.length > 0
        ? report.byStaff.map((s) => [
            s.staffName,
            String(s.paymentCount),
            fmtPdfNgn(s.totalPaid),
            String(s.reconciledCount),
          ])
        : [["No payments processed in selected period", "", "", ""]],
  });

  addPdfFooters(doc, "Commission Financial Report");
  doc.save(
    `raudah-commission-financial-report-${report.period}-${new Date().toISOString().slice(0, 10)}.pdf`,
  );
}
