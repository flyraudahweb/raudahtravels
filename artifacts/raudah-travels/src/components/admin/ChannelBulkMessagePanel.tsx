import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Send,
  Users,
  MessageCircle,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Clock,
  Sparkles,
  Megaphone,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { useToast } from "@/hooks/use-toast";

interface BroadcastPackageOption {
  id: string;
  name: string;
  category: "budget" | "standard" | "premium" | string;
  type: string;
  departureDate: string;
  returnDate: string;
  durationDays: number;
  confirmedCount: number;
  pendingCount: number;
  activeCount: number;
}

interface BroadcastPreviewResult {
  totalBookingsMatched: number;
  uniqueRecipients: number;
  whatsappCount: number;
  telegramCount: number;
  unreachableCount: number;
  capped: boolean;
  maxRecipients: number;
  channelsAvailable: {
    whatsapp: boolean;
    telegram: boolean;
    workerEnabled?: boolean;
  };
  sampleRecipients: Array<{
    channel: "whatsapp" | "telegram";
    pilgrimName: string;
    maskedContact: string;
    bookingReference: string;
    bookingStatus: string;
    packageName: string;
    packageCategory: string;
    departureDate: string | null;
    returnDate: string | null;
    durationDays: number | null;
    roomType: string | null;
  }>;
  sampleRenderedMessage: string | null;
}

interface BroadcastHistoryItem {
  id: string;
  broadcastId: string | null;
  staffName: string;
  packageLabel: string;
  messagePreview: string;
  queuedCount: number;
  whatsappCount: number;
  telegramCount: number;
  skippedCount: number;
  delivery: {
    completed: number;
    skipped?: number;
    pending: number;
    failed: number;
  };
  createdAt: string;
}

const CATEGORY_LABELS: Record<string, string> = {
  all: "All Package Tiers",
  budget: "Economy (Budget)",
  standard: "Standard",
  premium: "Luxury (Premium)",
};

const BOOKING_STATUS_LABELS: Record<string, string> = {
  active: "All Active (Confirmed + Pending)",
  confirmed: "Confirmed & Paid Only",
  pending: "Pending Payment Only",
};

function makeIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `bc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const PLACEHOLDERS = [
  { token: "{name}", label: "Pilgrim Name" },
  { token: "{package}", label: "Package" },
  { token: "{reference}", label: "Booking Ref" },
  { token: "{departure}", label: "Departure" },
  { token: "{return}", label: "Return" },
  { token: "{days}", label: "Days" },
  { token: "{room}", label: "Room Type" },
];

export default function ChannelBulkMessagePanel() {
  const { toast } = useToast();
  const qc = useQueryClient();

  const [packageCategory, setPackageCategory] = useState<"all" | "budget" | "standard" | "premium">("all");
  const [packageId, setPackageId] = useState<string>("all");
  const [bookingStatus, setBookingStatus] = useState<"active" | "confirmed" | "pending">("active");
  const [channel, setChannel] = useState<"all" | "whatsapp" | "telegram">("all");
  const [message, setMessage] = useState<string>("");
  const [showSampleList, setShowSampleList] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [sendIdempotencyKey, setSendIdempotencyKey] = useState<string>(() => makeIdempotencyKey());

  const {
    data: pkgData,
    isLoading: loadingPackages,
    isError: isPackagesError,
    refetch: refetchPackages,
  } = useQuery<{
    packages: BroadcastPackageOption[];
  }>({
    queryKey: ["channel-broadcast-packages"],
    queryFn: async () => {
      const res = await fetch("/api/admin/ai-registrations/broadcast/packages", {
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load packages");
      return res.json();
    },
  });

  const allPackages = pkgData?.packages ?? [];
  const filteredPackages = useMemo(() => {
    if (packageCategory === "all") return allPackages;
    return allPackages.filter((p) => p.category === packageCategory);
  }, [allPackages, packageCategory]);

  const countForStatus = (pkg: BroadcastPackageOption) => {
    if (bookingStatus === "confirmed") return pkg.confirmedCount;
    if (bookingStatus === "pending") return pkg.pendingCount;
    return pkg.activeCount;
  };

  const handleCategoryChange = (nextCategory: "all" | "budget" | "standard" | "premium") => {
    setPackageCategory(nextCategory);
    if (packageId !== "all") {
      const stillValid =
        nextCategory === "all" ||
        allPackages.some((p) => p.id === packageId && p.category === nextCategory);
      if (!stillValid) setPackageId("all");
    }
    setSendIdempotencyKey(makeIdempotencyKey());
  };

  const filterKey = useMemo(
    () => ({ packageId, packageCategory, bookingStatus, channel }),
    [packageId, packageCategory, bookingStatus, channel],
  );

  const {
    data: preview,
    isFetching: loadingPreview,
    isError: isPreviewError,
    error: previewError,
    refetch: refetchPreview,
  } = useQuery<BroadcastPreviewResult>({
    queryKey: ["channel-broadcast-preview", filterKey],
    queryFn: async () => {
      const res = await fetch("/api/admin/ai-registrations/broadcast/preview", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(filterKey),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Could not preview recipients");
      }
      return res.json();
    },
  });

  const {
    data: historyData,
    isLoading: loadingInitialHistory,
    isFetching: loadingHistory,
    isError: isHistoryError,
    refetch: refetchHistory,
  } = useQuery<{ broadcasts: BroadcastHistoryItem[] }>({
    queryKey: ["channel-broadcast-history"],
    queryFn: async () => {
      const res = await fetch("/api/admin/ai-registrations/broadcast/history", {
        credentials: "include",
      });
      if (!res.ok) throw new Error("Failed to load broadcast history");
      return res.json();
    },
    refetchInterval: 15_000,
  });

  const sendMutation = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/admin/ai-registrations/broadcast/send", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...filterKey,
          message: message.trim(),
          confirm: true,
          idempotencyKey: sendIdempotencyKey,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.error || "Failed to queue bulk message");
      }
      return body as {
        broadcastId: string;
        queuedCount: number;
        whatsappCount: number;
        telegramCount: number;
        skippedCount: number;
      };
    },
    onSuccess: (res) => {
      setConfirmOpen(false);
      setMessage("");
      setSendIdempotencyKey(makeIdempotencyKey());
      toast({
        title: `Queued ${res.queuedCount} message${res.queuedCount === 1 ? "" : "s"}`,
        description: `WhatsApp: ${res.whatsappCount} · Telegram: ${res.telegramCount}${
          res.skippedCount > 0 ? ` · Skipped: ${res.skippedCount}` : ""
        }`,
      });
      qc.invalidateQueries({ queryKey: ["channel-broadcast-history"] });
    },
    onError: (err: any) => {
      toast({
        title: "Broadcast failed",
        description: err?.message || "Could not queue bulk message.",
        variant: "destructive",
      });
    },
  });

  const deliverableCount = useMemo(() => {
    if (!preview) return 0;
    let total = 0;
    if (preview.channelsAvailable.whatsapp) total += preview.whatsappCount;
    if (preview.channelsAvailable.telegram) total += preview.telegramCount;
    return total;
  }, [preview]);

  const workerPaused = preview?.channelsAvailable.workerEnabled === false;

  const isRecipientDeliverable = (ch: "whatsapp" | "telegram") =>
    ch === "whatsapp"
      ? Boolean(preview?.channelsAvailable.whatsapp)
      : Boolean(preview?.channelsAvailable.telegram);

  const renderedSample = useMemo(() => {
    const trimmed = message.trim();
    const first = preview?.sampleRecipients?.find((r) => isRecipientDeliverable(r.channel));
    if (!trimmed || !first) return null;
    const fmtDate = (raw?: string | null) => {
      if (!raw) return "TBA";
      const dateOnly = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
      const d = dateOnly
        ? new Date(Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])))
        : new Date(raw);
      return Number.isNaN(d.getTime())
        ? "TBA"
        : d.toLocaleDateString("en-GB", {
            day: "numeric",
            month: "short",
            year: "numeric",
            ...(dateOnly ? { timeZone: "UTC" } : {}),
          });
    };
    const daysLabel =
      first.durationDays && first.durationDays > 0
        ? `${first.durationDays} ${first.durationDays === 1 ? "day" : "days"}`
        : "TBA";
    const map: Record<string, string> = {
      name: first.pilgrimName,
      package: first.packageName,
      reference: first.bookingReference,
      departure: fmtDate(first.departureDate),
      return: fmtDate(first.returnDate),
      days: daysLabel,
      room: first.roomType || "Not included",
    };
    return trimmed.replace(/\{(name|package|reference|departure|return|days|room)\}/gi, (_, k: string) => map[k.toLowerCase()] ?? "");
  }, [message, preview?.sampleRecipients, preview?.channelsAvailable]);

  const audienceLabel = useMemo(() => {
    if (packageId !== "all") {
      const found = allPackages.find((p) => p.id === packageId);
      if (found) return found.name;
    }
    return CATEGORY_LABELS[packageCategory] ?? "Selected Package Group";
  }, [packageId, packageCategory, allPackages]);

  const trimmedLength = message.trim().length;
  const overMaxLength = trimmedLength > 1500;
  const canSend =
    trimmedLength >= 5 &&
    !overMaxLength &&
    deliverableCount > 0 &&
    !workerPaused &&
    !loadingPreview &&
    !isPreviewError &&
    Boolean(preview) &&
    !sendMutation.isPending;

  return (
    <div className="space-y-6" data-testid="channel-bulk-message-panel">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Audience + Composer */}
        <div className="lg:col-span-7 space-y-5">
          <div className="bg-white rounded-2xl border border-[#DCE3F0] p-5 shadow-xs space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <div className="w-9 h-9 rounded-xl bg-[#EEF0FF] text-[#2D3199] flex items-center justify-center">
                  <Megaphone className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-base font-black text-[#0F172A]">
                    Target Pilgrims by Package
                  </h2>
                  <p className="text-xs text-[#64748B]">
                    Message all Economy, Standard, Luxury, or specific package holders on WhatsApp &amp; Telegram
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => refetchPreview()}
                disabled={loadingPreview}
                className="rounded-xl border-[#DCE3F0] text-xs gap-1.5"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingPreview ? "animate-spin" : ""}`} />
                Refresh
              </Button>
            </div>

            {isPackagesError && (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
              >
                <span>Could not load package options. Check your connection and retry.</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => refetchPackages()}
                  className="h-7 rounded-lg border-red-200 bg-white text-xs text-red-700"
                >
                  Retry
                </Button>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-[#334155] mb-1.5">
                  Package Tier / Category
                </label>
                <Select
                  value={packageCategory}
                  onValueChange={(v) => handleCategoryChange(v as any)}
                >
                  <SelectTrigger className="rounded-xl border-[#DCE3F0] h-11">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Package Tiers</SelectItem>
                    <SelectItem value="budget">Economy (Budget)</SelectItem>
                    <SelectItem value="standard">Standard</SelectItem>
                    <SelectItem value="premium">Luxury (Premium)</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#334155] mb-1.5">
                  Specific Package
                </label>
                <Select
                  value={packageId}
                  onValueChange={(v) => {
                    setPackageId(v);
                    setSendIdempotencyKey(makeIdempotencyKey());
                  }}
                  disabled={loadingPackages}
                >
                  <SelectTrigger className="rounded-xl border-[#DCE3F0] h-11">
                    <SelectValue placeholder="All matching packages" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">
                      {packageCategory === "all"
                        ? "All Package Tiers"
                        : `All ${CATEGORY_LABELS[packageCategory]}`}{" "}
                      ({filteredPackages.reduce((s, p) => s + countForStatus(p), 0)} bookings)
                    </SelectItem>
                    {filteredPackages.map((pkg) => (
                      <SelectItem key={pkg.id} value={pkg.id}>
                        {pkg.name} ({countForStatus(pkg)}{" "}
                        {bookingStatus === "confirmed"
                          ? "confirmed"
                          : bookingStatus === "pending"
                            ? "pending"
                            : "active"}
                        )
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#334155] mb-1.5">
                  Booking Status
                </label>
                <Select
                  value={bookingStatus}
                  onValueChange={(v) => {
                    setBookingStatus(v as any);
                    setSendIdempotencyKey(makeIdempotencyKey());
                  }}
                >
                  <SelectTrigger className="rounded-xl border-[#DCE3F0] h-11">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="active">All Active (Confirmed + Pending)</SelectItem>
                    <SelectItem value="confirmed">Confirmed &amp; Paid Only</SelectItem>
                    <SelectItem value="pending">Pending Payment Only</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#334155] mb-1.5">
                  Channel
                </label>
                <Select
                  value={channel}
                  onValueChange={(v) => {
                    setChannel(v as any);
                    setSendIdempotencyKey(makeIdempotencyKey());
                  }}
                >
                  <SelectTrigger className="rounded-xl border-[#DCE3F0] h-11">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">WhatsApp &amp; Telegram</SelectItem>
                    <SelectItem value="whatsapp">WhatsApp Only</SelectItem>
                    <SelectItem value="telegram">Telegram Only</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {/* Live Recipient Summary Strip */}
            <div className="rounded-xl bg-[#F8FAFF] border border-[#DCE3F0] p-3.5 space-y-2.5">
              {isPreviewError ? (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
                >
                  <span>
                    {previewError instanceof Error
                      ? previewError.message
                      : "Could not load recipient preview."}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => refetchPreview()}
                    className="h-7 rounded-lg border-red-200 bg-white text-xs text-red-700"
                  >
                    Retry
                  </Button>
                </div>
              ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-[#2D3199] text-white px-3 py-1 font-bold">
                    <Users className="w-3.5 h-3.5" />
                    {loadingPreview ? "Updating…" : `${deliverableCount} Ready to Deliver`}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 px-2.5 py-1 font-semibold">
                    WhatsApp: {preview?.whatsappCount ?? 0}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-full bg-sky-50 text-sky-700 border border-sky-200 px-2.5 py-1 font-semibold">
                    Telegram: {preview?.telegramCount ?? 0}
                  </span>
                  {(preview?.unreachableCount ?? 0) > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 text-slate-600 px-2.5 py-1 font-medium">
                      Skipped (no chat/phone): {preview?.unreachableCount}
                    </span>
                  )}
                </div>
                {(preview?.sampleRecipients?.length ?? 0) > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowSampleList((v) => !v)}
                    className="inline-flex items-center gap-1 text-xs font-bold text-[#2D3199] hover:underline"
                  >
                    {showSampleList ? "Hide recipients" : "Preview recipients"}
                    {showSampleList ? (
                      <ChevronUp className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5" />
                    )}
                  </button>
                )}
              </div>
              )}

              {workerPaused && (
                <p role="alert" className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-1.5 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  WhatsApp &amp; Telegram automation is paused in Admin Settings — enable it before sending broadcasts.
                </p>
              )}

              {preview && !preview.channelsAvailable.whatsapp && preview.whatsappCount > 0 && (
                <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  WhatsApp is currently not configured — {preview.whatsappCount} WhatsApp recipients will be skipped.
                </p>
              )}
              {preview && !preview.channelsAvailable.telegram && preview.telegramCount > 0 && (
                <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  Telegram is currently not configured — {preview.telegramCount} Telegram recipients will be skipped.
                </p>
              )}
              {preview?.capped && (
                <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5">
                  Audience exceeds safety cap of {preview.maxRecipients} recipients per send. Narrow by specific package or status to target subgroups.
                </p>
              )}

              {showSampleList && preview?.sampleRecipients && (
                <div className="max-h-48 overflow-y-auto divide-y divide-[#E2E8F0] rounded-lg border border-[#DCE3F0] bg-white">
                  {preview.sampleRecipients.map((r, idx) => (
                    <div
                      key={`${r.channel}-${r.bookingReference}-${idx}`}
                      className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-bold text-[#0F172A] truncate">{r.pilgrimName}</p>
                        <p className="text-[#64748B] truncate">
                          {r.packageName} · {r.bookingReference}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {!isRecipientDeliverable(r.channel) && (
                          <span className="rounded-full bg-amber-50 text-amber-700 px-2 py-0.5 text-[10px] font-bold uppercase">
                            Skipped
                          </span>
                        )}
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                            r.channel === "whatsapp"
                              ? "bg-emerald-50 text-emerald-700"
                              : "bg-sky-50 text-sky-700"
                          }`}
                        >
                          {r.channel}
                        </span>
                        <span className="text-[#64748B] font-mono text-[11px]">
                          {r.maskedContact}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Message Composer */}
          <div className="bg-white rounded-2xl border border-[#DCE3F0] p-5 shadow-xs space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-black text-[#0F172A] flex items-center gap-1.5">
                <MessageCircle className="w-4 h-4 text-[#2D3199]" />
                Direct Message
              </h3>
              <span
                className={`text-xs tabular-nums ${
                  overMaxLength ? "font-bold text-red-600" : "text-[#64748B]"
                }`}
              >
                {trimmedLength} / 1500{overMaxLength ? " (too long)" : ""}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-semibold text-[#64748B] mr-1">
                Insert variable:
              </span>
              {PLACEHOLDERS.map((p) => (
                <button
                  key={p.token}
                  type="button"
                  onClick={() => {
                    const next = `${message}${message && !message.endsWith(" ") ? " " : ""}${p.token}`;
                    if (next.length > 1500) {
                      toast({
                        title: "Character limit reached",
                        description: "Broadcast messages can be at most 1,500 characters.",
                        variant: "destructive",
                      });
                      return;
                    }
                    setMessage(next);
                    setSendIdempotencyKey(makeIdempotencyKey());
                  }}
                  className="rounded-lg border border-[#DCE3F0] bg-[#F8FAFF] hover:bg-[#EEF0FF] px-2 py-1 text-[11px] font-bold text-[#2D3199] transition-colors"
                >
                  {p.token}
                </button>
              ))}
            </div>

            <Textarea
              value={message}
              onChange={(e) => {
                setMessage(e.target.value);
                setSendIdempotencyKey(makeIdempotencyKey());
              }}
              rows={5}
              maxLength={1500}
              placeholder="Assalamu Alaikum {name}, important update for your {package} ({departure}, {days}): ..."
              className="rounded-xl border-[#DCE3F0] text-sm"
            />

            {renderedSample && (
              <div className="rounded-xl bg-[#F8FAFF] border border-[#DCE3F0] p-3.5">
                <p className="text-[11px] font-bold uppercase tracking-wider text-[#2D3199] mb-1.5 flex items-center gap-1">
                  <Sparkles className="w-3.5 h-3.5" />
                  Sample Preview (first pilgrim)
                </p>
                <p className="text-xs text-[#0F172A] whitespace-pre-wrap leading-relaxed">
                  {renderedSample}
                </p>
              </div>
            )}

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
              <p className="text-xs text-[#64748B]">
                Messages are queued safely and audited. Telegram delivers anytime; WhatsApp free-form messages require an active 24-hour customer chat window (check delivery status on the right).
              </p>
              <Button
                type="button"
                disabled={!canSend}
                onClick={() => setConfirmOpen(true)}
                className="bg-[#2D3199] hover:bg-[#25297F] text-white rounded-xl font-bold h-11 px-5 gap-2 shrink-0"
              >
                <Send className="w-4 h-4" />
                Send to {deliverableCount} Pilgrim{deliverableCount === 1 ? "" : "s"}
              </Button>
            </div>
          </div>
        </div>

        {/* Right: Recent Bulk Broadcasts History */}
        <div className="lg:col-span-5">
          <div className="bg-white rounded-2xl border border-[#DCE3F0] p-5 shadow-xs space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-black text-[#0F172A]">Recent Bulk Broadcasts</h3>
                <p className="text-xs text-[#64748B]">Live delivery queue status</p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => refetchHistory()}
                disabled={loadingHistory}
                className="rounded-xl border-[#DCE3F0] text-xs gap-1.5"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingHistory ? "animate-spin" : ""}`} />
                Refresh
              </Button>
            </div>

            {isHistoryError ? (
              <div
                role="alert"
                className="rounded-xl border border-red-200 bg-red-50 p-4 text-center text-xs text-red-700 space-y-2"
              >
                <p>Could not load recent broadcast history. Retry before sending again to avoid duplicates.</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => refetchHistory()}
                  className="rounded-lg border-red-200 bg-white text-xs text-red-700"
                >
                  Retry
                </Button>
              </div>
            ) : loadingInitialHistory ? (
              <div className="rounded-xl border border-dashed border-[#DCE3F0] p-6 text-center text-xs text-[#64748B]">
                Loading recent broadcasts…
              </div>
            ) : !historyData?.broadcasts?.length ? (
              <div className="rounded-xl border border-dashed border-[#DCE3F0] p-6 text-center text-xs text-[#64748B]">
                No package broadcasts sent yet. Choose a package tier or specific package on the left to send your first announcement.
              </div>
            ) : (
              <div className="space-y-3 max-h-[580px] overflow-y-auto pr-1">
                {historyData.broadcasts.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-xl border border-[#DCE3F0] bg-[#FAFBFD] p-3.5 space-y-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-black text-[#1C1F66] truncate">
                          {item.packageLabel}
                        </p>
                        <p className="text-[11px] text-[#64748B]">
                          By {item.staffName} ·{" "}
                          {formatDistanceToNow(new Date(item.createdAt), { addSuffix: true })}
                        </p>
                      </div>
                      <span className="rounded-full bg-[#EEF0FF] text-[#2D3199] px-2.5 py-0.5 text-[11px] font-bold shrink-0">
                        {item.queuedCount} sent
                      </span>
                    </div>

                    <p className="text-xs text-[#334155] line-clamp-3 whitespace-pre-wrap">
                      {item.messagePreview}
                    </p>

                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] pt-1">
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 text-emerald-700 px-2 py-0.5 font-semibold">
                        <CheckCircle2 className="w-3 h-3" />
                        Processed: {item.delivery.completed}
                      </span>
                      {!!item.delivery.skipped && <span className="font-semibold text-slate-600">Skipped: {item.delivery.skipped}</span>}
                      {item.delivery.pending > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 text-amber-700 px-2 py-0.5 font-semibold">
                          <Clock className="w-3 h-3" />
                          Queued: {item.delivery.pending}
                        </span>
                      )}
                      {item.delivery.failed > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-red-50 text-red-700 px-2 py-0.5 font-semibold">
                          <AlertTriangle className="w-3 h-3" />
                          Failed: {item.delivery.failed}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Confirmation Dialog */}
      <Dialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!sendMutation.isPending) setConfirmOpen(open);
        }}
      >
        <DialogContent className="max-w-lg rounded-2xl">
          <DialogHeader>
            <DialogTitle className="text-lg font-black text-[#0F172A]">
              Confirm Bulk Channel Broadcast
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4 text-sm">
            <div className="rounded-xl bg-[#F8FAFF] border border-[#DCE3F0] p-3.5 space-y-1 text-xs">
              <p>
                <span className="text-[#64748B]">Audience:</span>{" "}
                <strong className="text-[#0F172A]">{audienceLabel}</strong>
              </p>
              <p>
                <span className="text-[#64748B]">Booking Status:</span>{" "}
                <strong className="text-[#0F172A]">
                  {BOOKING_STATUS_LABELS[bookingStatus] ?? bookingStatus}
                </strong>
              </p>
              <p>
                <span className="text-[#64748B]">Delivering to:</span>{" "}
                <strong className="text-[#2D3199]">
                  {deliverableCount} unique recipient{deliverableCount === 1 ? "" : "s"}
                </strong>{" "}
                (WhatsApp: {preview?.channelsAvailable.whatsapp ? preview.whatsappCount : 0}, Telegram:{" "}
                {preview?.channelsAvailable.telegram ? preview.telegramCount : 0})
              </p>
              {preview?.capped && (
                <p className="pt-1 text-amber-700 font-semibold">
                  Note: Audience exceeds the {preview.maxRecipients}-recipient safety cap; only the first {preview.maxRecipients} matching recipients will be queued.
                </p>
              )}
            </div>

            <div className="rounded-xl border border-[#DCE3F0] p-3.5 bg-white space-y-2">
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#64748B]">
                {renderedSample && /\{(name|package|reference|departure|return|days|room)\}/i.test(message)
                  ? "Message Preview (first pilgrim)"
                  : "Message"}
              </p>
              <p className="text-xs text-[#0F172A] whitespace-pre-wrap max-h-40 overflow-y-auto">
                {renderedSample && /\{(name|package|reference|departure|return|days|room)\}/i.test(message)
                  ? renderedSample
                  : message.trim()}
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                disabled={sendMutation.isPending}
                onClick={() => setConfirmOpen(false)}
                className="rounded-xl"
              >
                Cancel
              </Button>
              <Button
                type="button"
                disabled={sendMutation.isPending || loadingPreview || isPreviewError}
                onClick={() => sendMutation.mutate()}
                className="bg-[#2D3199] hover:bg-[#25297F] text-white rounded-xl font-bold gap-2"
              >
                <Send className="w-4 h-4" />
                {sendMutation.isPending ? "Queueing…" : "Confirm & Queue Messages"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
