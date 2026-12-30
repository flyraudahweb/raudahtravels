import { portraitCrop, portraitAspect } from "@/lib/portrait";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearch } from "wouter";
import ReactCrop, { type Crop, type PercentCrop } from "react-image-crop";
import "react-image-crop/dist/ReactCrop.css";
import {
  listAiRegistrations, getAiRegistration, updateAiRegistration, approveAiRegistration, rejectAiRegistration,
  retryAiRegistrationExtraction, getAiRegistrationStats, listFailedAiRegistrationJobs, retryAiRegistrationJob, skipAiRegistrationJob, purgeAiRegistrationMedia,
  type AiRegistrationApproval, type AiRegistrationReviewFields,
} from "@workspace/api-client-react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  CheckCircle2, XCircle, Clock, ChevronDown, ChevronUp,
  MessageCircle, Send, RefreshCw, ShieldAlert, Crop as CropIcon, Check, RotateCcw,
  Link2, Briefcase, ShieldCheck, User as UserIcon, CreditCard, Copy, ExternalLink, Eye, Lock, Sparkles, Wallet,
  ClipboardList, FileCheck2, ArrowRightLeft, StickyNote, Megaphone,
} from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { useToast } from "@/hooks/use-toast";
import { uploadFile } from "@/lib/upload";
import ChannelRegistrationCard from "@/components/ChannelRegistrationCard";
import ChannelConversationsInbox from "@/components/admin/ChannelConversationsInbox";
import ChannelBulkMessagePanel from "@/components/admin/ChannelBulkMessagePanel";
import WalletApprovals from "@/components/booking/WalletApprovals";
import { SpecialRequestSelector } from "@/components/booking/SpecialRequestSelector";
import {
  parseSpecialRequestAddons,
  parseBookingSpecialRequests,
  calculateSpecialRequestsTotal,
  type SpecialRequestAddonSnapshot,
} from "@/lib/specialRequests";
import { bookingSchedule } from "@/lib/package-registration";

/* ── Types ─────────────────────────────────────────────────────────────── */

interface BBox {
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
}

interface DepartmentLogEntry {
  id?: string;
  type: "visa" | "passport" | "handoff" | "note" | string;
  actorId?: string;
  actorName?: string;
  department?: string;
  targetDepartment?: string;
  status?: string;
  note?: string;
  createdAt: string;
}

interface BookingPaymentSummary {
  id: string;
  reference: string;
  status: string;
  totalPrice: number;
  amountPaid: number;
  balanceNgn: number;
  packageId: string;
  packageName?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  agentCode?: string | null;
  registeredByStaffId?: string | null;
  walletRequested?: boolean;
  isArchived?: boolean;
  passportStatus?: string | null;
  passportStatusNotes?: string | null;
  visaStatus?: string | null;
  visaNumber?: string | null;
  roomPreference?: string | null;
  specialRequests?: string | null;
  specialRequestAddons?: SpecialRequestAddonSnapshot[];
  specialRequestTotal?: number;
  departmentLogs?: DepartmentLogEntry[];
}

interface WalletApprovalSummary {
  status: "none" | "requested" | "approved" | "expired" | "spent";
  approvalId: string | null;
  expiresAt: string | null;
  amount: number | null;
  canCurrentStaffCharge: boolean;
}

interface AgentOption {
  id: string;
  businessName?: string | null;
  companyName?: string | null;
  agentCode?: string | null;
  status?: string | null;
  commissionRate?: string | number | null;
  commissionType?: string | null;
}

interface ActivePaymentLinkSummary {
  checkoutUrl: string;
  reference: string;
  amountNgn: number;
  expiresAt?: string | null;
  status?: string;
  createdAt?: string;
  expired?: boolean;
  reused?: boolean;
}

interface AiSubmission {
  id: string;
  sessionId: string;
  snapshot: Record<string, any>;
  reviewData?: Record<string, any> | null;
  passportImageR2Key?: string | null;
  extractionProvider?: "gemini" | "mistral" | "manual" | null;
  duplicateStatus?: "no_duplicate_detected" | "possible_duplicate" | "duplicate_confirmed" | null;
  duplicateMatches?: Array<{ source: string; id: string; reason: string; fullName?: string | null }>;
  status: "pending_review" | "approved" | "rejected";
  rejectionReason?: string | null;
  bookingId?: string | null;
  createdAt: string;
  channel?: "whatsapp" | "telegram";
  displayName?: string | null;
  phone?: string | null;
  actorRole?: string | null;
  actorName?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  packageName?: string | null;
  autoApproved?: boolean;
  agentInstantBooked?: boolean;
  needsPassportSpotCheck?: boolean;
  passportSpotCheckedAt?: string | null;
  autoApproveFallbackReason?: string | null;
  booking?: BookingPaymentSummary | null;
  packageDate?: {
    id: string;
    outbound: string;
    returnDate?: string | null;
    outboundRoute?: string | null;
    returnRoute?: string | null;
    airline?: string | null;
    status?: string | null;
  } | null;
  activePaymentLink?: ActivePaymentLinkSummary | null;
  walletApproval?: WalletApprovalSummary | null;
}

interface AiSubmissionDetail {
  submission: AiSubmission;
  session: {
    id: string;
    channel: string;
    channelUserId?: string;
    displayName?: string | null;
    phone?: string | null;
    telegramUsername?: string | null;
    extractionResult?: { faceBoundingBox?: BBox | null } | null;
  };
  booking?: BookingPaymentSummary | null;
  packageDate?: {
    id: string;
    outbound: string;
    returnDate?: string | null;
    outboundRoute?: string | null;
    returnRoute?: string | null;
    airline?: string | null;
    status?: string | null;
  } | null;
  activePaymentLink?: ActivePaymentLinkSummary | null;
  walletApproval?: WalletApprovalSummary | null;
  canCurrentStaffRequestWallet?: boolean;
  passportImageUrl: string | null;
  passportHistory?: {
    found: boolean;
    previousCount: number;
    nextRegistrationNumber: number;
    ordinalLabel: string;
    latestRecord: {
      bookingId: string;
      reference: string | null;
      fullName: string | null;
      firstName: string | null;
      lastName: string | null;
      gender: string | null;
      dateOfBirth: string | null;
      nationality: string | null;
      phone: string | null;
      email: string | null;
      passportNumber: string | null;
      passportExpiry: string | null;
      packageName: string | null;
      status: string;
      createdAt: string;
    } | null;
  } | null;
  audit: Array<{ id: string; event: string; actor: string; metadata?: any; createdAt: string }>;
}

interface PackageDateOption {
  id: string;
  outbound: string;
  returnDate?: string | null;
  outboundRoute?: string | null;
  returnRoute?: string | null;
  airline?: string | null;
  status?: string;
}

interface PackageOption {
  id: string;
  name: string;
  type: string;
  price?: number | string | null;
  packageDates?: PackageDateOption[];
}

function formatReviewFlightLabel(d: {
  outbound: string;
  returnDate?: string | null;
  outboundRoute?: string | null;
  airline?: string | null;
}): string {
  const fmt = (raw?: string | null) => {
    if (!raw) return "";
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
    if (!m) return raw;
    const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return Number.isNaN(dt.getTime())
      ? raw
      : dt.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  };
  const range = d.returnDate ? `${fmt(d.outbound)} – ${fmt(d.returnDate)}` : fmt(d.outbound);
  const route = d.outboundRoute?.replace(/\s*-\s*/g, " → ") || null;
  return [range, route, d.airline].filter(Boolean).join(" · ");
}

/* ── Config ────────────────────────────────────────────────────────────── */

const STATUS_CONFIG: Record<string, { label: string; icon: any; cls: string }> = {
  pending_review: { label: "Pending Review", icon: Clock, cls: "bg-amber-50 text-amber-700 border-amber-200" },
  approved: { label: "Approved", icon: CheckCircle2, cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  rejected: { label: "Rejected", icon: XCircle, cls: "bg-red-50 text-red-700 border-red-200" },
};

const DUPLICATE_CONFIG: Record<string, { label: string; cls: string }> = {
  no_duplicate_detected: { label: "No Duplicate", cls: "bg-[#F1F5F9] text-[#64748B] border-[#E2E8F0]" },
  possible_duplicate: { label: "Possible Duplicate", cls: "bg-orange-50 text-orange-700 border-orange-200" },
  duplicate_confirmed: { label: "Duplicate Confirmed", cls: "bg-red-50 text-red-700 border-red-200" },
};

const PASSPORT_STATUS_BADGES: Record<string, { label: string; cls: string }> = {
  pending:           { label: "Pending",       cls: "bg-slate-50 text-slate-700 border-slate-200" },
  received:          { label: "Received",      cls: "bg-sky-50 text-sky-700 border-sky-200" },
  verified:          { label: "Verified",      cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  submitted_embassy: { label: "At Embassy",    cls: "bg-indigo-50 text-indigo-700 border-indigo-200" },
  issue_flagged:     { label: "Issue Flagged", cls: "bg-red-50 text-red-700 border-red-200" },
  returned:          { label: "Returned",      cls: "bg-teal-50 text-teal-700 border-teal-200" },
};

const VISA_STATUS_BADGES: Record<string, { label: string; cls: string }> = {
  awaiting_payment: { label: "Awaiting Payment", cls: "bg-slate-50 text-slate-700 border-slate-200" },
  pending:          { label: "Pending",          cls: "bg-amber-50 text-amber-700 border-amber-200" },
  submitted:        { label: "Submitted",        cls: "bg-sky-50 text-sky-700 border-sky-200" },
  processing:       { label: "Processing",       cls: "bg-indigo-50 text-indigo-700 border-indigo-200" },
  approved:         { label: "Approved",         cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  rejected:         { label: "Rejected",         cls: "bg-red-50 text-red-700 border-red-200" },
};

const DEPT_LABELS: Record<string, string> = {
  registration: "Registration",
  passport: "Passport Dept",
  visa: "Visa Dept",
  finance: "Finance",
  operations: "Operations",
};

function formatStatusBadge(
  status: string | null | undefined,
  map: Record<string, { label: string; cls: string }>,
): { label: string; cls: string } | null {
  if (!status) return null;
  const key = status.trim().toLowerCase();
  if (!key) return null;
  return (
    map[key] ?? {
      label: key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
      cls: "bg-slate-50 text-slate-700 border-slate-200",
    }
  );
}

type WorkspaceTab = "registrations" | "conversations" | "broadcast";

function parseWorkspaceParams(searchStr: string): {
  tab: WorkspaceTab;
  sessionId: string | null;
} {
  const params = new URLSearchParams(searchStr.startsWith("?") ? searchStr : `?${searchStr}`);
  const rawTab = params.get("tab");
  const session = params.get("session")?.trim() || null;
  const tab: WorkspaceTab =
    rawTab === "broadcast"
      ? "broadcast"
      : rawTab === "conversations" || (!rawTab && Boolean(session))
        ? "conversations"
        : "registrations";
  return { tab, sessionId: session };
}

const FIELD_LABELS: Record<string, string> = {
  fullName: "Full Name", phone: "Phone", email: "Email", passportNumber: "Passport No.",
  nationality: "Nationality", dateOfBirth: "Date of Birth", gender: "Gender",
  passportExpiry: "Passport Expiry", packageId: "Package",
};

interface AttributionBadge {
  label: string;
  cls: string;
  Icon: typeof UserIcon;
}

function formatAgentLabel(agent: AgentOption): string {
  const name = (agent.businessName || agent.companyName || "Unnamed Agent").trim();
  return agent.agentCode ? `${name} (${agent.agentCode})` : name;
}

function formatNotifiedChannels(channels?: string[]): string {
  const cleaned = (channels || [])
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean)
    .map((c) => {
      if (c === "whatsapp") return "WhatsApp";
      if (c === "telegram") return "Telegram";
      if (c === "portal" || c === "agent_portal" || c === "in_app") return "Agent Portal";
      if (c === "email") return "Email";
      return c.charAt(0).toUpperCase() + c.slice(1);
    });
  const unique = Array.from(new Set(["Agent Portal", ...cleaned]));
  if (unique.length === 1) return "their Agent Portal (and WhatsApp/Telegram if linked)";
  if (unique.length === 2) return `their ${unique[0]} and ${unique[1]}`;
  return `their ${unique.slice(0, -1).join(", ")}, and ${unique[unique.length - 1]}`;
}

function getAttributionBadges(
  s: AiSubmission,
  bookingOverride?: BookingPaymentSummary | null,
  agentNameOverride?: string | null,
): AttributionBadge[] {
  const snap = s.snapshot || {};
  const rev = s.reviewData || {};
  const booking = bookingOverride ?? s.booking ?? null;
  const role = String(s.actorRole || snap.actorRole || "user").toLowerCase();
  const actorName = String(s.actorName || snap.actorName || "").trim();
  const explicitlyCleared = !booking && typeof rev.agentId === "string" && rev.agentId.trim() === "";
  const resolvedAgentName =
    agentNameOverride !== undefined && agentNameOverride !== null
      ? agentNameOverride.trim()
      : explicitlyCleared
        ? ""
        : String(booking?.agentName || s.agentName || rev.agentName || snap.agentName || "").trim();

  if (role === "agent") {
    return [
      {
        label: `Agent: ${resolvedAgentName || actorName || "Partner"}`,
        cls: "bg-purple-50 text-purple-700 border-purple-200",
        Icon: Briefcase,
      },
    ];
  }
  if (role === "staff") {
    const badges: AttributionBadge[] = [
      {
        label: `Staff: ${actorName || "Team"}`,
        cls: "bg-[#EEF0FF] text-[#2D3199] border-[#C7CCF5]",
        Icon: ShieldCheck,
      },
    ];
    if (resolvedAgentName) {
      badges.push({
        label: `For Agent: ${resolvedAgentName}`,
        cls: "bg-purple-50 text-purple-700 border-purple-200",
        Icon: Briefcase,
      });
    }
    return badges;
  }
  const badges: AttributionBadge[] = [
    {
      label: "Pilgrim",
      cls: "bg-slate-50 text-slate-600 border-slate-200",
      Icon: UserIcon,
    },
  ];
  if (resolvedAgentName) {
    badges.push({
      label: `For Agent: ${resolvedAgentName}`,
      cls: "bg-purple-50 text-purple-700 border-purple-200",
      Icon: Briefcase,
    });
  }
  return badges;
}

/* ── Passport Auto-Crop Helpers ────────────────────────────────────────── */

function calculateInitialCrop(bbox: BBox | null | undefined, W: number, H: number): { crop: PercentCrop; usingAi: boolean } {
  return { crop: portraitCrop(bbox, W, H), usingAi: Boolean(bbox) };
}

function generateCroppedImage(image: HTMLImageElement, crop: Crop): string {
  const scaleX = image.naturalWidth / image.width;
  const scaleY = image.naturalHeight / image.height;
  const isPercent = (crop as PercentCrop).unit === "%";
  const pxX = isPercent ? (crop.x / 100) * image.width : crop.x;
  const pxY = isPercent ? (crop.y / 100) * image.height : crop.y;
  const pxW = isPercent ? (crop.width / 100) * image.width : crop.width;
  const pxH = isPercent ? (crop.height / 100) * image.height : crop.height;
  if (pxW <= 1 || pxH <= 1) return "";

  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = Math.max(1, Math.round(pxW * scaleX));
  srcCanvas.height = Math.max(1, Math.round(pxH * scaleY));
  const ctx = srcCanvas.getContext("2d");
  if (!ctx) return "";
  ctx.drawImage(
    image,
    pxX * scaleX,
    pxY * scaleY,
    pxW * scaleX,
    pxH * scaleY,
    0,
    0,
    srcCanvas.width,
    srcCanvas.height,
  );

  const finalCanvas = document.createElement("canvas");
  finalCanvas.width = 400;
  finalCanvas.height = 480;
  const fCtx = finalCanvas.getContext("2d");
  if (fCtx) {
    fCtx.fillStyle = "#ffffff";
    fCtx.fillRect(0, 0, 400, 480);
    fCtx.drawImage(srcCanvas, 0, 0, srcCanvas.width, srcCanvas.height, 0, 0, 400, 480);
  }
  return finalCanvas.toDataURL("image/jpeg", 0.92);
}

function dataUrlToFile(dataUrl: string, filename: string): File {
  const [header, base64] = dataUrl.split(",");
  const mime = header.match(/:(.*?);/)?.[1] || "image/jpeg";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new File([bytes], filename, { type: mime });
}

/* ── API ───────────────────────────────────────────────────────────────── */

async function fetchSubmissions(
  status: string, page: number, channel: string, duplicateStatus: string, q: string, spotCheck?: "pending",
): Promise<{ submissions: AiSubmission[]; total: number }> {
  if (spotCheck === "pending") {
    const params = new URLSearchParams({ limit: "30", page: String(page), spotCheck: "pending" });
    if (status !== "all") params.set("status", status);
    if (channel !== "all") params.set("channel", channel);
    if (duplicateStatus !== "all") params.set("duplicateStatus", duplicateStatus);
    if (q) params.set("q", q);
    const r = await fetch(`/api/admin/ai-registrations?${params.toString()}`, { credentials: "include" });
    if (!r.ok) throw new Error("Failed to load registrations");
    const data = await r.json();
    return { submissions: (data.submissions ?? []) as AiSubmission[], total: data.total ?? 0 };
  }
  const result = await listAiRegistrations({
    limit: 30,
    page,
    status: status === "all" ? undefined : status,
    channel: channel === "all" ? undefined : channel,
    duplicateStatus: duplicateStatus === "all" ? undefined : duplicateStatus,
    q: q || undefined,
  });
  return { submissions: (result.submissions ?? []) as AiSubmission[], total: result.total ?? 0 };
}

async function markPassportSpotChecked(
  id: string,
): Promise<{ verified: boolean; passportSpotCheckedAt: string; submissionId: string }> {
  const res = await fetch(`/api/admin/ai-registrations/${encodeURIComponent(id)}/spot-check`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Could not mark passport as verified");
  return data;
}

async function fetchDetail(id: string): Promise<AiSubmissionDetail> {
  return await getAiRegistration(id) as AiSubmissionDetail;
}

async function fetchPackages(): Promise<{ packages: PackageOption[] }> {
  const r = await fetch("/api/packages?status=active&limit=100", { credentials: "include" });
  if (!r.ok) throw new Error("Failed to load packages");
  return r.json();
}

async function fetchPublicSettings(): Promise<Record<string, unknown>> {
  try {
    const r = await fetch("/api/public/settings", { credentials: "include" });
    if (!r.ok) return {};
    return (await r.json().catch(() => ({}))) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function fetchActiveAgents(): Promise<{ agents: AgentOption[] }> {
  try {
    const r = await fetch("/api/admin/agents-list", { credentials: "include" });
    if (!r.ok) return { agents: [] };
    const data = await r.json().catch(() => ({}));
    return { agents: Array.isArray(data?.agents) ? data.agents : [] };
  } catch {
    return { agents: [] };
  }
}

async function requestAgentWalletApproval(
  id: string,
): Promise<{ requested: boolean; notifiedChannels?: string[] }> {
  const res = await fetch(
    `/api/admin/ai-registrations/${encodeURIComponent(id)}/request-wallet-approval`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Could not request agent wallet approval");
  return data;
}

const updateSubmission = (id: string, data: Record<string, unknown>) =>
  updateAiRegistration(id, data as AiRegistrationReviewFields);

const approveSubmission = (id: string, data: Record<string, unknown>) =>
  approveAiRegistration(id, data as AiRegistrationApproval);

const rejectSubmission = (id: string, reason: string) =>
  rejectAiRegistration(id, { reason });

const retryExtraction = (id: string) => retryAiRegistrationExtraction(id);

async function requestPaymentLink(
  id: string,
  payload: { sendToChat: boolean; regenerate?: boolean; customMessage?: string },
): Promise<{
  paymentCheckout: ActivePaymentLinkSummary;
  sentToChat: boolean;
  channel: "whatsapp" | "telegram";
  booking: BookingPaymentSummary;
}> {
  const res = await fetch(`/api/admin/ai-registrations/${encodeURIComponent(id)}/payment-link`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Could not generate Paystack payment link");
  return data;
}

const PAYMENT_NOTE_PRESETS = [
  {
    label: "Seat Confirmation",
    text: "Please complete your full payment via Paystack to confirm and lock in your seat.",
  },
  {
    label: "Friendly Reminder",
    text: "Friendly reminder to complete your full package payment so we can begin your visa processing immediately.",
  },
  {
    label: "Urgent Cutoff",
    text: "Slots for this departure are filling fast — kindly complete your full payment today to secure your allocation.",
  },
] as const;

function formatNgn(amount: number | string | null | undefined): string {
  const n = Number(amount || 0);
  return `₦${(Number.isFinite(n) ? n : 0).toLocaleString("en-NG")}`;
}

function buildManualWhatsAppShareUrl(
  phone: string | null | undefined,
  pilgrimName: string,
  bookingRef: string,
  amountNgn: number,
  checkoutUrl: string,
  packageName?: string | null,
  customMessage?: string,
): string | null {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length < 7) return null;
  const intl = digits.startsWith("0") && digits.length === 11 ? `234${digits.slice(1)}` : digits;
  const details = [
    `• Booking Ref: ${bookingRef}`,
    ...(packageName ? [`• Package: ${packageName}`] : []),
    `• Full Amount Due: ${formatNgn(amountNgn)}`,
  ].join("\n");
  const note = customMessage?.trim() ? `\n\n${customMessage.trim()}` : "";
  const msg = `Assalamu Alaikum ${pilgrimName || "Pilgrim"},\n\nYour FlyRaudah registration is approved and ready for full payment:\n\n${details}${note}\n\nComplete your secure payment via Paystack:\n${checkoutUrl}`;
  return `https://wa.me/${intl}?text=${encodeURIComponent(msg)}`;
}

/* ── Component ─────────────────────────────────────────────────────────── */

import {BookingAttachments} from "./DocumentDelivery";
export default function AdminAiRegistrations({canSendTravelFiles=false}:{canSendTravelFiles?:boolean}={}) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const routeSearch = useSearch();
  const initialParams = parseWorkspaceParams(routeSearch || (typeof window !== "undefined" ? window.location.search : ""));
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>(initialParams.tab);
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(initialParams.sessionId);

  const syncUrlParams = (nextTab: WorkspaceTab, nextSessionId: string | null) => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    url.searchParams.set("tab", nextTab);
    if (nextTab !== "conversations") url.searchParams.delete("filter");
    if (nextTab === "conversations" && nextSessionId) {
      url.searchParams.set("session", nextSessionId);
    } else {
      url.searchParams.delete("session");
    }
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  };

  useEffect(() => {
    const parsed = parseWorkspaceParams(routeSearch);
    setWorkspaceTab(parsed.tab);
    setSelectedConversationId(parsed.sessionId);
  }, [routeSearch]);

  const handleWorkspaceTabChange = (nextTab: WorkspaceTab) => {
    setWorkspaceTab(nextTab);
    syncUrlParams(nextTab, nextTab === "conversations" ? selectedConversationId : null);
  };

  const handleSelectConversationSession = (sessionId: string | null) => {
    setSelectedConversationId(sessionId);
    syncUrlParams("conversations", sessionId);
  };

  const [page, setPage] = useState(1);
  const [channelFilter, setChannelFilter] = useState("all");
  const [duplicateFilter, setDuplicateFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("pending_review");
  const [spotCheckOnly, setSpotCheckOnly] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [connectModalOpen, setConnectModalOpen] = useState(false);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const reviewingIdRef = useRef<string | null>(null);
  reviewingIdRef.current = reviewingId;
  const [rejectReason, setRejectReason] = useState("");
  const [editedFields, setEditedFields] = useState<Record<string, string>>({});
  const [selectedPackageId, setSelectedPackageId] = useState("");
  const [selectedPackageDateId, setSelectedPackageDateId] = useState("");
  const [packageDateTouched, setPackageDateTouched] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [agentSelectionTouched, setAgentSelectionTouched] = useState(false);
  const [selectedSpecialRequestIds, setSelectedSpecialRequestIds] = useState<string[]>([]);
  const [specialRequestsTouched, setSpecialRequestsTouched] = useState(false);
  const [approvalPaymentMode, setApprovalPaymentMode] = useState<"paystack" | "wallet">("paystack");
  const [duplicateOverrideReason, setDuplicateOverrideReason] = useState("");
  const [duplicateOverrideRequired, setDuplicateOverrideRequired] = useState(false);
  const [mode, setMode] = useState<"review" | "confirm_crop" | "reject" | "approved_done">("review");
  const [approvedOutcome, setApprovedOutcome] = useState<{
    submissionId: string;
    pilgrimName: string;
    phone?: string | null;
    channel: "whatsapp" | "telegram";
    booking: BookingPaymentSummary;
    paymentCheckout: ActivePaymentLinkSummary | null;
    paymentCheckoutError?: string | null;
    walletApprovalRequested?: boolean;
    walletNotifiedChannels?: string[];
    walletPaid?: boolean;
  } | null>(null);

  // Dedicated Paystack Payment Link modal state (for Approved submissions — strictly full payment)
  const [paymentModalSub, setPaymentModalSub] = useState<AiSubmission | null>(null);
  const paymentModalSubIdRef = useRef<string | null>(null);
  paymentModalSubIdRef.current = paymentModalSub?.id ?? null;
  const paymentLinkLockRef = useRef(false);
  const [payCustomMessage, setPayCustomMessage] = useState("");
  const [generatedLink, setGeneratedLink] = useState<ActivePaymentLinkSummary | null>(null);
  const [lastSentSuccess, setLastSentSuccess] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);

  // Auto-crop & staff confirmation state
  const cropImgRef = useRef<HTMLImageElement>(null);
  const [crop, setCrop] = useState<Crop | undefined>(undefined);
  const [cropUsingAi, setCropUsingAi] = useState(false);
  const [confirmedPhotoUrl, setConfirmedPhotoUrl] = useState<string | null>(null);
  const [confirmedPreviewUrl, setConfirmedPreviewUrl] = useState<string | null>(null);
  const [isRecropping, setIsRecropping] = useState(false);
  const [isUploadingCrop, setIsUploadingCrop] = useState(false);

  const { data, isLoading, error: listError } = useQuery({
    queryKey: ["admin-ai-registrations", statusFilter, spotCheckOnly, page, channelFilter, duplicateFilter, search],
    queryFn: () =>
      fetchSubmissions(
        statusFilter,
        page,
        channelFilter,
        duplicateFilter,
        search,
        spotCheckOnly ? "pending" : undefined,
      ),
    refetchInterval: 30000,
  });
  const submissions = data?.submissions || [];

  const { data: detail, error: detailError } = useQuery({
    queryKey: ["admin-ai-registration-detail", reviewingId],
    queryFn: () => fetchDetail(reviewingId!),
    enabled: !!reviewingId,
  });

  const { data: pkgData } = useQuery({
    queryKey: ["packages-for-ai-registration"],
    queryFn: fetchPackages,
    enabled: !!reviewingId,
  });

  const { data: pubSettings, isFetched: pubSettingsLoaded } = useQuery({
    queryKey: ["public-settings-for-ai-registration"],
    queryFn: fetchPublicSettings,
    enabled: !!reviewingId,
    staleTime: 60_000,
  });

  const { data: agentsData } = useQuery({
    queryKey: ["admin-agents-list-for-ai-registration"],
    queryFn: fetchActiveAgents,
    enabled: !!reviewingId,
    retry: false,
  });
  const activeAgents = (agentsData?.agents || []).filter((a) => !a.status || a.status === "active");

  const { data: stats } = useQuery({
    queryKey: ["ai-registration-stats"],
    queryFn: () => getAiRegistrationStats(),
    refetchInterval: 30000,
  });

  const { data: failedJobs } = useQuery({
    queryKey: ["ai-registration-failed-jobs"],
    queryFn: () => listFailedAiRegistrationJobs(),
    refetchInterval: 30000,
  });

  type Notice = { id: string; kind: string; reference: string | null; retryable: boolean };
  const notices = (failedJobs as { notices?: Notice[] } | undefined)?.notices;
  const retryNotice = useMutation({
    mutationFn: async (id: string) => {
      const response = await fetch(`/api/admin/ai-registrations/notices/${encodeURIComponent(id)}/retry`, {
        method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      if (!response.ok || !(await response.json()).queued) throw new Error();
    },
    onSuccess: () => toast({ title: "Notice queued for another attempt" }),
    onError: () => toast({ title: "Unable to queue retry. Check the latest status.", variant: "destructive" }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["ai-registration-failed-jobs"] }),
  });

  const retryJob = useMutation({
    mutationFn: (id: string) => retryAiRegistrationJob(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["ai-registration-failed-jobs"] });
      qc.invalidateQueries({ queryKey: ["ai-registration-stats"] });
      toast({ title: "Delivery queued for retry" });
    },
    onError: () => toast({ title: "Job cannot be retried", variant: "destructive" }),
  });

  const skipJob = useMutation({
    mutationFn: (id: string) => skipAiRegistrationJob(id, { reason: "Staff skipped failed message from the review queue" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["ai-registration-failed-jobs"] });
      qc.invalidateQueries({ queryKey: ["ai-registration-stats"] });
      toast({ title: "Failed message skipped; conversation can continue" });
    },
    onError: () => toast({ title: "Message could not be skipped", variant: "destructive" }),
  });

  const purge = useMutation({
    mutationFn: () => purgeAiRegistrationMedia(),
    onSuccess: (result) => toast({ title: `Purged media for ${result.purged ?? 0} sessions` }),
    onError: () => toast({ title: "Media cleanup failed", variant: "destructive" }),
  });

  const save = useMutation({
    mutationFn: ({ id, data }: { id: string; data: Record<string, unknown> }) => updateSubmission(id, data),
    onSuccess: (_result, variables) => {
      qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", variables.id] });
      qc.invalidateQueries({ queryKey: ["admin-ai-registrations"] });
      toast({ title: "Changes saved" });
      if (reviewingIdRef.current === variables.id) {
        setEditedFields({});
        setSelectedPackageId("");
        setAgentSelectionTouched(false);
        setPackageDateTouched(false);
        setSpecialRequestsTouched(false);
      }
    },
    onError: (e: any) => toast({ title: "Save failed", description: e.message, variant: "destructive" }),
  });

  const approve = useMutation({
    mutationFn: ({ id, data }: { id: string; data: Record<string, unknown> }) => approveSubmission(id, data),
    onSuccess: (result: any, variables) => {
      qc.invalidateQueries({ queryKey: ["admin-ai-registrations"] });
      qc.invalidateQueries({ queryKey: ["ai-registration-stats"] });
      qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", variables.id] });
      if (result.walletApprovalRequested) {
        qc.invalidateQueries({ queryKey: ["wallet-approvals"] });
      }
      const b = result.booking;
      const totalPrice = Number(b?.totalPrice || 0);
      const amountPaid = Number(b?.amountPaid || 0);
      const balanceNgn = Math.max(0, Number((totalPrice - amountPaid).toFixed(2)));
      const channel = (detail?.session?.channel === "whatsapp" ? "whatsapp" : "telegram") as "whatsapp" | "telegram";
      const pilgrimName = String(mergedData.fullName || detail?.submission?.displayName || "Pilgrim");
      const phone = String(mergedData.phone || detail?.session?.phone || "");
      const resolvedBookingAgentId = b?.agentId || effectiveAgentId || null;
      const matchedAgent = resolvedBookingAgentId
        ? activeAgents.find((a) => a.id === resolvedBookingAgentId)
        : undefined;
      const resolvedBookingAgentName =
        b?.agentName ||
        matchedAgent?.businessName ||
        matchedAgent?.companyName ||
        (resolvedBookingAgentId ? selectedAgentDisplayName : null) ||
        null;
      if (reviewingIdRef.current === variables.id) {
        setDuplicateOverrideRequired(false);
        setApprovedOutcome({
          submissionId: variables.id,
          pilgrimName,
          phone,
          channel,
          booking: {
            id: b?.id || "",
            reference: b?.reference || "",
            status: b?.status || "pending",
            totalPrice,
            amountPaid,
            balanceNgn,
            packageId: b?.packageId || "",
            packageName: b?.packageName || packages.find((p) => p.id === b?.packageId)?.name || null,
            agentId: resolvedBookingAgentId,
            agentName: resolvedBookingAgentName,
            agentCode: b?.agentCode || matchedAgent?.agentCode || null,
            registeredByStaffId: b?.registeredByStaffId || null,
            walletRequested: Boolean(b?.walletRequested || result.walletApprovalRequested),
          },
          paymentCheckout: result.paymentCheckout || null,
          paymentCheckoutError: result.paymentCheckoutError || null,
          walletApprovalRequested: Boolean(result.walletApprovalRequested),
          walletNotifiedChannels: Array.isArray(result.walletNotifiedChannels) ? result.walletNotifiedChannels : undefined,
          walletPaid: false,
        });
        setMode("approved_done");
      }
      const payNote = result.walletApprovalRequested
        ? " Agent wallet approval requested."
        : result.paymentCheckout
          ? ` Paystack payment link sent in ${channel === "whatsapp" ? "WhatsApp" : "Telegram"}.`
          : result.paymentCheckoutError
            ? ` (${result.paymentCheckoutError})`
            : "";
      toast({
        title: "Registration approved",
        description: `Booking ${b?.reference || ""} created.${payNote}`,
      });
    },
    onError: (e: any, variables) => {
      qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", variables.id] });
      const status = e?.status ?? e?.response?.status;
      const errText = String(e?.data?.error || e?.data?.message || e?.message || "");
      const isDuplicateError =
        (status === 409 && /duplicate|override/i.test(errText)) ||
        /duplicate confirmed|override reason/i.test(errText);
      if (isDuplicateError && reviewingIdRef.current === variables.id) {
        setDuplicateOverrideRequired(true);
        setMode("review");
      }
      toast({ title: "Approval failed", description: errText || "Could not approve registration", variant: "destructive" });
    },
  });

  const requestWalletApprovalMutation = useMutation({
    mutationFn: (id: string) => requestAgentWalletApproval(id),
    onSuccess: (result, id) => {
      qc.invalidateQueries({ queryKey: ["admin-ai-registrations"] });
      qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", id] });
      qc.invalidateQueries({ queryKey: ["wallet-approvals"] });
      toast({
        title: "Agent wallet approval requested",
        description: `The agent was notified via ${formatNotifiedChannels(result.notifiedChannels)}.`,
      });
    },
    onError: (e: any) => {
      toast({
        title: "Wallet approval request failed",
        description: e?.message || "Could not request agent wallet approval",
        variant: "destructive",
      });
    },
  });

  const spotCheckMutation = useMutation({
    mutationFn: (id: string) => markPassportSpotChecked(id),
    onSuccess: (_result, id) => {
      qc.invalidateQueries({ queryKey: ["admin-ai-registrations"] });
      qc.invalidateQueries({ queryKey: ["ai-registration-stats"] });
      qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", id] });
      toast({
        title: "Passport spot-check completed",
        description: "This auto-approved booking has been marked as verified by staff.",
      });
    },
    onError: (e: any) => {
      toast({
        title: "Spot-check failed",
        description: e?.message || "Could not verify passport spot-check",
        variant: "destructive",
      });
    },
  });

  const paymentLinkMutation = useMutation({
    mutationFn: ({
      id,
      payload,
    }: {
      id: string;
      payload: { sendToChat: boolean; regenerate?: boolean; customMessage?: string };
    }) => requestPaymentLink(id, payload),
    onSuccess: (result, variables) => {
      qc.invalidateQueries({ queryKey: ["admin-ai-registrations"] });
      qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", variables.id] });
      qc.invalidateQueries({ queryKey: ["wallet-approvals"] });
      const channelLabel = result.channel === "whatsapp" ? "WhatsApp" : "Telegram";
      if (paymentModalSubIdRef.current === variables.id) {
        setGeneratedLink(result.paymentCheckout);
        setLastSentSuccess(
          result.sentToChat
            ? `Full payment link (${formatNgn(result.paymentCheckout.amountNgn)}) queued for ${channelLabel}.`
            : `Full payment link (${formatNgn(result.paymentCheckout.amountNgn)}) is ready to copy or share.`,
        );
        setPaymentModalSub((prev) =>
          prev && prev.id === variables.id
            ? {
                ...prev,
                booking: result.booking,
                activePaymentLink: result.paymentCheckout,
              }
            : prev,
        );
      }
      setApprovedOutcome((prev) =>
        prev && prev.submissionId === variables.id
          ? {
              ...prev,
              booking: {
                ...prev.booking,
                ...result.booking,
                agentName: result.booking.agentName ?? prev.booking.agentName,
                agentCode: result.booking.agentCode ?? prev.booking.agentCode,
              },
              paymentCheckout: result.paymentCheckout,
              paymentCheckoutError: null,
              walletApprovalRequested: false,
            }
          : prev,
      );
      toast({
        title: result.sentToChat ? `Paystack link sent to ${channelLabel}` : "Paystack payment link ready",
        description: result.sentToChat
          ? `${formatNgn(result.paymentCheckout.amountNgn)} full-payment link queued for the pilgrim on ${channelLabel}.`
          : `${formatNgn(result.paymentCheckout.amountNgn)} full-payment link generated — ready to copy or share.`,
      });
    },
    onError: (e: any) => {
      toast({ title: "Payment link failed", description: e?.message || "Could not create Paystack link", variant: "destructive" });
    },
    onSettled: () => {
      paymentLinkLockRef.current = false;
    },
  });

  const reject = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => rejectSubmission(id, reason),
    onSuccess: (_data, variables) => {
      qc.invalidateQueries({ queryKey: ["admin-ai-registrations"] });
      qc.invalidateQueries({ queryKey: ["ai-registration-stats"] });
      qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", variables.id] });
      toast({ title: "Registration rejected" });
      if (reviewingIdRef.current === variables.id) {
        closeDialog();
      }
    },
    onError: (e: any) => toast({ title: "Rejection failed", description: e.message, variant: "destructive" }),
  });

  const retry = useMutation({
    mutationFn: (id: string) => retryExtraction(id),
    onSuccess: (_result, id) => {
      qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", id] });
      // Local edits and a confirmed crop take precedence over a background retry.
      if (reviewingIdRef.current === id) {
        toast({ title: "Scan complete. Review the details before approving." });
      }
    },
    onError: () => toast({ title: "Couldn’t read this passport", description: "Enter the details manually or request a clearer photo.", variant: "destructive" }),
  });

  const persistedPhotoUrl =
    typeof detail?.submission?.reviewData?.profilePhotoUrl === "string" && detail.submission.reviewData.profilePhotoUrl.trim()
      ? detail.submission.reviewData.profilePhotoUrl.trim()
      : null;
  const activePhotoUrl = isRecropping ? null : (confirmedPhotoUrl || persistedPhotoUrl);
  const activePreviewUrl = isRecropping ? null : (confirmedPreviewUrl || persistedPhotoUrl);

  const faceBBox: BBox | null | undefined =
    detail?.session?.extractionResult?.faceBoundingBox ??
    (detail?.submission?.snapshot?.extractionResult as { faceBoundingBox?: BBox | null } | undefined)?.faceBoundingBox;

  // Re-initialize auto-crop whenever extraction updates (e.g. after Retry Extraction)
  useEffect(() => {
    const img = cropImgRef.current;
    if (!img || !img.complete || !img.naturalWidth || activePhotoUrl) return;
    const init = calculateInitialCrop(faceBBox, img.naturalWidth, img.naturalHeight);
    setCrop(init.crop);
    setCropUsingAi(init.usingAi);
  }, [faceBBox, activePhotoUrl]);

  function resetCropState() {
    setCrop(undefined);
    setCropUsingAi(false);
    setConfirmedPhotoUrl(null);
    setConfirmedPreviewUrl(null);
    setIsRecropping(false);
    setIsUploadingCrop(false);
  }

  function closeDialog() {
    reviewingIdRef.current = null;
    setReviewingId(null);
    setRejectReason("");
    setEditedFields({});
    setSelectedPackageId("");
    setSelectedPackageDateId("");
    setPackageDateTouched(false);
    setSelectedAgentId("");
    setAgentSelectionTouched(false);
    setSelectedSpecialRequestIds([]);
    setSpecialRequestsTouched(false);
    setApprovalPaymentMode("paystack");
    setDuplicateOverrideReason("");
    setDuplicateOverrideRequired(false);
    setApprovedOutcome(null);
    setMode("review");
    resetCropState();
  }

  function openReview(id: string) {
    reviewingIdRef.current = id;
    setReviewingId(id);
    setEditedFields({});
    setSelectedPackageId("");
    setSelectedPackageDateId("");
    setPackageDateTouched(false);
    setSelectedAgentId("");
    setAgentSelectionTouched(false);
    setSelectedSpecialRequestIds([]);
    setSpecialRequestsTouched(false);
    setApprovalPaymentMode("paystack");
    setDuplicateOverrideReason("");
    setDuplicateOverrideRequired(false);
    setApprovedOutcome(null);
    setMode("review");
    resetCropState();
  }

  function openPaymentModal(sub: AiSubmission) {
    if (paymentLinkLockRef.current || paymentLinkMutation.isPending) return;
    paymentModalSubIdRef.current = sub.id;
    setPaymentModalSub(sub);
    setPayCustomMessage("");
    setLastSentSuccess(null);
    setGeneratedLink(sub.activePaymentLink && !sub.activePaymentLink.expired ? sub.activePaymentLink : null);
  }

  function closePaymentModal() {
    if (paymentLinkLockRef.current || paymentLinkMutation.isPending) return;
    paymentModalSubIdRef.current = null;
    setPaymentModalSub(null);
    setPayCustomMessage("");
    setLastSentSuccess(null);
    setGeneratedLink(null);
  }

  async function copyLinkToClipboard(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(url);
      toast({ title: "Payment link copied" });
      setTimeout(() => setCopiedUrl((cur) => (cur === url ? null : cur)), 2500);
    } catch {
      toast({ title: "Copy failed — select and copy the link manually", variant: "destructive" });
    }
  }

  function sendPaymentLinkGuarded(
    id: string,
    payload: { sendToChat: boolean; regenerate?: boolean; customMessage?: string },
  ) {
    if (paymentLinkLockRef.current || paymentLinkMutation.isPending) return;
    paymentLinkLockRef.current = true;
    paymentLinkMutation.mutate({ id, payload });
  }

  function handleTriggerPaymentLink(sendToChat: boolean) {
    if (!paymentModalSub) return;
    const isPreviousExpired = Boolean(paymentModalSub.activePaymentLink?.expired);
    sendPaymentLinkGuarded(paymentModalSub.id, {
      sendToChat,
      regenerate: isPreviousExpired || undefined,
      customMessage: payCustomMessage.trim() || undefined,
    });
  }

  const mergedData = detail
    ? { ...(detail.submission.snapshot || {}), ...(detail.submission.reviewData || {}), ...editedFields }
    : {};

  const packages = pkgData?.packages || [];
  const effectivePackageId = selectedPackageId || String(mergedData.packageId || "");
  const selectedPkgObj = packages.find((p) => p.id === effectivePackageId);
  const availablePackageDates = useMemo(
    () => (selectedPkgObj ? bookingSchedule(selectedPkgObj).available : []),
    [selectedPkgObj],
  );
  const initialPackageDateId = String(
    detail?.booking
      ? (detail.packageDate?.id ?? "")
      : (detail?.submission?.reviewData?.packageDateId ??
          detail?.submission?.snapshot?.packageDateId ??
          detail?.packageDate?.id ??
          ""),
  ).trim();
  const effectivePackageDateId = packageDateTouched ? selectedPackageDateId : initialPackageDateId;
  const resolvedFlightScheduleDisplay = useMemo(() => {
    if (!effectivePackageDateId) return null;
    const fromPkg = selectedPkgObj?.packageDates?.find((d) => d.id === effectivePackageDateId);
    if (fromPkg) return formatReviewFlightLabel(fromPkg);
    if (detail?.packageDate && detail.packageDate.id === effectivePackageDateId) {
      const closedTag = detail.packageDate.status && detail.packageDate.status !== "open" ? " (Closed)" : "";
      return `${formatReviewFlightLabel(detail.packageDate)}${closedTag}`;
    }
    return effectivePackageDateId;
  }, [effectivePackageDateId, selectedPkgObj?.packageDates, detail?.packageDate]);
  const specialRequestAddons = useMemo(
    () =>
      parseSpecialRequestAddons(
        pubSettings?.special_request_addons,
        selectedPkgObj?.name,
        selectedPkgObj?.type,
      ),
    [pubSettings?.special_request_addons, selectedPkgObj?.name, selectedPkgObj?.type],
  );
  const initialSpecialRequestIds = useMemo(() => {
    const revIds = detail?.submission?.reviewData?.specialRequestAddonIds;
    if (Array.isArray(revIds)) {
      return revIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    }
    const snapIds = detail?.submission?.snapshot?.specialRequestAddonIds;
    if (Array.isArray(snapIds)) {
      return snapIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    }
    return [];
  }, [detail?.submission?.reviewData?.specialRequestAddonIds, detail?.submission?.snapshot?.specialRequestAddonIds]);
  const rawSpecialRequestIds = specialRequestsTouched ? selectedSpecialRequestIds : initialSpecialRequestIds;
  const effectiveSpecialRequestIds =
    pubSettingsLoaded || specialRequestsTouched
      ? rawSpecialRequestIds.filter((id) =>
          specialRequestAddons.some((a) => a.enabled && a.id === id),
        )
      : rawSpecialRequestIds;
  const specialRequestsTotalNgn = calculateSpecialRequestsTotal(
    specialRequestAddons,
    effectiveSpecialRequestIds,
  );
  const hasUnsavedReviewEdits = Object.keys(editedFields).length > 0 || specialRequestsTouched || packageDateTouched;

  const rawReviewAgentId = detail?.submission?.reviewData?.agentId;
  const reviewClearedAgent = typeof rawReviewAgentId === "string" && rawReviewAgentId.trim() === "";
  const initialAgentId =
    typeof rawReviewAgentId === "string"
      ? rawReviewAgentId.trim()
      : String(detail?.submission?.agentId || detail?.submission?.snapshot?.agentId || "").trim();
  const effectiveAgentId = agentSelectionTouched ? selectedAgentId : initialAgentId;
  const agentExplicitlyCleared = agentSelectionTouched ? !selectedAgentId : reviewClearedAgent;
  const selectedAgentObj = effectiveAgentId
    ? activeAgents.find((a) => a.id === effectiveAgentId)
    : undefined;
  const chatAgentFallbackName = String(
    detail?.submission?.agentName ||
      detail?.submission?.reviewData?.agentName ||
      detail?.submission?.snapshot?.agentName ||
      "",
  ).trim();
  const selectedAgentDisplayName = effectiveAgentId
    ? String(
        selectedAgentObj?.businessName ||
          selectedAgentObj?.companyName ||
          (!agentSelectionTouched ? chatAgentFallbackName : "") ||
          "",
      ).trim()
    : "";
  const chatAgentFallbackLabel = chatAgentFallbackName || "Assigned Travel Agent";
  const canRequestWalletOnApproval = Boolean(effectiveAgentId) && Boolean(detail?.canCurrentStaffRequestWallet);
  const wantsWalletOnApproval = canRequestWalletOnApproval && approvalPaymentMode === "wallet";

  function handleSaveEdits() {
    if (!reviewingId || !hasUnsavedReviewEdits) return;
    save.mutate({
      id: reviewingId,
      data: {
        ...editedFields,
        ...(packageDateTouched ? { packageDateId: selectedPackageDateId } : {}),
        ...(specialRequestsTouched || Boolean(editedFields.packageId)
          ? { specialRequestAddonIds: effectiveSpecialRequestIds }
          : {}),
      },
    });
  }

  async function uploadConfirmedCrop(): Promise<string | null> {
    const targetId = reviewingIdRef.current;
    const img = cropImgRef.current;
    if (!img || !crop || crop.width < 2 || crop.height < 2) {
      toast({ title: "Draw or adjust the face crop box first", variant: "destructive" });
      return null;
    }
    setIsUploadingCrop(true);
    try {
      const dataUrl = generateCroppedImage(img, crop);
      if (!dataUrl) throw new Error("Could not crop image from passport");
      const file = dataUrlToFile(dataUrl, `pilgrim-photo-${targetId || Date.now()}.jpg`);
      const uploadedUrl = await uploadFile(file, "photos");
      if (targetId) {
        await updateSubmission(targetId, { profilePhotoUrl: uploadedUrl });
        qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", targetId] });
        qc.invalidateQueries({ queryKey: ["admin-ai-registrations"] });
      }
      if (reviewingIdRef.current === targetId) {
        setConfirmedPhotoUrl(uploadedUrl);
        setConfirmedPreviewUrl(dataUrl);
        setIsRecropping(false);
      }
      return uploadedUrl;
    } catch (e: any) {
      toast({ title: "Face crop upload failed", description: e?.message || "Please try again", variant: "destructive" });
      return null;
    } finally {
      if (reviewingIdRef.current === targetId) {
        setIsUploadingCrop(false);
      }
    }
  }

  async function handleConfirmCropOnly() {
    const url = await uploadConfirmedCrop();
    if (url) {
      toast({ title: "Passport face photo confirmed" });
      if (mode === "confirm_crop") setMode("review");
    }
  }

  function submitApproval(photoUrl?: string | null) {
    if (!reviewingId) return;
    const packageId = selectedPackageId || mergedData.packageId;
    if (!packageId) {
      toast({ title: "Select a package first", variant: "destructive" });
      return;
    }
    approve.mutate({
      id: reviewingId,
      data: {
        ...editedFields,
        packageId,
        ...(packageDateTouched
          ? { packageDateId: selectedPackageDateId }
          : effectivePackageDateId
            ? { packageDateId: effectivePackageDateId }
            : {}),
        agentId: effectiveAgentId || (agentExplicitlyCleared ? "" : undefined),
        ...(pubSettingsLoaded || specialRequestsTouched || Boolean(editedFields.packageId)
          ? { specialRequestAddonIds: effectiveSpecialRequestIds }
          : {}),
        requestWalletApproval: wantsWalletOnApproval ? true : undefined,
        duplicateOverrideReason: duplicateOverrideReason || undefined,
        profilePhotoUrl: photoUrl || undefined,
      },
    });
  }

  function handleApproveClick() {
    if (!reviewingId) return;
    const packageId = selectedPackageId || mergedData.packageId;
    if (!packageId) {
      toast({ title: "Select a package first", variant: "destructive" });
      return;
    }
    // If a passport image exists and staff has not confirmed the auto-crop yet, prompt for confirmation
    if (detail?.passportImageUrl && !activePhotoUrl) {
      setMode("confirm_crop");
      return;
    }
    submitApproval(activePhotoUrl);
  }

  async function handleConfirmCropAndApprove() {
    const targetId = reviewingIdRef.current;
    if (!targetId) return;
    const url = activePhotoUrl || (await uploadConfirmedCrop());
    if (!url || reviewingIdRef.current !== targetId) return;
    submitApproval(url);
  }

  function handleReject() {
    if (!reviewingId || !rejectReason.trim()) return;
    reject.mutate({ id: reviewingId, reason: rejectReason.trim() });
  }

  const duplicateConfirmed = detail?.submission.duplicateStatus === "duplicate_confirmed";
  const needsDuplicateOverride = duplicateConfirmed || duplicateOverrideRequired;
  const convStats = (stats as any)?.conversations as
    | { active?: number; needsAssistance?: number; humanTakeover?: number; failedJobs?: number }
    | undefined;
  const conversationNeedsAssistance = Number(convStats?.needsAssistance ?? 0);
  const conversationFailedJobs = Number(convStats?.failedJobs ?? 0);
  const conversationAlertCount = conversationNeedsAssistance + conversationFailedJobs;
  const pendingReviewCount = Number((stats?.byStatus as Record<string, number> | undefined)?.pending_review ?? 0);

  return (
    <div className={workspaceTab === "conversations" ? "chat-workspace" : "space-y-5"} data-testid="page-admin-ai-registrations">
      <div className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-gradient-to-br from-[#1C1F66] to-[#2D3199] p-5 text-white ${workspaceTab === "conversations" ? "max-md:hidden" : ""}`}>
        <div className={workspaceTab === "conversations" ? "chat-heading" : ""}>
          <p className="mb-1 flex items-center gap-2 text-xs font-bold uppercase tracking-widest"><span className="size-2 rounded-full bg-[#FF8149]" />Channel Operations</p>
          <h1 className="text-xl sm:text-2xl font-black !text-white">WhatsApp &amp; Telegram Desk</h1>
        </div>

        <Button
          type="button"
          variant="outline"
          onClick={() => setConnectModalOpen(true)}
          className="min-h-11 self-start sm:self-auto rounded-xl border-[#C7CCF5] bg-[#F8FAFF] text-[#2D3199] hover:bg-[#EEF0FF] font-bold text-xs h-9 px-3.5 gap-1.5"
        >
          <Link2 className="w-3.5 h-3.5" />
          Connect staff account
        </Button>
      </div>

      {/* Top-Level Workspace Tabs */}
      <div role="group" aria-label="Channel workspace" className="flex shrink-0 snap-x gap-1 overflow-x-auto rounded-2xl border border-[#DCE3F0] bg-white p-1 [&>button]:min-h-11 [&>button]:shrink-0 [&>button]:snap-start max-sm:[&>button]:flex-1 max-sm:[&>button]:justify-center max-sm:[&>button]:px-2">
        <button
          type="button"
          aria-pressed={workspaceTab === "registrations"}
          onClick={() => handleWorkspaceTabChange("registrations")}
          className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs sm:text-sm font-bold border transition-colors ${
            workspaceTab === "registrations"
              ? "bg-[#2D3199] text-white border-[#2D3199] shadow-sm"
              : "bg-white text-[#475569] border-[#DCE3F0] hover:bg-[#F8FAFF]"
          }`}
        >
          <ClipboardList className="w-4 h-4" />
          <span>Registrations</span>
          {pendingReviewCount > 0 && (
            <span
              className={`rounded-full px-2 py-0.5 text-[11px] font-black ${
                workspaceTab === "registrations"
                  ? "bg-white/20 text-white"
                  : "bg-amber-100 text-amber-800"
              }`}
            >
              {pendingReviewCount}
            </span>
          )}
        </button>

        <button
          type="button"
          aria-pressed={workspaceTab === "conversations"}
          onClick={() => handleWorkspaceTabChange("conversations")}
          className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs sm:text-sm font-bold border transition-colors ${
            workspaceTab === "conversations"
              ? "bg-[#2D3199] text-white border-[#2D3199] shadow-sm"
              : "bg-white text-[#475569] border-[#DCE3F0] hover:bg-[#F8FAFF]"
          }`}
        >
          <MessageCircle className="w-4 h-4" />
          <span className="hidden sm:inline">Live Conversations</span><span className="sm:hidden">Inbox</span>
          {conversationAlertCount > 0 && (
            <span
              className={`rounded-full px-2 py-0.5 text-[11px] font-black ${
                conversationFailedJobs > 0
                  ? "bg-red-500 text-white"
                  : "bg-amber-500 text-white"
              }`}
              title={`${conversationNeedsAssistance} needing assistance · ${conversationFailedJobs} failed jobs`}
            >
              {conversationAlertCount}
            </span>
          )}
        </button>
        <button
          type="button"
          aria-pressed={workspaceTab === "broadcast"}
          onClick={() => handleWorkspaceTabChange("broadcast")}
          data-testid="tab-channel-bulk-messaging"
          className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs sm:text-sm font-bold border transition-colors ${
            workspaceTab === "broadcast"
              ? "bg-[#2D3199] text-white border-[#2D3199] shadow-sm"
              : "bg-white text-[#475569] border-[#DCE3F0] hover:bg-[#F8FAFF]"
          }`}
        >
          <Megaphone className="w-4 h-4" />
          <span className="hidden sm:inline">Bulk Messaging</span><span className="sm:hidden">Bulk</span>
        </button>
        {workspaceTab === "conversations" && (
          <button type="button" title="Connect staff account" aria-label="Connect staff account"
            className="grid min-w-11 place-items-center rounded-xl bg-[#EEF0FF] text-[#2D3199] md:hidden"
            onClick={() => setConnectModalOpen(true)}>
            <Link2 size={18} aria-hidden />
          </button>
        )}
      </div>

      {workspaceTab === "conversations" ? (
        <ChannelConversationsInbox
          initialSessionId={selectedConversationId}
          initialFilter={new URLSearchParams(routeSearch).get("filter") === "needs_assistance" ? "needs_assistance" : "all"}
          onSelectSession={handleSelectConversationSession}
          onOpenSubmission={(subId) => {
            setWorkspaceTab("registrations");
            syncUrlParams("registrations", null);
            openReview(subId);
          }}
        />
      ) : workspaceTab === "broadcast" ? (
        <ChannelBulkMessagePanel />
      ) : (
        <>

      {stats && (
        <div className="flex flex-wrap items-center gap-2">
          {[
            { key: "pending_review", label: "Pending Review", count: (stats.byStatus as Record<string, number>)?.pending_review ?? 0 },
            { key: "approved", label: "Approved", count: (stats.byStatus as Record<string, number>)?.approved ?? 0 },
            { key: "rejected", label: "Rejected", count: (stats.byStatus as Record<string, number>)?.rejected ?? 0 },
            {
              key: "all",
              label: "All",
              count: Object.values((stats.byStatus as Record<string, number>) || {}).reduce((acc, n) => acc + Number(n || 0), 0),
            },
          ].map((tab) => {
            const active = !spotCheckOnly && statusFilter === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => { setSpotCheckOnly(false); setStatusFilter(tab.key); setPage(1); }}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-bold border transition-colors ${
                  active
                    ? "bg-[#2D3199] text-white border-[#2D3199]"
                    : "bg-white text-[#475569] border-[#DCE3F0] hover:bg-[#F8FAFF]"
                }`}
              >
                <span>{tab.label}</span>
                <span className={`rounded-full px-1.5 py-0.5 text-[10px] ${active ? "bg-white/20 text-white" : "bg-[#F1F5F9] text-[#475569]"}`}>
                  {tab.count}
                </span>
              </button>
            );
          })}
          {(Number((stats as any)?.needsSpotCheck ?? 0) > 0 || spotCheckOnly) && (
            <button
              type="button"
              onClick={() => {
                setSpotCheckOnly(true);
                setStatusFilter("approved");
                setPage(1);
              }}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-bold border transition-colors ${
                spotCheckOnly
                  ? "bg-amber-600 text-white border-amber-600"
                  : "bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100"
              }`}
            >
              <span>Needs Passport Spot-Check</span>
              <span className={`rounded-full px-1.5 py-0.5 text-[10px] ${spotCheckOnly ? "bg-white/20 text-white" : "bg-amber-200/70 text-amber-900"}`}>
                {Number((stats as any)?.needsSpotCheck ?? 0)}
              </span>
            </button>
          )}
          <span className="text-xs text-[#64748B] ml-auto">
            Pending review: {String((stats.byStatus as Record<string, number>)?.pending_review ?? 0)} · Provider fallbacks: {String(stats.geminiFallbackCount ?? 0)}
          </span>
        </div>
      )}

      {Array.isArray(notices) && notices.length > 0 && (
        <section className="rounded-xl border border-amber-200 bg-amber-50 p-4 space-y-2">
          <h2 className="text-sm font-semibold text-[#1C1F66]">Failed booking notifications</h2>
          <p className="text-xs text-slate-700">Check the email provider before retrying. Only recent failures can be queued once more.</p>
          <ul className="max-h-64 overflow-y-auto divide-y divide-slate-200 rounded-lg bg-white px-3">
            {notices.map(n => <li key={n.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
              <span className="break-all">{n.reference || `Notice ${n.id}`} · <span className="capitalize">{n.kind}</span></span>
              {n.retryable
                ? <Button variant="outline" size="sm" disabled={retryNotice.isPending} onClick={() => retryNotice.mutate(n.id)}>Retry once</Button>
                : <span className="text-xs text-slate-600">Review with provider</span>}
            </li>)}
          </ul>
        </section>
      )}

      {Array.isArray(failedJobs?.jobs) && failedJobs.jobs.length > 0 && (
        <div className="border border-red-200 bg-red-50/40 rounded-xl p-4 space-y-2.5">
          <p className="font-semibold text-sm text-red-900">Some channel messages need attention</p>
          {(failedJobs.jobs as Array<{ id: string; direction: string; channel: string; retryable?: boolean; attempts?: number; last_error?: string | null }>).map((job) => (
            <div key={job.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-lg bg-white border border-red-100 px-3 py-2.5">
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-semibold text-[#0F172A] capitalize">{job.channel} · {job.direction}</span>
                  {typeof job.attempts === "number" && (
                    <span className="text-[10px] font-bold rounded-full bg-red-50 text-red-700 border border-red-200 px-2 py-0.5">
                      Attempts: {job.attempts}
                    </span>
                  )}
                </div>
                {job.last_error && (
                  <p className="text-xs text-red-700 break-words">{job.last_error}</p>
                )}
              </div>
              <div className="flex gap-2 shrink-0">
                {job.retryable !== false && <Button variant="outline" size="sm" disabled={retryJob.isPending} onClick={() => retryJob.mutate(job.id)}>Retry</Button>}
                <Button variant="outline" size="sm" disabled={skipJob.isPending} onClick={() => skipJob.mutate(job.id)}>{job.retryable === false ? "Dismiss failure" : "Skip failed message"}</Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap gap-3">
        <Input
          aria-label="Search registrations"
          placeholder="Search name or contact"
          value={search}
          onChange={(e) => { setSearch(e.target.value); setPage(1); }}
          className="max-w-64"
        />
        <Select value={channelFilter} onValueChange={(v) => { setChannelFilter(v); setPage(1); }}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All channels</SelectItem>
            <SelectItem value="whatsapp">WhatsApp</SelectItem>
            <SelectItem value="telegram">Telegram</SelectItem>
          </SelectContent>
        </Select>
        <Select value={duplicateFilter} onValueChange={(v) => { setDuplicateFilter(v); setPage(1); }}>
          <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All duplicate results</SelectItem>
            <SelectItem value="duplicate_confirmed">Confirmed duplicate</SelectItem>
            <SelectItem value="possible_duplicate">Possible duplicate</SelectItem>
            <SelectItem value="no_duplicate_detected">No duplicate</SelectItem>
          </SelectContent>
        </Select>
        <Select value={statusFilter} onValueChange={(value) => { setSpotCheckOnly(false); setStatusFilter(value); setPage(1); }}>
          <SelectTrigger className="w-48 rounded-xl border-[#DCE3F0]">
            <SelectValue placeholder="Filter by status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Submissions</SelectItem>
            <SelectItem value="pending_review">Pending Review</SelectItem>
            <SelectItem value="approved">Approved</SelectItem>
            <SelectItem value="rejected">Rejected</SelectItem>
          </SelectContent>
        </Select>
        <div className="flex-1" />
        <span className="text-sm text-[#64748B] self-center">{data?.total || 0} total</span>
      </div>

      {listError ? (
        <p role="alert" className="text-red-700">Unable to load registrations. Check your access and retry.</p>
      ) : isLoading ? (
        <div className="space-y-3">
          {[...Array(4)].map((_, i) => <div key={i} className="h-20 bg-white rounded-2xl animate-pulse border border-[#DCE3F0]" />)}
        </div>
      ) : submissions.length === 0 ? (
        <div className="bg-white rounded-2xl border border-[#DCE3F0] p-12 text-center">
          <MessageCircle className="w-10 h-10 text-[#CBD5E1] mx-auto mb-3" />
          <p className="font-bold text-[#64748B]">No chat registrations</p>
        </div>
      ) : (
        <div className="space-y-3">
          {submissions.map((s) => {
            const cfg = STATUS_CONFIG[s.status] || STATUS_CONFIG.pending_review;
            const Icon = cfg.icon;
            const dupCfg = s.duplicateStatus ? DUPLICATE_CONFIG[s.duplicateStatus] : null;
            const attributionBadges = getAttributionBadges(s);
            const isOpen = expanded === s.id;
            const name = s.reviewData?.fullName || s.snapshot?.fullName || s.displayName || "Unknown";
            const booking = s.booking;
            const walletApproval = s.walletApproval ?? null;
            const isPaid = Boolean(booking && booking.balanceNgn <= 0);
            const isPartiallyPaid = Boolean(booking && booking.amountPaid > 0 && booking.balanceNgn > 0);
            const canSendPayLink = s.status === "approved" && Boolean(booking && !booking.isArchived && booking.status !== "cancelled" && booking.balanceNgn > 0);
            const isUnpaidAgentBooking = canSendPayLink && Boolean(booking?.agentId || s.agentId);
            const canChargeWallet =
              isUnpaidAgentBooking &&
              walletApproval?.status === "approved" &&
              walletApproval.canCurrentStaffCharge;
            return (
              <div key={s.id} className="bg-white rounded-2xl border border-[#DCE3F0] overflow-hidden">
                <div className="flex items-center gap-4 px-5 py-4 cursor-pointer hover:bg-[#F8FAFF]" onClick={() => setExpanded(isOpen ? null : s.id)}>
                  <div className={`w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 ${cfg.cls.split(" ").slice(0, 1).join(" ")}`}>
                    <Icon className={`w-4 h-4 ${cfg.cls.split(" ").slice(1, 2).join(" ")}`} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-0.5 flex-wrap">
                      <span className="font-black text-[#0F172A] text-sm">{name}</span>
                      {attributionBadges.map((badge) => {
                        const BadgeIcon = badge.Icon;
                        return (
                          <span key={badge.label} className={`inline-flex items-center gap-1 text-[10px] border px-2 py-0.5 rounded-full font-bold ${badge.cls}`}>
                            <BadgeIcon className="w-2.5 h-2.5" />
                            {badge.label}
                          </span>
                        );
                      })}
                      {s.snapshot?.bulkId && (
                        <span className="text-[10px] border px-2 py-0.5 rounded-full text-indigo-700" title={`Group ${s.snapshot.bulkId}`}>
                          Group {String(s.snapshot.bulkId).slice(0, 8)} · {s.snapshot.bulkIndex}/{s.snapshot.bulkSize}
                        </span>
                      )}
                      {s.autoApproved && (
                        <span className="text-[10px] border px-2 py-0.5 rounded-full font-bold bg-sky-50 text-sky-700 border-sky-200">
                          Auto-Approved
                        </span>
                      )}
                      {s.agentInstantBooked && (
                        <span className="text-[10px] border px-2 py-0.5 rounded-full font-bold bg-indigo-50 text-indigo-700 border-indigo-200">
                          Agent Instant
                        </span>
                      )}
                      {s.needsPassportSpotCheck && (
                        <span className="text-[10px] border px-2 py-0.5 rounded-full font-bold bg-amber-50 text-amber-800 border-amber-200">
                          Needs Passport Spot-Check
                        </span>
                      )}
                      <span className={`text-[10px] border px-2 py-0.5 rounded-full font-bold capitalize ${cfg.cls}`}>{cfg.label}</span>
                      {booking && (
                        <span className="text-[10px] border border-[#C7CCF5] bg-[#F8FAFF] text-[#2D3199] px-2 py-0.5 rounded-full font-bold">
                          {booking.reference}
                        </span>
                      )}
                      {booking && (
                        <span
                          className={`text-[10px] border px-2 py-0.5 rounded-full font-bold ${
                            isPaid
                              ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                              : isPartiallyPaid
                                ? "bg-amber-50 text-amber-700 border-amber-200"
                                : "bg-sky-50 text-sky-700 border-sky-200"
                          }`}
                        >
                          {isPaid
                            ? "Paid in Full"
                            : isPartiallyPaid
                              ? `Balance Due · ${formatNgn(booking.balanceNgn)}`
                              : `Awaiting Full Payment · ${formatNgn(booking.balanceNgn)}`}
                        </span>
                      )}
                      {isUnpaidAgentBooking && walletApproval?.status === "requested" && (
                        <span className="inline-flex items-center gap-1 text-[10px] border px-2 py-0.5 rounded-full font-bold bg-amber-50 text-amber-700 border-amber-200">
                          <Clock className="w-2.5 h-2.5" />
                          Wallet Approval Pending
                        </span>
                      )}
                      {isUnpaidAgentBooking && walletApproval?.status === "approved" && (
                        <span className="inline-flex items-center gap-1 text-[10px] border px-2 py-0.5 rounded-full font-bold bg-emerald-50 text-emerald-700 border-emerald-200">
                          <Wallet className="w-2.5 h-2.5" />
                          Wallet Approved · Charge Now
                        </span>
                      )}
                      {dupCfg && s.status === "pending_review" && (
                        <span className={`text-[10px] border px-2 py-0.5 rounded-full font-bold ${dupCfg.cls}`}>{dupCfg.label}</span>
                      )}
                    </div>
                    <p className="text-xs text-[#64748B] flex items-center gap-1.5 flex-wrap">
                      <MessageCircle className="w-3 h-3" />
                      {s.channel === "whatsapp" ? "WhatsApp" : "Telegram"} · {s.reviewData?.phone || s.snapshot?.phone || s.phone || "—"}
                      {(booking?.packageName || s.packageName) && <> · <span className="text-[#334155] font-medium">{booking?.packageName || s.packageName}</span></>}
                      {" "}· {formatDistanceToNow(new Date(s.createdAt), { addSuffix: true })}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0 flex-wrap justify-end">
                    {s.status === "pending_review" && (
                      <Button
                        size="sm"
                        onClick={(e) => { e.stopPropagation(); openReview(s.id); }}
                        className="bg-[#2D3199] hover:bg-[#1C1F66] text-white rounded-xl text-xs h-8 px-3"
                      >
                        Review
                      </Button>
                    )}
                    {canChargeWallet && (
                      <Button
                        size="sm"
                        onClick={(e) => { e.stopPropagation(); openReview(s.id); }}
                        className="bg-[#2D3199] hover:bg-[#1C1F66] text-white rounded-xl text-xs h-8 px-3 gap-1.5 shadow-sm"
                      >
                        <Wallet className="w-3.5 h-3.5" />
                        Charge Wallet
                      </Button>
                    )}
                    {canSendPayLink && (
                      <Button
                        size="sm"
                        onClick={(e) => { e.stopPropagation(); openPaymentModal(s); }}
                        className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs h-8 px-3 gap-1.5"
                      >
                        <CreditCard className="w-3.5 h-3.5" />
                        Payment Link
                      </Button>
                    )}
                    {s.status !== "pending_review" && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={(e) => { e.stopPropagation(); openReview(s.id); }}
                        className="rounded-xl text-xs h-8 px-2.5 gap-1 border-[#DCE3F0]"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        Details
                      </Button>
                    )}
                    {isOpen ? <ChevronUp className="w-4 h-4 text-[#94A3B8]" /> : <ChevronDown className="w-4 h-4 text-[#94A3B8]" />}
                  </div>
                </div>

                {isOpen && (
                  <div className="border-t border-[#F1F5F9] px-5 py-4 bg-[#F8FAFF] space-y-2">
                    <p className="text-xs font-bold text-[#64748B] uppercase tracking-wider mb-2">Collected Data</p>
                    {Object.entries({ ...(s.snapshot || {}), ...(s.reviewData || {}) })
                      .filter(([k]) => FIELD_LABELS[k])
                      .map(([field, value]) => (
                        <div key={field} className="grid grid-cols-3 gap-3 text-sm">
                          <span className="text-[#64748B] font-semibold">{FIELD_LABELS[field]}</span>
                          <span className="col-span-2 text-[#0F172A] truncate">
                            {field === "packageId"
                              ? String(booking?.packageName || s.packageName || value || "—")
                              : String(value || "—")}
                          </span>
                        </div>
                      ))}
                    {(() => {
                      const rowAddons = parseBookingSpecialRequests(booking?.specialRequestAddons);
                      const draftAddonIds = Array.isArray(s.reviewData?.specialRequestAddonIds)
                        ? (s.reviewData.specialRequestAddonIds as string[])
                        : Array.isArray(s.snapshot?.specialRequestAddonIds)
                          ? (s.snapshot.specialRequestAddonIds as string[])
                          : [];
                      const rowNote = String(
                        booking?.specialRequests ?? s.reviewData?.specialRequests ?? s.snapshot?.specialRequests ?? "",
                      ).trim();
                      if (!rowAddons.length && !draftAddonIds.length && !rowNote) return null;
                      return (
                        <div className="grid grid-cols-3 gap-3 text-sm pt-1 border-t border-[#E2E8F0]">
                          <span className="text-[#64748B] font-semibold">Special Requests</span>
                          <div className="col-span-2 space-y-1">
                            {rowAddons.length > 0 ? (
                              <div className="flex flex-wrap gap-1.5">
                                {rowAddons.map((a) => (
                                  <span
                                    key={a.id || a.name}
                                    className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-[#EEF0FF] text-[#2D3199] border border-[#C7CCF5]"
                                  >
                                    <Sparkles className="w-2.5 h-2.5" />
                                    {a.name} (+{formatNgn(a.price)})
                                  </span>
                                ))}
                              </div>
                            ) : draftAddonIds.length > 0 ? (
                              <div className="flex flex-wrap gap-1.5">
                                {draftAddonIds.map((id) => (
                                  <span
                                    key={id}
                                    className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-[#EEF0FF] text-[#2D3199] border border-[#C7CCF5]"
                                  >
                                    <Sparkles className="w-2.5 h-2.5" />
                                    {id.replace(/_/g, " ")}
                                  </span>
                                ))}
                              </div>
                            ) : null}
                            {rowNote && <p className="text-xs text-[#334155]">{rowNote}</p>}
                          </div>
                        </div>
                      );
                    })()}
                    {s.status === "approved" && booking && (
                      <div className="mt-3 pt-3 border-t border-[#DCE3F0] flex flex-wrap items-center justify-between gap-2">
                        <div className="text-xs text-[#475569] flex flex-wrap gap-x-3 gap-y-1">
                          <span>Booking: <strong className="text-[#0F172A]">{booking.reference}</strong></span>
                          {(booking.agentName || s.agentName) && (
                            <span>
                              Agent: <strong className="text-purple-700">{booking.agentName || s.agentName}</strong>
                              {booking.agentCode ? ` (${booking.agentCode})` : ""}
                            </span>
                          )}
                          <span>Total: <strong className="text-[#0F172A]">{formatNgn(booking.totalPrice)}</strong></span>
                          <span>Paid: <strong className="text-emerald-700">{formatNgn(booking.amountPaid)}</strong></span>
                          <span>Balance: <strong className="text-[#0F172A]">{formatNgn(booking.balanceNgn)}</strong></span>
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                          {canChargeWallet && (
                            <Button
                              size="sm"
                              className="h-7 text-xs rounded-lg bg-[#2D3199] hover:bg-[#1C1F66] text-white gap-1"
                              onClick={() => openReview(s.id)}
                            >
                              <Wallet className="w-3 h-3" /> Charge Wallet
                            </Button>
                          )}
                          {s.activePaymentLink?.checkoutUrl && !s.activePaymentLink.expired && (
                            <>
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7 text-xs rounded-lg gap-1"
                                onClick={() => copyLinkToClipboard(s.activePaymentLink!.checkoutUrl)}
                              >
                                <Copy className="w-3 h-3" />
                                {copiedUrl === s.activePaymentLink.checkoutUrl ? "Copied" : "Copy Paystack Link"}
                              </Button>
                              {canSendPayLink && (
                                <Button
                                  size="sm"
                                  className="h-7 text-xs rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white gap-1"
                                  onClick={() => openPaymentModal(s)}
                                >
                                  <Send className="w-3 h-3" /> Send to {s.channel === "whatsapp" ? "WhatsApp" : "Telegram"}
                                </Button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    )}
                    {s.status === "rejected" && s.rejectionReason && (
                      <div className="mt-3 pt-3 border-t border-[#DCE3F0]">
                        <p className="text-xs font-bold text-[#64748B] uppercase tracking-wider mb-1">Rejection Reason</p>
                        <p className="text-sm text-[#475569]">{s.rejectionReason}</p>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="flex items-center gap-3">
        <Button variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
        <span>Page {page}</span>
        <Button variant="outline" disabled={page * 30 >= (data?.total ?? 0)} onClick={() => setPage(page + 1)}>Next</Button>
        <Button variant="outline" className="ml-auto" disabled={purge.isPending} onClick={() => purge.mutate()}>
          Purge media older than 30 days
        </Button>
      </div>
        </>
      )}

      {/* Connect staff account Modal */}
      <Dialog open={connectModalOpen} onOpenChange={setConnectModalOpen}>
        <DialogContent className="sm:max-w-xl rounded-2xl max-h-[88vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="font-black text-[#0F172A]">Connect Staff WhatsApp &amp; Telegram</DialogTitle>
          </DialogHeader>
          <ChannelRegistrationCard mode="staff" />
        </DialogContent>
      </Dialog>

      {/* Review / Detail / Post-Approval Dialog */}
      <Dialog open={!!reviewingId} onOpenChange={(o) => { if (!o) closeDialog(); }}>
        <DialogContent className="sm:max-w-2xl rounded-3xl max-h-[88dvh] overflow-y-auto overscroll-contain p-4 sm:p-6">
          <DialogHeader>
            <div className="flex items-center gap-2.5 flex-wrap">
              <DialogTitle className="font-black text-[#0F172A]">
                {mode === "approved_done"
                  ? "Registration Approved"
                  : detail?.submission?.status === "approved"
                    ? "Approved Channel Registration"
                    : detail?.submission?.status === "rejected"
                      ? "Rejected Channel Registration"
                      : "Review Channel Registration"}
              </DialogTitle>
              {detail?.submission &&
                getAttributionBadges(
                  detail.submission,
                  mode === "approved_done" ? approvedOutcome?.booking : detail.booking,
                  detail.submission.status === "pending_review"
                    ? agentSelectionTouched
                      ? selectedAgentDisplayName
                      : selectedAgentDisplayName || undefined
                    : undefined,
                ).map((badge) => {
                  const BadgeIcon = badge.Icon;
                  return (
                    <span
                      key={badge.label}
                      className={`inline-flex items-center gap-1 text-[11px] border px-2.5 py-0.5 rounded-full font-bold ${badge.cls}`}
                    >
                      <BadgeIcon className="w-3 h-3" />
                      {badge.label}
                    </span>
                  );
                })}
            </div>
          </DialogHeader>

          {mode === "approved_done" && approvedOutcome ? (
            <div className="space-y-4 mt-2">
              <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 space-y-1.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 text-emerald-800 font-black text-sm">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    Booking {approvedOutcome.booking.reference} Created
                  </div>
                  <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider bg-white text-emerald-800 border border-emerald-200 px-2 py-0.5 rounded-full">
                    {approvedOutcome.walletPaid ? (
                      <>
                        <CheckCircle2 className="w-2.5 h-2.5 text-emerald-600" /> Paid via Wallet
                      </>
                    ) : approvedOutcome.walletApprovalRequested && !approvedOutcome.paymentCheckout ? (
                      <>
                        <Wallet className="w-2.5 h-2.5 text-[#2D3199]" /> Agent Wallet Approval
                      </>
                    ) : (
                      <>
                        <Lock className="w-2.5 h-2.5" /> Full Payment
                      </>
                    )}
                  </span>
                </div>
                <p className="text-xs text-emerald-900/90">
                  <strong>{approvedOutcome.pilgrimName}</strong>
                  {approvedOutcome.booking.packageName ? ` · ${approvedOutcome.booking.packageName}` : ""}
                  {approvedOutcome.booking.agentName ? ` · Agent: ${approvedOutcome.booking.agentName}` : ""} ·{" "}
                  {approvedOutcome.walletPaid ? (
                    <strong>Paid in Full ({formatNgn(approvedOutcome.booking.totalPrice)})</strong>
                  ) : (
                    <>
                      Full amount due: <strong>{formatNgn(approvedOutcome.booking.balanceNgn)}</strong>.
                    </>
                  )}
                </p>
              </div>

              {approvedOutcome.walletPaid ? (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 flex items-start gap-2.5 text-xs text-emerald-900">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-bold text-emerald-900">Agent Wallet Payment Verified</p>
                    <p className="mt-0.5 text-emerald-800">
                      Booking <strong>{approvedOutcome.booking.reference}</strong> has been paid in full from the agent&apos;s wallet.
                    </p>
                  </div>
                </div>
              ) : approvedOutcome.walletApprovalRequested && !approvedOutcome.paymentCheckout ? (
                <div className="space-y-3">
                  <div className="rounded-xl border border-indigo-200 bg-gradient-to-br from-[#EEF0FF]/90 via-indigo-50/70 to-emerald-50/60 p-4 space-y-2">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="text-sm font-black text-[#1C1F66] flex items-center gap-1.5">
                        🏦 Agent Wallet Approval Requested
                      </span>
                      <span className="inline-flex items-center gap-1 text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200 px-2 py-0.5 rounded-full">
                        <Clock className="w-2.5 h-2.5" /> Awaiting Agent Approval
                      </span>
                    </div>
                    <p className="text-xs text-[#334155] leading-relaxed">
                      <strong>{approvedOutcome.booking.agentName || "The Travel Agent"}</strong> was notified via{" "}
                      {formatNotifiedChannels(approvedOutcome.walletNotifiedChannels)} to review &amp; approve{" "}
                      <strong className="text-[#0F172A]">{formatNgn(approvedOutcome.booking.balanceNgn)}</strong> for booking{" "}
                      <strong className="text-[#0F172A]">{approvedOutcome.booking.reference}</strong>. Once approved, click{" "}
                      <strong>Charge wallet</strong> below to complete full payment in one click.
                    </p>
                  </div>

                  {approvedOutcome.booking.id && (
                    <WalletApprovals
                      bookingIds={[approvedOutcome.booking.id]}
                      onPaid={() => {
                        qc.invalidateQueries({ queryKey: ["admin-ai-registrations"] });
                        qc.invalidateQueries({ queryKey: ["ai-registration-stats"] });
                        qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", approvedOutcome.submissionId] });
                        qc.invalidateQueries({ queryKey: ["wallet-approvals"] });
                        setApprovedOutcome((prev) =>
                          prev
                            ? {
                                ...prev,
                                walletPaid: true,
                                booking: {
                                  ...prev.booking,
                                  amountPaid: prev.booking.totalPrice,
                                  balanceNgn: 0,
                                  status: "confirmed",
                                },
                              }
                            : prev,
                        );
                        toast({
                          title: "Agent wallet charged",
                          description: `Booking ${approvedOutcome.booking.reference} is now paid in full.`,
                        });
                      }}
                    />
                  )}

                  {approvedOutcome.booking.balanceNgn > 0 && (
                    <div className="flex items-center justify-between gap-3 rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] px-3.5 py-2.5 flex-wrap">
                      <span className="text-xs text-[#64748B]">
                        Prefer to collect via card or bank transfer instead?
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={paymentLinkMutation.isPending}
                        onClick={() =>
                          paymentLinkMutation.mutate({
                            id: approvedOutcome.submissionId,
                            payload: { sendToChat: true },
                          })
                        }
                        className="rounded-xl text-xs gap-1.5 bg-white border-[#DCE3F0]"
                      >
                        <CreditCard className="w-3.5 h-3.5" />
                        {paymentLinkMutation.isPending
                          ? "Generating Paystack Link…"
                          : "Switch to Paystack Link Instead"}
                      </Button>
                    </div>
                  )}
                </div>
              ) : approvedOutcome.paymentCheckout ? (
                <div className="rounded-xl border border-[#DCE3F0] bg-[#F8FAFF] p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-xs font-bold text-[#0F172A] flex items-center gap-1.5">
                      <CreditCard className="w-4 h-4 text-[#2D3199]" />
                      Paystack Payment Link ({formatNgn(approvedOutcome.paymentCheckout.amountNgn)})
                    </span>
                    <span className="text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                      Sent to {approvedOutcome.channel === "whatsapp" ? "WhatsApp" : "Telegram"}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      readOnly
                      value={approvedOutcome.paymentCheckout.checkoutUrl}
                      className="h-9 text-xs font-mono bg-white"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-9 px-3 rounded-lg shrink-0 gap-1"
                      onClick={() => copyLinkToClipboard(approvedOutcome.paymentCheckout!.checkoutUrl)}
                    >
                      <Copy className="w-3.5 h-3.5" />
                      {copiedUrl === approvedOutcome.paymentCheckout.checkoutUrl ? "Copied" : "Copy"}
                    </Button>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="rounded-xl text-xs gap-1.5"
                      disabled={paymentLinkMutation.isPending}
                      onClick={() =>
                        sendPaymentLinkGuarded(approvedOutcome.submissionId, { sendToChat: true })
                      }
                    >
                      <Send className="w-3.5 h-3.5" />
                      Resend in {approvedOutcome.channel === "whatsapp" ? "WhatsApp" : "Telegram"}
                    </Button>
                    <a
                      href={approvedOutcome.paymentCheckout.checkoutUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCE3F0] bg-white px-3 py-1.5 text-xs font-semibold text-[#0F172A] hover:bg-slate-50"
                    >
                      <ExternalLink className="w-3.5 h-3.5" /> Open Checkout
                    </a>
                    {(() => {
                      const waUrl = buildManualWhatsAppShareUrl(
                        approvedOutcome.phone,
                        approvedOutcome.pilgrimName,
                        approvedOutcome.booking.reference,
                        approvedOutcome.paymentCheckout.amountNgn,
                        approvedOutcome.paymentCheckout.checkoutUrl,
                        approvedOutcome.booking.packageName,
                      );
                      return waUrl ? (
                        <a
                          href={waUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 rounded-xl bg-[#25D366] hover:bg-[#20BD5A] px-3 py-1.5 text-xs font-bold text-white"
                        >
                          <MessageCircle className="w-3.5 h-3.5" /> Share via WhatsApp Web
                        </a>
                      ) : null;
                    })()}
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 space-y-2.5">
                  <p className="text-xs font-bold text-amber-900">Paystack Payment Link Not Yet Sent</p>
                  <p className="text-xs text-amber-800">
                    {approvedOutcome.paymentCheckoutError || "Generate a Paystack payment link now and send it to the pilgrim to complete payment."}
                  </p>
                  {approvedOutcome.booking.balanceNgn > 0 && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={paymentLinkMutation.isPending}
                      onClick={() =>
                        sendPaymentLinkGuarded(approvedOutcome.submissionId, { sendToChat: true })
                      }
                      className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs gap-1.5"
                    >
                      <CreditCard className="w-3.5 h-3.5" />
                      {paymentLinkMutation.isPending
                        ? "Generating Paystack Link…"
                        : `Generate & Send Paystack Link to ${approvedOutcome.channel === "whatsapp" ? "WhatsApp" : "Telegram"}`}
                    </Button>
                  )}
                </div>
              )}

              <div className="flex justify-end pt-1">
                <Button type="button" onClick={closeDialog} className="bg-[#2D3199] hover:bg-[#1C1F66] text-white rounded-xl">
                  Done
                </Button>
              </div>
            </div>
          ) : detailError ? (
            <p role="alert">Unable to load this registration.</p>
          ) : !detail ? (
            <div className="py-8 text-center text-sm text-[#64748B]">Loading…</div>
          ) : detail.submission.status !== "pending_review" ? (
            (() => {
              const detailWalletApproval = detail.walletApproval ?? detail.submission.walletApproval ?? null;
              const isUnpaidActiveBooking = Boolean(
                detail.booking &&
                  detail.booking.balanceNgn > 0 &&
                  !detail.booking.isArchived &&
                  detail.booking.status !== "cancelled",
              );
              const isUnpaidAgentBooking = isUnpaidActiveBooking && Boolean(detail.booking?.agentId);
              const canCurrentStaffManageWallet = Boolean(
                detail.canCurrentStaffRequestWallet || detailWalletApproval?.canCurrentStaffCharge,
              );
              const hasWalletApprovalState = Boolean(
                detail.booking?.walletRequested ||
                  (detailWalletApproval && detailWalletApproval.status !== "none"),
              );
              const showInteractiveWalletApprovals =
                isUnpaidAgentBooking &&
                canCurrentStaffManageWallet &&
                Boolean(detail.booking?.walletRequested || detailWalletApproval?.status === "approved");
              const showReadOnlyWalletStatus =
                isUnpaidAgentBooking &&
                !canCurrentStaffManageWallet &&
                hasWalletApprovalState;
              const showRequestWalletButton =
                isUnpaidAgentBooking &&
                Boolean(detail.canCurrentStaffRequestWallet) &&
                !detail.booking?.walletRequested &&
                detailWalletApproval?.status !== "approved";

              return (
            <div className="space-y-4 mt-2">
              {detail.booking && (
                <div className="rounded-xl border border-[#DCE3F0] bg-[#F8FAFF] p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-wider text-[#64748B]">Linked Booking</p>
                      <p className="text-base font-black text-[#0F172A]">{detail.booking.reference}</p>
                      {detail.booking.agentName && (
                        <p className="text-xs text-purple-700 font-semibold mt-0.5">
                          Agent: {detail.booking.agentName}
                          {detail.booking.agentCode ? ` (${detail.booking.agentCode})` : ""}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap justify-end">
                      <span
                        className={`text-xs border px-2.5 py-1 rounded-full font-bold ${
                          detail.booking.balanceNgn <= 0
                            ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                            : "bg-sky-50 text-sky-700 border-sky-200"
                        }`}
                      >
                        {detail.booking.balanceNgn <= 0
                          ? "Paid in Full"
                          : `Balance: ${formatNgn(detail.booking.balanceNgn)}`}
                      </span>
                      {isUnpaidAgentBooking && detailWalletApproval?.status === "requested" && (
                        <span className="inline-flex items-center gap-1 text-xs border px-2.5 py-1 rounded-full font-bold bg-amber-50 text-amber-700 border-amber-200">
                          <Clock className="w-3 h-3" />
                          Wallet Approval Pending
                        </span>
                      )}
                      {isUnpaidAgentBooking && detailWalletApproval?.status === "approved" && (
                        <span className="inline-flex items-center gap-1 text-xs border px-2.5 py-1 rounded-full font-bold bg-emerald-50 text-emerald-700 border-emerald-200">
                          <Wallet className="w-3 h-3" />
                          {detailWalletApproval.canCurrentStaffCharge ? "Wallet Approved · Charge Now" : "Wallet Approved"}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-xs">
                    <div className="rounded-lg bg-white border border-[#E2E8F0] p-2.5">
                      <p className="text-[#64748B]">Total</p>
                      <p className="font-bold text-[#0F172A] mt-0.5">{formatNgn(detail.booking.totalPrice)}</p>
                    </div>
                    <div className="rounded-lg bg-white border border-[#E2E8F0] p-2.5">
                      <p className="text-[#64748B]">Paid</p>
                      <p className="font-bold text-emerald-700 mt-0.5">{formatNgn(detail.booking.amountPaid)}</p>
                    </div>
                    <div className="rounded-lg bg-white border border-[#E2E8F0] p-2.5">
                      <p className="text-[#64748B]">Remaining</p>
                      <p className="font-bold text-[#0F172A] mt-0.5">{formatNgn(detail.booking.balanceNgn)}</p>
                    </div>
                  </div>
                  {isUnpaidActiveBooking && (
                    <div className="flex flex-wrap gap-2 pt-1">
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => {
                          const subForPay: AiSubmission = {
                            ...detail.submission,
                            channel: (detail.session?.channel as "whatsapp" | "telegram" | undefined) ?? detail.submission.channel,
                            displayName: detail.session?.displayName,
                            phone: detail.session?.phone,
                            booking: detail.booking,
                            activePaymentLink: detail.activePaymentLink,
                            walletApproval: detailWalletApproval,
                          };
                          closeDialog();
                          openPaymentModal(subForPay);
                        }}
                        className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs gap-1.5"
                      >
                        <CreditCard className="w-3.5 h-3.5" />
                        Generate / Send Paystack Payment Link
                      </Button>
                      {showRequestWalletButton && (
                        <Button
                          type="button"
                          size="sm"
                          disabled={requestWalletApprovalMutation.isPending}
                          onClick={() => requestWalletApprovalMutation.mutate(detail.submission.id)}
                          className="bg-[#2D3199] hover:bg-[#1C1F66] text-white rounded-xl text-xs gap-1.5"
                        >
                          <Wallet className="w-3.5 h-3.5" />
                          {requestWalletApprovalMutation.isPending
                            ? "Requesting Approval…"
                            : "Request Agent Wallet Approval"}
                        </Button>
                      )}
                      {detail.activePaymentLink?.checkoutUrl && !detail.activePaymentLink.expired && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="rounded-xl text-xs gap-1.5"
                          onClick={() => copyLinkToClipboard(detail.activePaymentLink!.checkoutUrl)}
                        >
                          <Copy className="w-3.5 h-3.5" />
                          {copiedUrl === detail.activePaymentLink.checkoutUrl ? "Copied" : "Copy Active Link"}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {detail.booking && (
                Boolean(detail.booking.passportStatus) ||
                Boolean(detail.booking.visaStatus) ||
                Boolean(detail.booking.departmentLogs && detail.booking.departmentLogs.length > 0)
              ) && (() => {
                const passportBadge = formatStatusBadge(detail.booking!.passportStatus, PASSPORT_STATUS_BADGES);
                const visaBadge = formatStatusBadge(detail.booking!.visaStatus, VISA_STATUS_BADGES);
                const deptLogs = [...(detail.booking!.departmentLogs || [])].reverse().slice(0, 6);
                return (
                  <div className="rounded-xl border border-[#DCE3F0] bg-white p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <p className="text-xs font-black uppercase tracking-wider text-[#2D3199] flex items-center gap-1.5">
                        <FileCheck2 className="w-3.5 h-3.5" />
                        Department Progress
                      </p>
                      <span className="text-[10px] font-semibold text-[#64748B]">
                        Live sync across WhatsApp, Telegram &amp; Web
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div className="rounded-xl bg-[#F8FAFF] border border-[#E2E8F0] p-3 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-bold text-[#64748B]">Passport Dept</span>
                          {passportBadge ? (
                            <span className={`text-[10px] border px-2 py-0.5 rounded-full font-bold ${passportBadge.cls}`}>
                              {passportBadge.label}
                            </span>
                          ) : (
                            <span className="text-[10px] text-[#94A3B8] font-semibold">Not updated</span>
                          )}
                        </div>
                        {detail.booking!.passportStatusNotes && (
                          <p className="text-[11px] text-[#334155] leading-snug">
                            {detail.booking!.passportStatusNotes}
                          </p>
                        )}
                      </div>

                      <div className="rounded-xl bg-[#F8FAFF] border border-[#E2E8F0] p-3 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-bold text-[#64748B]">Visa Dept</span>
                          {visaBadge ? (
                            <span className={`text-[10px] border px-2 py-0.5 rounded-full font-bold ${visaBadge.cls}`}>
                              {visaBadge.label}
                            </span>
                          ) : (
                            <span className="text-[10px] text-[#94A3B8] font-semibold">Not updated</span>
                          )}
                        </div>
                        {detail.booking!.visaNumber && (
                          <p className="text-[11px] text-[#334155] font-mono">
                            Visa #: {detail.booking!.visaNumber}
                          </p>
                        )}
                      </div>
                    </div>

                    {deptLogs.length > 0 && (
                      <div className="pt-2 border-t border-[#F1F5F9] space-y-2">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-[#64748B]">
                          Recent Department Handoffs &amp; Notes
                        </p>
                        <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
                          {deptLogs.map((entry, idx) => {
                            const entryDate = entry.createdAt ? new Date(entry.createdAt) : null;
                            const timeLabel =
                              entryDate && !Number.isNaN(entryDate.getTime())
                                ? formatDistanceToNow(entryDate, { addSuffix: true })
                                : "";
                            const typeLabel =
                              entry.type === "handoff"
                                ? `Handoff → ${DEPT_LABELS[entry.targetDepartment || ""] || entry.targetDepartment || "Dept"}`
                                : entry.type === "visa"
                                  ? `Visa: ${(entry.status || "updated").replace(/_/g, " ")}`
                                  : entry.type === "passport"
                                    ? `Passport: ${(entry.status || "updated").replace(/_/g, " ")}`
                                    : "Dept Note";
                            return (
                              <div
                                key={entry.id || `${entry.type}-${entry.createdAt}-${idx}`}
                                className="flex flex-wrap items-start justify-between gap-2 rounded-r-xl border-l-[3px] border-[#2D3199] bg-[#F6F8FE] p-3 text-xs [overflow-wrap:anywhere]"
                              >
                                <div className="min-w-0 space-y-0.5">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    {entry.type === "handoff" ? (
                                      <ArrowRightLeft className="w-3 h-3 text-[#2D3199] shrink-0" />
                                    ) : entry.type === "note" ? (
                                      <StickyNote className="w-3 h-3 text-amber-600 shrink-0" />
                                    ) : (
                                      <FileCheck2 className="w-3 h-3 text-emerald-600 shrink-0" />
                                    )}
                                    <span className="font-bold text-[#0F172A] capitalize">{typeLabel}</span>
                                    {entry.actorName && (
                                      <span className="text-[11px] text-[#64748B]">by {entry.actorName}</span>
                                    )}
                                  </div>
                                  {entry.note && (
                                    <p className="text-[11px] text-[#475569] break-words">{entry.note}</p>
                                  )}
                                </div>
                                {timeLabel && (
                                  <span className="text-[10px] text-[#94A3B8] shrink-0 whitespace-nowrap">
                                    {timeLabel}
                                  </span>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}

              {canSendTravelFiles && detail.booking?.status==="confirmed" && !detail.booking.isArchived && detail.booking.balanceNgn<=0 &&
                <BookingAttachments key={detail.booking.id} bookingId={detail.booking.id} channel={detail.session?.channel ?? detail.submission.channel ?? "whatsapp"}/>}
              {showInteractiveWalletApprovals && detail.booking && (
                <div className="space-y-2">
                  {detailWalletApproval?.status === "expired" && detail.canCurrentStaffRequestWallet && (
                    <div className="flex items-center justify-between gap-2 flex-wrap rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                      <span>The previous agent wallet approval expired before payment was charged.</span>
                      <Button
                        type="button"
                        size="sm"
                        disabled={requestWalletApprovalMutation.isPending}
                        onClick={() => requestWalletApprovalMutation.mutate(detail.submission.id)}
                        className="bg-[#2D3199] hover:bg-[#1C1F66] text-white rounded-xl text-xs h-7 px-3 gap-1"
                      >
                        <Wallet className="w-3 h-3" />
                        {requestWalletApprovalMutation.isPending ? "Requesting…" : "Request Agent Wallet Approval"}
                      </Button>
                    </div>
                  )}
                  <WalletApprovals
                    bookingIds={[detail.booking.id]}
                    onPaid={() => {
                      qc.invalidateQueries({ queryKey: ["admin-ai-registrations"] });
                      qc.invalidateQueries({ queryKey: ["ai-registration-stats"] });
                      qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", detail.submission.id] });
                      qc.invalidateQueries({ queryKey: ["wallet-approvals"] });
                      toast({
                        title: "Agent wallet charged",
                        description: `Booking ${detail.booking!.reference} is now paid in full.`,
                      });
                    }}
                  />
                </div>
              )}

              {showReadOnlyWalletStatus && detail.booking && (() => {
                const status =
                  detailWalletApproval?.status && detailWalletApproval.status !== "none"
                    ? detailWalletApproval.status
                    : "requested";
                const statusPill =
                  status === "approved"
                    ? { label: "Wallet Approved", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" }
                    : status === "expired"
                      ? { label: "Approval Expired", cls: "bg-slate-100 text-slate-700 border-slate-200" }
                      : status === "spent"
                        ? { label: "Wallet Charged", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" }
                        : { label: "Wallet Approval Pending", cls: "bg-amber-50 text-amber-700 border-amber-200" };
                const approvalAmount = detailWalletApproval?.amount ?? detail.booking.balanceNgn;
                return (
                  <div className="rounded-xl border border-indigo-100 bg-white p-4 space-y-2 shadow-sm">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 text-indigo-950 font-bold text-sm">
                        <ShieldCheck className="w-4 h-4 text-[#2D3199] shrink-0" />
                        <span>Agent Wallet Approval Status</span>
                      </div>
                      <span className={`inline-flex items-center gap-1 text-[11px] border px-2.5 py-0.5 rounded-full font-bold ${statusPill.cls}`}>
                        <Wallet className="w-3 h-3" />
                        {statusPill.label}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#334155]">
                      <span>
                        Agent:{" "}
                        <strong className="text-[#0F172A]">
                          {detail.booking.agentName || detail.submission.agentName || "Travel Agent"}
                          {detail.booking.agentCode ? ` (${detail.booking.agentCode})` : ""}
                        </strong>
                      </span>
                      <span>
                        Amount: <strong className="text-[#0F172A]">{formatNgn(approvalAmount)}</strong>
                      </span>
                      {detailWalletApproval?.expiresAt && status === "approved" && (
                        <span className="text-[#64748B]">
                          Expires{" "}
                          {new Date(detailWalletApproval.expiresAt).toLocaleString("en-GB", {
                            timeZone: "Africa/Lagos",
                            dateStyle: "medium",
                            timeStyle: "short",
                          })}{" "}
                          WAT
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-[#64748B] leading-relaxed">
                      Only the staff member who registered this booking with Payments permission can manage or charge this Agent Wallet approval.
                    </p>
                  </div>
                );
              })()}

              {detail.submission.needsPassportSpotCheck && (
                <div className="flex items-center justify-between gap-3 flex-wrap rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900">
                  <div className="space-y-0.5">
                    <p className="font-bold">
                      {detail.submission.autoApproved
                        ? "Auto-Approved Registration · Needs Passport Spot-Check"
                        : "Agent Instant Booking · Needs Passport Spot-Check"}
                    </p>
                    <p className="text-amber-800">
                      Review the passport scan below and confirm the pilgrim details match.
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    disabled={spotCheckMutation.isPending}
                    onClick={() => spotCheckMutation.mutate(detail.submission.id)}
                    className="bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-xs gap-1.5 shrink-0"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {spotCheckMutation.isPending ? "Verifying…" : "Mark Passport Verified"}
                  </Button>
                </div>
              )}

              {detail.passportImageUrl && (
                <div className="rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] p-3">
                  <p className="text-xs font-bold text-[#0F172A] mb-2">Passport Scan</p>
                  <img
                    src={detail.passportImageUrl}
                    alt="Passport"
                    className="max-h-60 mx-auto rounded-lg border border-[#E2E8F0]"
                  />
                </div>
              )}

              <div className="bg-[#F8FAFF] rounded-xl p-4 space-y-2">
                <p className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Pilgrim Details</p>
                {Object.keys(FIELD_LABELS).map((field) => (
                  <div key={field} className="grid grid-cols-3 gap-3 text-sm">
                    <span className="text-[#64748B] font-semibold text-xs">{FIELD_LABELS[field]}</span>
                    <span className="col-span-2 text-[#0F172A] text-xs">
                      {field === "packageId"
                        ? String(detail.booking?.packageName || packages.find((p) => p.id === mergedData.packageId)?.name || mergedData[field] || "—")
                        : String(mergedData[field] || "—")}
                    </span>
                  </div>
                ))}
                {resolvedFlightScheduleDisplay && (
                  <div className="grid grid-cols-3 gap-3 text-sm">
                    <span className="text-[#64748B] font-semibold text-xs">Flight Schedule</span>
                    <span className="col-span-2 text-[#0F172A] text-xs font-medium">
                      {resolvedFlightScheduleDisplay}
                    </span>
                  </div>
                )}
                {(detail.booking?.agentName || detail.submission.agentName) && (
                  <div className="grid grid-cols-3 gap-3 text-sm">
                    <span className="text-[#64748B] font-semibold text-xs">Travel Agent</span>
                    <span className="col-span-2 text-[#0F172A] text-xs font-medium">
                      {detail.booking?.agentName || detail.submission.agentName}
                      {detail.booking?.agentCode ? ` (${detail.booking.agentCode})` : ""}
                    </span>
                  </div>
                )}
                {(() => {
                  const bkAddons = parseBookingSpecialRequests(detail.booking?.specialRequestAddons);
                  const draftAddonIds = Array.isArray(detail.submission.reviewData?.specialRequestAddonIds)
                    ? (detail.submission.reviewData.specialRequestAddonIds as string[])
                    : Array.isArray(detail.submission.snapshot?.specialRequestAddonIds)
                      ? (detail.submission.snapshot.specialRequestAddonIds as string[])
                      : [];
                  const bkNote = String(detail.booking?.specialRequests ?? mergedData.specialRequests ?? "").trim();
                  const bkRoom = detail.booking?.roomPreference;
                  if (!bkAddons.length && !draftAddonIds.length && !bkNote && !bkRoom) return null;
                  return (
                    <div className="grid grid-cols-3 gap-3 text-sm pt-2 border-t border-[#E2E8F0]">
                      <span className="text-[#64748B] font-semibold text-xs">Special Requests</span>
                      <div className="col-span-2 space-y-1.5">
                        {bkRoom && (
                          <p className="text-xs text-[#334155]">
                            Room: <strong className="text-[#0F172A]">{bkRoom === "Double" ? "2-Person Room (Double)" : bkRoom}</strong>
                          </p>
                        )}
                        {bkAddons.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {bkAddons.map((a) => (
                              <span
                                key={a.id || a.name}
                                className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-[#EEF0FF] text-[#2D3199] border border-[#C7CCF5]"
                              >
                                <Sparkles className="w-2.5 h-2.5" />
                                {a.price > 0 ? `${a.name} (+${formatNgn(a.price)})` : `${a.name} (Included)`}
                              </span>
                            ))}
                          </div>
                        ) : draftAddonIds.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {draftAddonIds.map((id) => (
                              <span
                                key={id}
                                className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-[#EEF0FF] text-[#2D3199] border border-[#C7CCF5]"
                              >
                                <Sparkles className="w-2.5 h-2.5" />
                                {id.replace(/_/g, " ")}
                              </span>
                            ))}
                          </div>
                        ) : null}
                        {bkNote && <p className="text-xs text-[#334155]">{bkNote}</p>}
                      </div>
                    </div>
                  );
                })()}
              </div>

              {detail.submission.status === "rejected" && detail.submission.rejectionReason && (
                <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-800">
                  <p className="font-bold">Rejection Reason</p>
                  <p className="mt-0.5">{detail.submission.rejectionReason}</p>
                </div>
              )}

              {detail.audit.length > 0 && (
                <details open className="pt-1">
                  <summary className="text-xs font-bold text-[#64748B] uppercase tracking-wider cursor-pointer">
                    Audit Timeline ({detail.audit.length})
                  </summary>
                  <div className="mt-2 space-y-1.5 max-h-40 overflow-y-auto">
                    {detail.audit.map((a) => (
                      <div key={a.id} className="text-xs text-[#64748B] flex justify-between">
                        <span>{a.event} <span className="text-[#94A3B8]">({a.actor})</span></span>
                        <span className="text-[#94A3B8]">{formatDistanceToNow(new Date(a.createdAt), { addSuffix: true })}</span>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </div>
              );
            })()
          ) : (
            <div className="space-y-4 mt-2">
              {detail.passportHistory?.found && detail.passportHistory.latestRecord ? (
                <div className="rounded-xl border-2 border-amber-300 bg-gradient-to-br from-amber-50 via-white to-indigo-50/40 p-3.5 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="inline-flex items-center rounded-full bg-amber-500 px-2.5 py-0.5 text-[11px] font-black text-white uppercase">
                        ⚑ {detail.passportHistory.ordinalLabel}
                      </span>
                      <span className="text-xs font-black text-amber-950">
                        Returning Pilgrim · Previous Record Sneak Peek ({detail.passportHistory.previousCount} prior)
                      </span>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 rounded-lg bg-white border border-amber-200/80 p-2.5 text-xs">
                    <div>
                      <span className="text-[10px] font-bold uppercase text-slate-400 block">Name</span>
                      <span className="font-bold text-slate-900">{detail.passportHistory.latestRecord.fullName || "—"}</span>
                    </div>
                    <div>
                      <span className="text-[10px] font-bold uppercase text-slate-400 block">Phone</span>
                      <span className="font-semibold text-slate-800">{detail.passportHistory.latestRecord.phone || "—"}</span>
                    </div>
                    <div>
                      <span className="text-[10px] font-bold uppercase text-slate-400 block">DOB / Sex</span>
                      <span className="font-semibold text-slate-800 capitalize">
                        {detail.passportHistory.latestRecord.dateOfBirth || "—"}
                        {detail.passportHistory.latestRecord.gender ? ` · ${detail.passportHistory.latestRecord.gender}` : ""}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] font-bold uppercase text-slate-400 block">Last Booking</span>
                      <span className="font-mono font-bold text-[#2D3199]">{detail.passportHistory.latestRecord.reference || "—"}</span>
                      {detail.passportHistory.latestRecord.packageName && (
                        <span className="block text-[10px] text-slate-500 truncate">{detail.passportHistory.latestRecord.packageName}</span>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      className="rounded-xl bg-[#2D3199] hover:bg-[#1C1F66] text-white text-xs font-bold h-8"
                      onClick={() => {
                        const r = detail.passportHistory?.latestRecord;
                        if (!r) return;
                        setEditedFields((prev) => ({
                          ...prev,
                          fullName: r.fullName || prev.fullName,
                          phone: r.phone || prev.phone,
                          email: r.email || prev.email,
                          dateOfBirth: r.dateOfBirth || prev.dateOfBirth,
                          gender: r.gender || prev.gender,
                          nationality: r.nationality || prev.nationality,
                          passportExpiry: r.passportExpiry || prev.passportExpiry,
                        }));
                        setDuplicateOverrideReason(
                          `Returning pilgrim (${detail.passportHistory?.ordinalLabel}) — reused previous pilgrim info`,
                        );
                        toast({
                          title: `Previous info loaded (${detail.passportHistory?.ordinalLabel})`,
                          description: "You can now approve and flag this as a repeat registration.",
                        });
                      }}
                    >
                      Use Previous Pilgrim Info
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="rounded-xl border-amber-300 bg-white hover:bg-amber-50 text-amber-950 text-xs font-bold h-8"
                      onClick={() => {
                        setDuplicateOverrideReason(
                          `Returning pilgrim (${detail.passportHistory?.ordinalLabel}) — continuing with new details`,
                        );
                      }}
                    >
                      Continue as {detail.passportHistory.ordinalLabel}
                    </Button>
                  </div>
                </div>
              ) : detail.submission.duplicateStatus && detail.submission.duplicateStatus !== "no_duplicate_detected" ? (
                <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl p-3">
                  <ShieldAlert className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" />
                  <div className="text-xs text-red-700">
                    <p className="font-bold">{duplicateConfirmed ? "Duplicate confirmed" : "Possible duplicate"}</p>
                    {detail.submission.duplicateMatches?.map((m, i) => (
                      <p key={i}>{m.fullName || m.id} — {m.reason}</p>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Passport Image + Auto-Crop Confirmation */}
              {detail.submission.autoApproveFallbackReason && (
                <div className="rounded-xl border border-sky-200 bg-sky-50 px-3.5 py-2.5 text-xs text-sky-900">
                  <span className="font-bold">Routed to Staff Review:</span>{" "}
                  {detail.submission.autoApproveFallbackReason}
                </div>
              )}

              {detail.passportImageUrl && (
                <div className={`rounded-xl p-3 border space-y-2.5 ${mode === "confirm_crop" ? "bg-amber-50/70 border-amber-300" : "bg-[#F8FAFC] border-[#E2E8F0]"}`}>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-[#0F172A]">
                      <CropIcon className="w-3.5 h-3.5 text-[#2D3199]" />
                      <span>Passport Photo & Face Auto-Crop</span>
                    </div>
                    {activePhotoUrl ? (
                      <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                        <Check className="w-3 h-3" /> Face Photo Confirmed
                      </span>
                    ) : (
                      <span className="text-[11px] text-[#64748B]">
                        {cropUsingAi ? "AI auto-framed face — drag to adjust" : "Drag box to frame pilgrim's face"}
                      </span>
                    )}
                  </div>

                  {activePhotoUrl && activePreviewUrl ? (
                    <div className="flex items-center gap-4 bg-white rounded-xl p-3 border border-[#E2E8F0]">
                      <img
                        src={activePreviewUrl}
                        alt="Confirmed pilgrim photo"
                        className="w-20 h-20 rounded-xl object-cover border border-emerald-200 shadow-sm flex-shrink-0"
                      />
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-bold text-[#0F172A]">Cropped Pilgrim Headshot Saved</p>
                        <p className="text-xs text-[#64748B] mt-0.5">
                          This 400×400 portrait is saved to this submission and will be attached to the booking on approval.
                        </p>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="rounded-xl text-xs h-8"
                        onClick={() => { setIsRecropping(true); setConfirmedPhotoUrl(null); setConfirmedPreviewUrl(null); }}
                      >
                        <RotateCcw className="w-3 h-3 mr-1" /> Re-crop
                      </Button>
                    </div>
                  ) : (
                    <>
                      <div className="flex justify-center bg-white rounded-lg p-2 border border-[#E2E8F0]">
                        <ReactCrop
                          crop={crop}
                          onChange={(_, pct) => setCrop(pct)}
                          aspect={portraitAspect}
                          minWidth={24}
                          minHeight={24}
                          keepSelection
                        >
                          <img
                            ref={cropImgRef}
                            src={detail.passportImageUrl}
                            alt="Passport"
                            crossOrigin={detail.passportImageUrl.startsWith("http") ? "use-credentials" : undefined}
                            className="max-h-72 rounded-md select-none"
                            onLoad={(e) => {
                              const img = e.currentTarget;
                              const init = calculateInitialCrop(faceBBox, img.naturalWidth, img.naturalHeight);
                              setCrop(init.crop);
                              setCropUsingAi(init.usingAi);
                            }}
                          />
                        </ReactCrop>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[11px] text-[#64748B]">
                          Adjust the crop around the pilgrim&apos;s face, then confirm.
                        </p>
                        <div className="flex items-center gap-2">
                          {isRecropping && persistedPhotoUrl && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={isUploadingCrop}
                              onClick={() => setIsRecropping(false)}
                              className="rounded-xl text-xs h-7 text-[#64748B]"
                            >
                              Cancel
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={isUploadingCrop || !crop}
                            onClick={handleConfirmCropOnly}
                            className="rounded-xl text-xs h-7 border-[#2D3199]/30 text-[#2D3199] hover:bg-[#2D3199]/5"
                          >
                            <Check className="w-3 h-3 mr-1" />
                            {isUploadingCrop ? "Saving Crop…" : "Confirm Face Crop"}
                          </Button>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}

              <div className="flex items-center justify-between">
                <p className="text-xs font-bold text-[#64748B] uppercase tracking-wider">
                  Extraction: {detail.submission.extractionProvider || "none"}
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => retry.mutate(reviewingId!)}
                  disabled={retry.isPending || save.isPending || approve.isPending}
                  className="rounded-xl text-xs h-7"
                >
                  <RefreshCw className={`w-3 h-3 mr-1 ${retry.isPending ? "animate-spin" : ""}`} /> Retry Extraction
                </Button>
              </div>

              <div className="bg-[#F8FAFF] rounded-xl p-4 space-y-3">
                <p className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Pilgrim Details (editable)</p>
                {Object.keys(FIELD_LABELS).filter((f) => f !== "packageId").map((field) => {
                  if (field === "gender") {
                    const rawGender = String(editedFields.gender ?? mergedData.gender ?? "").trim();
                    const genderVal =
                      rawGender === "M" || rawGender.toLowerCase() === "male"
                        ? "M"
                        : rawGender === "F" || rawGender.toLowerCase() === "female"
                          ? "F"
                          : "__unspecified__";
                    return (
                      <div key={field} className="grid grid-cols-3 gap-3 items-center text-sm">
                        <label className="text-[#64748B] font-semibold text-xs">{FIELD_LABELS[field]}</label>
                        <Select
                          value={genderVal}
                          onValueChange={(val) =>
                            setEditedFields((f) => ({ ...f, gender: val === "__unspecified__" ? "" : val }))
                          }
                        >
                          <SelectTrigger className="col-span-2 h-8 text-sm rounded-lg">
                            <SelectValue placeholder="Select gender" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="__unspecified__">Not specified</SelectItem>
                            <SelectItem value="M">Male (M)</SelectItem>
                            <SelectItem value="F">Female (F)</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    );
                  }
                  return (
                    <div key={field} className="grid grid-cols-3 gap-3 items-center text-sm">
                      <label className="text-[#64748B] font-semibold text-xs">{FIELD_LABELS[field]}</label>
                      <Input
                        className="col-span-2 h-8 text-sm rounded-lg"
                        value={editedFields[field] ?? mergedData[field] ?? ""}
                        onChange={(e) => setEditedFields((f) => ({ ...f, [field]: e.target.value }))}
                      />
                    </div>
                  );
                })}
                <div className="grid grid-cols-3 gap-3 items-center text-sm">
                  <label className="text-[#64748B] font-semibold text-xs">Package</label>
                  <Select
                    value={selectedPackageId || mergedData.packageId || ""}
                    onValueChange={(pkgId) => {
                      setSelectedPackageId(pkgId);
                      setPackageDateTouched(true);
                      setSelectedPackageDateId("");
                      setEditedFields((f) => ({ ...f, packageId: pkgId }));
                    }}
                  >
                    <SelectTrigger className="col-span-2 h-8 text-sm rounded-lg">
                      <SelectValue placeholder="Select package" />
                    </SelectTrigger>
                    <SelectContent>
                      {packages.map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name}{p.price ? ` — ₦${Number(p.price).toLocaleString("en-NG")}` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {(availablePackageDates.length > 0 || Boolean(effectivePackageDateId)) && (
                  <div className="grid grid-cols-3 gap-3 items-center text-sm">
                    <label className="text-[#64748B] font-semibold text-xs">Flight Schedule</label>
                    <Select
                      value={effectivePackageDateId || "__none__"}
                      onValueChange={(val) => {
                        setPackageDateTouched(true);
                        setSelectedPackageDateId(val === "__none__" ? "" : val);
                      }}
                    >
                      <SelectTrigger className="col-span-2 h-8 text-sm rounded-lg">
                        <SelectValue placeholder="Fixed package dates / Staff to assign" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">Fixed package dates / Unassigned</SelectItem>
                        {effectivePackageDateId &&
                          !availablePackageDates.some((d) => d.id === effectivePackageDateId) && (
                            <SelectItem value={effectivePackageDateId}>
                              {resolvedFlightScheduleDisplay || effectivePackageDateId}
                            </SelectItem>
                          )}
                        {availablePackageDates.map((d) => (
                          <SelectItem key={d.id} value={d.id}>
                            {formatReviewFlightLabel(d)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                <div className="grid grid-cols-3 gap-3 items-center text-sm">
                  <label className="text-[#64748B] font-semibold text-xs">Travel Agent (Optional)</label>
                  <Select
                    value={effectiveAgentId || "__none__"}
                    onValueChange={(val) => {
                      const nextId = val === "__none__" ? "" : val;
                      setAgentSelectionTouched(true);
                      setSelectedAgentId(nextId);
                      setEditedFields((f) => ({ ...f, agentId: nextId }));
                      if (!nextId) setApprovalPaymentMode("paystack");
                    }}
                  >
                    <SelectTrigger className="col-span-2 h-8 text-sm rounded-lg">
                      <SelectValue placeholder="None — Direct Pilgrim" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">None — Direct Pilgrim</SelectItem>
                      {effectiveAgentId && !activeAgents.some((a) => a.id === effectiveAgentId) && (
                        <SelectItem value={effectiveAgentId}>
                          {chatAgentFallbackLabel}
                        </SelectItem>
                      )}
                      {activeAgents.map((a) => (
                        <SelectItem key={a.id} value={a.id}>
                          {formatAgentLabel(a)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="pt-2 border-t border-[#DCE3F0] space-y-3">
                  {selectedPkgObj && (
                    <SpecialRequestSelector
                      addons={specialRequestAddons}
                      selectedIds={effectiveSpecialRequestIds}
                      onChange={(nextIds) => {
                        setSpecialRequestsTouched(true);
                        setSelectedSpecialRequestIds(nextIds);
                      }}
                      compact
                    />
                  )}
                  <div className="space-y-1">
                    <label className="text-[#64748B] font-semibold text-xs block">
                      Additional Special Request Notes (Optional)
                    </label>
                    <Textarea
                      value={editedFields.specialRequests ?? mergedData.specialRequests ?? ""}
                      onChange={(e) => setEditedFields((f) => ({ ...f, specialRequests: e.target.value }))}
                      placeholder="Dietary requirements, wheelchair access, medical needs, roommate preference…"
                      rows={2}
                      className="rounded-lg text-sm bg-white resize-none"
                    />
                  </div>
                  {selectedPkgObj && specialRequestsTotalNgn > 0 && (
                    <div className="flex items-center justify-between gap-2 flex-wrap text-xs bg-white border border-[#DCE3F0] rounded-lg px-3 py-2">
                      <span className="text-[#64748B]">
                        Package ({formatNgn(Number(selectedPkgObj.price || 0))}) + Upgrades (+{formatNgn(specialRequestsTotalNgn)})
                        {effectiveAgentId ? " · before agency discount" : ""}
                      </span>
                      <strong className="text-[#2D3199]">
                        Est. {formatNgn(Number(selectedPkgObj.price || 0) + specialRequestsTotalNgn)}
                      </strong>
                    </div>
                  )}
                </div>
                {hasUnsavedReviewEdits && (
                  <Button size="sm" variant="outline" onClick={handleSaveEdits} disabled={save.isPending} className="rounded-xl text-xs h-7">
                    Save Edits
                  </Button>
                )}
              </div>

              {canRequestWalletOnApproval && (
                <div className="rounded-xl border border-[#DCE3F0] bg-[#F8FAFF] p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <p className="text-xs font-bold text-[#0F172A] uppercase tracking-wider">
                      Payment Method on Approval
                    </p>
                    {selectedAgentDisplayName && (
                      <span className="inline-flex items-center gap-1 text-[10.5px] font-bold text-purple-700 bg-purple-50 border border-purple-200 px-2 py-0.5 rounded-full">
                        <Briefcase className="w-2.5 h-2.5" />
                        {selectedAgentDisplayName}
                      </span>
                    )}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => setApprovalPaymentMode("paystack")}
                      className={`text-left rounded-xl border p-3 transition-all ${
                        approvalPaymentMode === "paystack"
                          ? "border-[#2D3199] bg-white ring-2 ring-[#2D3199]/15 shadow-sm"
                          : "border-[#DCE3F0] bg-white/70 hover:bg-white"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-[#0F172A]">
                          💳 Auto-send Paystack Full Payment Link
                        </span>
                        <span
                          className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                            approvalPaymentMode === "paystack"
                              ? "border-[#2D3199] bg-[#2D3199] text-white"
                              : "border-[#CBD5E1]"
                          }`}
                        >
                          {approvalPaymentMode === "paystack" && <Check className="w-2.5 h-2.5" />}
                        </span>
                      </div>
                      <p className="text-[11px] text-[#64748B] mt-1 leading-relaxed">
                        Sends the full-amount Paystack link right into {detail.session?.channel === "whatsapp" ? "WhatsApp" : "Telegram"}.
                      </p>
                    </button>

                    <button
                      type="button"
                      onClick={() => setApprovalPaymentMode("wallet")}
                      className={`text-left rounded-xl border p-3 transition-all ${
                        approvalPaymentMode === "wallet"
                          ? "border-[#2D3199] bg-[#EEF0FF]/60 ring-2 ring-[#2D3199]/15 shadow-sm"
                          : "border-[#DCE3F0] bg-white/70 hover:bg-white"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-[#0F172A]">
                          🏦 Request Agent Wallet Approval
                        </span>
                        <span
                          className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                            approvalPaymentMode === "wallet"
                              ? "border-[#2D3199] bg-[#2D3199] text-white"
                              : "border-[#CBD5E1]"
                          }`}
                        >
                          {approvalPaymentMode === "wallet" && <Check className="w-2.5 h-2.5" />}
                        </span>
                      </div>
                      <p className="text-[11px] text-[#64748B] mt-1 leading-relaxed">
                        Sends an instant approval request to the Agent&apos;s Portal &amp; linked WhatsApp/Telegram so you can deduct the full balance from their wallet once approved (skips Paystack checkout).
                      </p>
                    </button>
                  </div>
                </div>
              )}

              {needsDuplicateOverride && (
                <div className="space-y-1.5">
                  {duplicateOverrideRequired && !duplicateConfirmed && (
                    <div className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                      <ShieldAlert className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                      <span>Duplicate confirmed during approval check — provide an override reason (at least 5 characters) to approve.</span>
                    </div>
                  )}
                  <label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Override reason (required to approve)</label>
                  <Textarea
                    value={duplicateOverrideReason}
                    onChange={(e) => setDuplicateOverrideReason(e.target.value)}
                    placeholder="Explain why this is not a duplicate…"
                    className="mt-1 rounded-xl resize-none"
                    rows={2}
                  />
                </div>
              )}

              {mode === "reject" ? (
                <div>
                  <label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Rejection reason (required)</label>
                  <Textarea
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                    placeholder="Why is this registration being rejected?"
                    className="mt-1 rounded-xl resize-none"
                    rows={3}
                  />
                  <div className="flex gap-3 pt-3">
                    <Button variant="outline" onClick={() => setMode("review")} className="flex-1 rounded-xl">Back</Button>
                    <Button
                      onClick={handleReject}
                      disabled={reject.isPending || rejectReason.trim().length < 3}
                      className="flex-1 bg-red-600 hover:bg-red-700 text-white rounded-xl"
                    >
                      <XCircle className="w-4 h-4 mr-1.5" /> Confirm Reject
                    </Button>
                  </div>
                </div>
              ) : mode === "confirm_crop" ? (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-3.5 space-y-3">
                  <div>
                    <p className="text-sm font-bold text-amber-900">Confirm Passport Face Crop Before Approval</p>
                    <p className="text-xs text-amber-800 mt-0.5">
                      Review the auto-cropped face box on the passport photo above. Drag to fine-tune if needed, then confirm to save the headshot and approve this booking.
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setMode("review")}
                      disabled={isUploadingCrop || approve.isPending}
                      className="rounded-xl"
                    >
                      Back
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => submitApproval(null)}
                      disabled={isUploadingCrop || approve.isPending}
                      className="rounded-xl text-[#64748B]"
                    >
                      Approve Without Photo
                    </Button>
                    <Button
                      size="sm"
                      onClick={handleConfirmCropAndApprove}
                      disabled={isUploadingCrop || approve.isPending || !crop || (needsDuplicateOverride && duplicateOverrideReason.trim().length < 5)}
                      className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl"
                    >
                      <Check className="w-4 h-4 mr-1.5" />
                      {isUploadingCrop ? "Cropping & Uploading…" : approve.isPending ? "Approving…" : "Confirm Crop & Approve"}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex gap-3 pt-1">
                  <Button
                    onClick={() => setMode("reject")}
                    disabled={approve.isPending || isUploadingCrop}
                    variant="outline"
                    className="flex-1 rounded-xl border-red-200 text-red-600 hover:bg-red-50"
                  >
                    <XCircle className="w-4 h-4 mr-1.5" /> Reject
                  </Button>
                  <Button
                    onClick={handleApproveClick}
                    disabled={approve.isPending || save.isPending || retry.isPending || reject.isPending || isUploadingCrop || (needsDuplicateOverride && duplicateOverrideReason.trim().length < 5)}
                    className={`flex-1 text-white rounded-xl ${
                      wantsWalletOnApproval
                        ? "bg-[#2D3199] hover:bg-[#1C1F66]"
                        : "bg-emerald-600 hover:bg-emerald-700"
                    }`}
                  >
                    {wantsWalletOnApproval ? (
                      <Wallet className="w-4 h-4 mr-1.5" />
                    ) : (
                      <Send className="w-4 h-4 mr-1.5" />
                    )}
                    {activePhotoUrl
                      ? wantsWalletOnApproval
                        ? "Approve & Request Wallet"
                        : "Approve & Create Booking"
                      : detail.passportImageUrl
                        ? "Crop & Approve Booking"
                        : wantsWalletOnApproval
                          ? "Approve & Request Wallet"
                          : "Approve & Create Booking"}
                  </Button>
                </div>
              )}

              {detail.audit.length > 0 && (
                <details className="pt-2">
                  <summary className="text-xs font-bold text-[#64748B] uppercase tracking-wider cursor-pointer">
                    Audit Timeline ({detail.audit.length})
                  </summary>
                  <div className="mt-2 space-y-1.5 max-h-40 overflow-y-auto">
                    {detail.audit.map((a) => (
                      <div key={a.id} className="text-xs text-[#64748B] flex justify-between">
                        <span>{a.event} <span className="text-[#94A3B8]">({a.actor})</span></span>
                        <span className="text-[#94A3B8]">{formatDistanceToNow(new Date(a.createdAt), { addSuffix: true })}</span>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Dedicated Full-Amount Paystack Payment Link Modal for Approved Registrations */}
      <Dialog open={!!paymentModalSub} onOpenChange={(o) => { if (!o) closePaymentModal(); }}>
        <DialogContent className="sm:max-w-xl rounded-2xl max-h-[90vh] overflow-y-auto p-6">
          <DialogHeader>
            <div className="flex items-center justify-between gap-2 pr-6">
              <DialogTitle className="font-black text-[#0F172A] flex items-center gap-2 text-lg">
                <span className="w-8 h-8 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-center text-emerald-600">
                  <CreditCard className="w-4 h-4" />
                </span>
                Send Paystack Payment Link
              </DialogTitle>
              <span className="inline-flex items-center gap-1 rounded-full bg-[#EEF0FF] border border-[#C7CCF5] px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-[#2D3199]">
                <Lock className="w-2.5 h-2.5" />
                Full Payment Only
              </span>
            </div>
          </DialogHeader>

          {paymentModalSub && (() => {
            const pilgrimName =
              paymentModalSub.reviewData?.fullName ||
              paymentModalSub.snapshot?.fullName ||
              paymentModalSub.displayName ||
              "Pilgrim";
            const pilgrimPhone =
              paymentModalSub.reviewData?.phone ||
              paymentModalSub.snapshot?.phone ||
              paymentModalSub.phone ||
              "";
            const booking = paymentModalSub.booking;
            const packageName = booking?.packageName || paymentModalSub.packageName || null;
            const isWhatsApp = paymentModalSub.channel === "whatsapp";
            const channelLabel = isWhatsApp ? "WhatsApp" : "Telegram";
            const isExpiredLink = Boolean(!generatedLink && paymentModalSub.activePaymentLink?.expired);
            const activeLink =
              generatedLink ||
              (paymentModalSub.activePaymentLink && !paymentModalSub.activePaymentLink.expired
                ? paymentModalSub.activePaymentLink
                : null);
            const fullAmount = booking?.balanceNgn ?? activeLink?.amountNgn ?? 0;
            const waShareUrl =
              activeLink && booking
                ? buildManualWhatsAppShareUrl(
                    pilgrimPhone,
                    pilgrimName,
                    booking.reference,
                    fullAmount,
                    activeLink.checkoutUrl,
                    packageName,
                    payCustomMessage,
                  )
                : null;

            const previewText = [
              `Assalamu Alaikum ${pilgrimName},`,
              "",
              "Your FlyRaudah registration is approved and ready for full payment:",
              "",
              `• Booking Ref: ${booking?.reference || "—"}`,
              ...(packageName ? [`• Package: ${packageName}`] : []),
              `• Full Amount Due: ${formatNgn(fullAmount)}`,
              ...(payCustomMessage.trim() ? ["", payCustomMessage.trim()] : []),
              "",
              isWhatsApp
                ? `Complete your secure payment via Paystack:\n${activeLink?.checkoutUrl || "https://checkout.paystack.com/..."}`
                : "[Tap '💳 Pay Full Amount' button to open Paystack checkout]",
            ].join("\n");

            return (
              <div className="space-y-4 mt-1">
                {/* 1. Pilgrim + Full Amount Hero Card */}
                <div className="rounded-2xl bg-gradient-to-br from-[#161A63] to-[#283099] text-white p-4 shadow-sm space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="text-base font-black truncate">{pilgrimName}</p>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                            isWhatsApp ? "bg-emerald-400/20 text-emerald-100 border border-emerald-300/30" : "bg-sky-400/20 text-sky-100 border border-sky-300/30"
                          }`}
                        >
                          <MessageCircle className="w-2.5 h-2.5" />
                          {channelLabel}
                        </span>
                        {(booking?.agentName || paymentModalSub.agentName) && (
                          <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold bg-purple-400/20 text-purple-100 border border-purple-300/30">
                            <Briefcase className="w-2.5 h-2.5" />
                            For Agent: {booking?.agentName || paymentModalSub.agentName}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-white/75 mt-0.5">
                        {pilgrimPhone || "No phone"}
                        {booking ? ` · Ref ${booking.reference}` : ""}
                      </p>
                      {packageName && (
                        <p className="text-xs font-semibold text-white/90 mt-1">{packageName}</p>
                      )}
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-[10px] uppercase tracking-wider font-bold text-white/70">Full Amount Due</p>
                      <p className="text-2xl font-black tracking-tight">{formatNgn(fullAmount)}</p>
                    </div>
                  </div>
                  {booking && booking.amountPaid > 0 && (
                    <div className="flex items-center justify-between text-[11px] text-white/80 pt-2 border-t border-white/15">
                      <span>Package Total: <strong>{formatNgn(booking.totalPrice)}</strong></span>
                      <span>Already Paid: <strong>{formatNgn(booking.amountPaid)}</strong></span>
                    </div>
                  )}
                </div>

                {/* 2. Live Confirmation Banner (after sending/generating) */}
                {lastSentSuccess && (
                  <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs font-semibold text-emerald-800">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                    <span>{lastSentSuccess}</span>
                  </div>
                )}

                {/* 3. Active Paystack Link Status Box */}
                {activeLink ? (
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="text-xs font-bold text-emerald-900 flex items-center gap-1.5">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                        Active Full-Payment Link ({formatNgn(activeLink.amountNgn)})
                      </span>
                      {activeLink.expiresAt && (
                        <span className="text-[11px] font-medium text-emerald-700">
                          Expires {formatDistanceToNow(new Date(activeLink.expiresAt), { addSuffix: true })}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <Input
                        readOnly
                        aria-label="Paystack payment link URL"
                        value={activeLink.checkoutUrl}
                        className="h-9 text-xs font-mono bg-white border-emerald-200/80"
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-9 px-3 rounded-xl shrink-0 gap-1.5 bg-white"
                        onClick={() => copyLinkToClipboard(activeLink.checkoutUrl)}
                      >
                        {copiedUrl === activeLink.checkoutUrl ? (
                          <><Check className="w-3.5 h-3.5 text-emerald-600" /> Copied</>
                        ) : (
                          <><Copy className="w-3.5 h-3.5" /> Copy</>
                        )}
                      </Button>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <a
                        href={activeLink.checkoutUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-white px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-50 transition-colors"
                      >
                        <ExternalLink className="w-3.5 h-3.5" /> Open Checkout
                      </a>
                      {waShareUrl && (
                        <a
                          href={waShareUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 rounded-xl bg-[#25D366] hover:bg-[#20BD5A] px-3 py-1.5 text-xs font-bold text-white transition-colors"
                        >
                          <MessageCircle className="w-3.5 h-3.5" /> Share via WhatsApp Web
                        </a>
                      )}
                    </div>
                  </div>
                ) : isExpiredLink ? (
                  <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-900 flex items-start gap-2">
                    <Clock className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                    <span>
                      The previous Paystack payment link expired. Clicking below will automatically generate a fresh{" "}
                      <strong>{formatNgn(fullAmount)}</strong> full-payment link.
                    </span>
                  </div>
                ) : (
                  <div className="rounded-xl border border-dashed border-[#CBD5E1] bg-[#F8FAFC] p-3 text-xs text-[#64748B] flex items-center gap-2">
                    <Sparkles className="w-4 h-4 text-[#2D3199] shrink-0" />
                    <span>
                      No active link yet. Generate a secure Paystack checkout for the full{" "}
                      <strong className="text-[#0F172A]">{formatNgn(fullAmount)}</strong> balance and deliver it directly to{" "}
                      <strong className="text-[#0F172A]">{channelLabel}</strong>.
                    </span>
                  </div>
                )}

                {/* 4. Optional Personal Note + Quick Presets */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <label htmlFor="paystack-link-note" className="text-xs font-bold text-[#334155]">
                      Optional Message to Pilgrim
                    </label>
                    <div className="flex flex-wrap gap-1.5">
                      {PAYMENT_NOTE_PRESETS.map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          onClick={() => setPayCustomMessage(preset.text)}
                          className="text-[10.5px] font-semibold px-2 py-0.5 rounded-full border border-[#DCE3F0] bg-[#F8FAFF] text-[#2D3199] hover:bg-[#EEF0FF] transition-colors"
                        >
                          + {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <Textarea
                    id="paystack-link-note"
                    value={payCustomMessage}
                    onChange={(e) => setPayCustomMessage(e.target.value)}
                    placeholder={`Optional note shown above the Paystack link in ${channelLabel}…`}
                    rows={2}
                    maxLength={500}
                    className="rounded-xl text-sm resize-none border-[#DCE3F0]"
                  />
                </div>

                {/* 5. Live Pilgrim Chat Message Preview */}
                <details className="rounded-xl border border-[#E2E8F0] bg-[#F8FAFC] px-3.5 py-2.5">
                  <summary className="text-xs font-bold text-[#475569] cursor-pointer select-none">
                    Preview {channelLabel} message
                  </summary>
                  <pre className="mt-2 whitespace-pre-wrap font-sans text-xs leading-relaxed text-[#334155] bg-white border border-[#E2E8F0] rounded-lg p-3">
                    {previewText}
                  </pre>
                </details>

                {activeLink && (
                  <p className="text-xs text-slate-600">
                    Resending uses this same link. A new link is available after Paystack confirms expiry.
                  </p>
                )}

                {/* 7. Primary & Secondary Actions */}
                <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={paymentLinkMutation.isPending}
                    onClick={() => handleTriggerPaymentLink(false)}
                    className="rounded-xl text-xs h-10 px-4 gap-1.5 border-[#DCE3F0]"
                  >
                    <Link2 className="w-3.5 h-3.5" />
                    {activeLink ? "Check Existing Link" : "Generate Link Only"}
                  </Button>
                  <Button
                    type="button"
                    disabled={paymentLinkMutation.isPending}
                    onClick={() => handleTriggerPaymentLink(true)}
                    className={`flex-1 text-white rounded-xl text-xs font-bold h-10 px-4 gap-1.5 shadow-sm ${
                      isWhatsApp
                        ? "bg-emerald-600 hover:bg-emerald-700"
                        : "bg-[#2D3199] hover:bg-[#1C1F66]"
                    }`}
                  >
                    <Send className="w-3.5 h-3.5" />
                    {paymentLinkMutation.isPending
                      ? `Sending to ${channelLabel}…`
                      : activeLink
                        ? `Send Full Payment Link via ${channelLabel}`
                        : `Generate & Send via ${channelLabel}`}
                  </Button>
                </div>
              </div>
            );
          })()}
        </DialogContent>
      </Dialog>
    </div>
  );
}
