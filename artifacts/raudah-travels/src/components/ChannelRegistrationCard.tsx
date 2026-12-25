import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import {
  MessageCircle,
  Send,
  Copy,
  Check,
  ExternalLink,
  Link2,
  Unlink,
  ChevronDown,
  ChevronUp,
  Sparkles,
  ShieldCheck,
  Clock,
  Loader2,
  RefreshCw,
} from "lucide-react";

export interface ChannelRegistrationCardProps {
  mode: "user" | "agent" | "staff";
  compact?: boolean;
  packageId?: string;
  packageName?: string;
  allowAccountLink?: boolean;
  className?: string;
}

interface ChannelInfo {
  enabled: boolean;
  whatsappEnabled: boolean;
  whatsappProvider: "twilio" | "meta" | null;
  whatsappNumber: string;
  whatsappSandbox?: boolean;
  whatsappStartText?: string;
  whatsappUrl: string | null;
  telegramEnabled: boolean;
  telegramBotUsername: string;
  telegramUrl: string | null;
}

interface ChannelLinkItem {
  id: string;
  channel: "whatsapp" | "telegram";
  channelUserId: string;
  displayLabel: string | null;
  linkedVia: string;
  createdAt: string;
}

interface NormalizedChannelData {
  authenticated: boolean;
  role: "staff" | "agent" | "user";
  profileName: string;
  canDirectBook: boolean;
  agentName: string | null;
  agentCode: string | null;
  channels: ChannelInfo;
  links: ChannelLinkItem[];
}

interface LinkCodeResult {
  code: string;
  expiresAt: string;
  whatsappUrl: string | null;
  telegramUrl: string | null;
}

function extractWhatsAppDigits(ch: Record<string, unknown>): string {
  if (typeof ch.whatsappNumber === "string" && ch.whatsappNumber.trim()) {
    return ch.whatsappNumber.replace(/^whatsapp:/i, "").replace(/\D/g, "");
  }
  if (typeof ch.whatsappUrl === "string") {
    const m = ch.whatsappUrl.match(/wa\.me\/(\d+)/i);
    if (m?.[1]) return m[1];
  }
  return "";
}

function extractTelegramUsername(ch: Record<string, unknown>): string {
  if (typeof ch.telegramBotUsername === "string" && ch.telegramBotUsername.trim()) {
    return ch.telegramBotUsername.trim().replace(/^@/, "");
  }
  if (typeof ch.telegramUrl === "string") {
    const m = ch.telegramUrl.match(/t\.me\/([A-Za-z0-9_]+)/i);
    if (m?.[1]) return m[1];
  }
  return "";
}

function normalizeChannelInfo(ch: Record<string, unknown>): ChannelInfo {
  return {
    enabled: Boolean(ch.enabled),
    whatsappEnabled: Boolean(ch.whatsappEnabled),
    whatsappProvider:
      ch.whatsappProvider === "twilio" || ch.whatsappProvider === "meta"
        ? ch.whatsappProvider
        : null,
    whatsappNumber: extractWhatsAppDigits(ch),
    whatsappSandbox: Boolean(ch.whatsappSandbox),
    whatsappStartText: typeof ch.whatsappStartText === "string" ? ch.whatsappStartText : undefined,
    whatsappUrl: typeof ch.whatsappUrl === "string" ? ch.whatsappUrl : null,
    telegramEnabled: Boolean(ch.telegramEnabled),
    telegramBotUsername: extractTelegramUsername(ch),
    telegramUrl: typeof ch.telegramUrl === "string" ? ch.telegramUrl : null,
  };
}

function parseChannelData(raw: unknown): NormalizedChannelData | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;

  if (obj.channels && typeof obj.channels === "object" && Array.isArray(obj.links)) {
    const ch = obj.channels as Record<string, unknown>;
    if (typeof ch.enabled !== "boolean") return null;
    return {
      authenticated: typeof obj.authenticated === "boolean" ? obj.authenticated : true,
      role:
        obj.role === "staff" || obj.role === "agent" || obj.role === "user"
          ? obj.role
          : "user",
      profileName: typeof obj.profileName === "string" ? obj.profileName : "",
      canDirectBook: Boolean(obj.canDirectBook),
      agentName: typeof obj.agentName === "string" ? obj.agentName : null,
      agentCode: typeof obj.agentCode === "string" ? obj.agentCode : null,
      channels: normalizeChannelInfo(ch),
      links: obj.links as ChannelLinkItem[],
    };
  }

  if (typeof obj.enabled === "boolean") {
    return {
      authenticated: false,
      role: "user",
      profileName: "",
      canDirectBook: false,
      agentName: null,
      agentCode: null,
      channels: normalizeChannelInfo(obj),
      links: [],
    };
  }

  return null;
}

async function fetchChannelData(useAuthenticated: boolean): Promise<NormalizedChannelData | null> {
  if (typeof fetch !== "function") return null;
  try {
    if (useAuthenticated) {
      const res = await fetch("/api/channel-links", { credentials: "include" });
      if (res && res.ok) {
        const json = await res.json().catch(() => null);
        const parsed = parseChannelData(json);
        if (parsed) return parsed;
      }
      // Fall back to public metadata only when an unauthenticated user visits a user card
      if (!res || res.status === 401 || res.status === 403) {
        const pubRes = await fetch("/api/public/channel-registration", { credentials: "include" });
        if (pubRes && pubRes.ok) {
          const pubJson = await pubRes.json().catch(() => null);
          return parseChannelData(pubJson);
        }
      }
      return null;
    }

    const res = await fetch("/api/public/channel-registration", { credentials: "include" });
    if (!res || !res.ok) return null;
    const json = await res.json().catch(() => null);
    return parseChannelData(json);
  } catch {
    return null;
  }
}

function maskChannelIdentifier(link: ChannelLinkItem): string {
  const id = String(link.channelUserId || "").trim();
  if (link.channel === "whatsapp") {
    const digits = id.replace(/\D/g, "");
    if (digits.length >= 7) {
      return `+${digits.slice(0, 3)}••••${digits.slice(-4)}`;
    }
    return digits ? `+${digits}` : "WhatsApp account";
  }
  if (id.length > 4) {
    return `ID ••••${id.slice(-4)}`;
  }
  return id ? `ID ${id}` : "Telegram account";
}

function formatRemainingMinutes(expiresAt: string, nowMs: number): string {
  const diffMs = new Date(expiresAt).getTime() - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "Code expired";
  const mins = Math.max(1, Math.ceil(diffMs / 60000));
  return mins === 1 ? "Valid ~1 min" : `Valid ${mins} min`;
}

export default function ChannelRegistrationCard({
  mode,
  compact = false,
  packageId,
  packageName,
  allowAccountLink = false,
  className = "",
}: ChannelRegistrationCardProps) {
  const { toast } = useToast();
  const useAuthenticated = mode !== "user" || allowAccountLink;

  const query = useQuery<NormalizedChannelData | null>({
    queryKey: [useAuthenticated ? "channel-links" : "public-channel-registration", mode],
    queryFn: () => fetchChannelData(useAuthenticated),
    staleTime: 60_000,
    retry: false,
  });

  const data = parseChannelData(query?.data);
  const isLoading = Boolean(query?.isLoading);
  const isFetching = Boolean(query?.isFetching);

  const [expanded, setExpanded] = useState(!compact);
  const [showUserLinkPanel, setShowUserLinkPanel] = useState(false);
  const [linkCode, setLinkCode] = useState<LinkCodeResult | null>(null);
  const [generating, setGenerating] = useState(false);
  const [copied, setCopied] = useState(false);
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null);
  const [removedLinkIds, setRemovedLinkIds] = useState<string[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!linkCode) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [linkCode]);

  const handleGenerateCode = async () => {
    if (generating) return;
    setGenerating(true);
    try {
      const res = await fetch("/api/channel-links/code", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.code) {
        throw new Error(json?.error || "Could not generate connection code");
      }
      setLinkCode({
        code: String(json.code),
        expiresAt: String(json.expiresAt || new Date(Date.now() + 10 * 60_000).toISOString()),
        whatsappUrl: typeof json.whatsappUrl === "string" ? json.whatsappUrl : null,
        telegramUrl: typeof json.telegramUrl === "string" ? json.telegramUrl : null,
      });
      setCopied(false);
      setExpanded(true);
      setShowUserLinkPanel(true);
    } catch (err) {
      toast({
        title: "Could not create link code",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setGenerating(false);
    }
  };

  const handleCopyCode = async () => {
    if (!linkCode?.code) return;
    try {
      await navigator.clipboard.writeText(linkCode.code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast({ title: "Copy failed", description: `Code: ${linkCode.code}` });
    }
  };

  const handleRefreshLinks = async () => {
    if (refreshing || !query?.refetch) return;
    setRefreshing(true);
    try {
      await query.refetch();
      setRemovedLinkIds([]);
    } finally {
      setRefreshing(false);
    }
  };

  const handleUnlink = async (id: string) => {
    if (unlinkingId) return;
    setUnlinkingId(id);
    try {
      const res = await fetch(`/api/channel-links/${encodeURIComponent(id)}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) {
        const json = await res.json().catch(() => null);
        throw new Error(json?.error || "Could not unlink channel");
      }
      setRemovedLinkIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
      toast({ title: "Channel unlinked" });
      void query?.refetch?.();
    } catch (err) {
      toast({
        title: "Unlink failed",
        description: err instanceof Error ? err.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setUnlinkingId(null);
    }
  };

  // Explicit full-view modal loading/error state (never affects compact portal placements or unit tests)
  if (!data) {
    if (!compact && mode !== "user") {
      if (isLoading) {
        return (
          <div className={`rounded-2xl border border-[#DCE3F0] bg-white p-5 ${className}`}>
            <div className="flex items-center gap-2 text-sm text-[#64748B]">
              <Loader2 className="w-4 h-4 animate-spin text-[#2D3199]" />
              <span>Loading WhatsApp &amp; Telegram connection details…</span>
            </div>
          </div>
        );
      }
      return (
        <div
          className={`rounded-2xl border border-amber-200 bg-amber-50/70 p-5 ${className}`}
          data-testid={`channel-registration-error-${mode}`}
        >
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <p className="text-sm text-amber-900">
              Could not load WhatsApp &amp; Telegram connection details. Please try again.
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isFetching}
              onClick={() => void query.refetch()}
              className="rounded-xl border-amber-300 bg-white text-amber-900 hover:bg-amber-100 gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isFetching ? "animate-spin" : ""}`} />
              <span>Retry</span>
            </Button>
          </div>
        </div>
      );
    }
    return null;
  }

  const { channels } = data;
  const activeLinks = data.links.filter((l) => !removedLinkIds.includes(l.id));
  const codeExpired = linkCode ? new Date(linkCode.expiresAt).getTime() <= nowMs : false;

  // ── NORMAL USER / PUBLIC MODE ──────────────────────────────────────────
  if (mode === "user") {
    if (!channels.enabled) return null;

    const waDigits = channels.whatsappNumber;
    const tgUsername = channels.telegramBotUsername;

    const isExplicitSandbox = channels.whatsappSandbox === true;
    const isDefaultSandbox = isExplicitSandbox || (!packageId && waDigits === "14155238886");
    const defaultWaStart = channels.whatsappStartText || (isDefaultSandbox ? "Join total-lead" : "Hi");

    const userWhatsappUrl = channels.whatsappEnabled
      ? waDigits
        ? `https://wa.me/${waDigits}?text=${encodeURIComponent(
            isExplicitSandbox ? defaultWaStart : packageId ? `register pkg_${packageId}` : defaultWaStart,
          )}`
        : channels.whatsappUrl
      : null;

    const userTelegramUrl = channels.telegramEnabled
      ? tgUsername
        ? `https://t.me/${tgUsername}${packageId ? `?start=pkg_${encodeURIComponent(packageId)}` : ""}`
        : channels.telegramUrl
      : null;

    if (!userWhatsappUrl && !userTelegramUrl) return null;

    return (
      <div
        className={`rounded-2xl border border-[#DCE3F0] bg-gradient-to-br from-[#F8FAFF] via-white to-[#EEF0FF]/60 ${
          compact ? "p-4" : "p-5 md:p-6"
        } ${className}`}
        data-testid="channel-registration-card-user"
      >
        <div className={compact ? "space-y-3" : "flex flex-col md:flex-row md:items-center md:justify-between gap-4"}>
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1 rounded-full bg-[#EEF0FF] border border-[#C7CCF5] px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-[#2D3199]">
                <Sparkles className="w-3 h-3" /> Fast Chat Registration
              </span>
              {packageName && (
                <span className="text-[11px] font-semibold text-[#64748B] truncate max-w-[220px]">
                  {packageName}
                </span>
              )}
            </div>
            <h3 className={`font-black text-[#0F172A] ${compact ? "text-sm" : "text-base"}`}>
              Prefer Chat? Register via WhatsApp or Telegram
            </h3>
            <p className="text-xs text-[#64748B] leading-relaxed">
              Just snap a photo of your passport data page and confirm in under 60 seconds.
            </p>
          </div>

          <div className={`flex flex-wrap gap-2 ${compact ? "pt-0.5" : "shrink-0"}`}>
            {userWhatsappUrl && (
              <a
                href={userWhatsappUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={`inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#25D366] hover:bg-[#1FB858] text-white font-bold transition-colors shadow-sm ${
                  compact ? "flex-1 px-3 py-2 text-xs" : "px-4 py-2.5 text-xs"
                }`}
              >
                <MessageCircle className="w-3.5 h-3.5 shrink-0" />
                <span>WhatsApp</span>
                <ExternalLink className="w-3 h-3 opacity-80 shrink-0" />
              </a>
            )}
            {userTelegramUrl && (
              <a
                href={userTelegramUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={`inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#229ED9] hover:bg-[#1B8BC2] text-white font-bold transition-colors shadow-sm ${
                  compact ? "flex-1 px-3 py-2 text-xs" : "px-4 py-2.5 text-xs"
                }`}
              >
                <Send className="w-3.5 h-3.5 shrink-0" />
                <span>Telegram</span>
                <ExternalLink className="w-3 h-3 opacity-80 shrink-0" />
              </a>
            )}
          </div>
        </div>

        {/* Optional subtle account-linking section for signed-in pilgrims on UserDashboardIndex */}
        {allowAccountLink && data.authenticated && (
          <div className="mt-3 pt-3 border-t border-[#E2E8F0]/80">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 flex-wrap">
                {activeLinks.length > 0 ? (
                  activeLinks.map((link) => (
                    <span
                      key={link.id}
                      className="inline-flex items-center gap-1.5 rounded-full bg-white border border-[#DCE3F0] px-2.5 py-1 text-[11px] font-semibold text-[#334155]"
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          link.channel === "whatsapp" ? "bg-[#25D366]" : "bg-[#229ED9]"
                        }`}
                      />
                      <span>
                        {link.channel === "whatsapp" ? "WhatsApp" : "Telegram"} ·{" "}
                        {link.displayLabel || maskChannelIdentifier(link)}
                      </span>
                      <button
                        type="button"
                        disabled={unlinkingId === link.id}
                        onClick={() => handleUnlink(link.id)}
                        className="text-[#94A3B8] hover:text-red-600 ml-0.5"
                        title="Unlink account"
                      >
                        <Unlink className="w-3 h-3" />
                      </button>
                    </span>
                  ))
                ) : (
                  <span className="text-[11px] text-[#64748B]">
                    Link your chat to keep bookings synced with your pilgrim account.
                  </span>
                )}
              </div>

              <button
                type="button"
                disabled={generating}
                onClick={() => {
                  if (showUserLinkPanel && linkCode && !codeExpired) {
                    setShowUserLinkPanel(false);
                  } else {
                    void handleGenerateCode();
                  }
                }}
                className="inline-flex items-center gap-1 text-xs font-bold text-[#2D3199] hover:text-[#1C1F66] transition-colors"
              >
                {generating ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Link2 className="w-3.5 h-3.5" />
                )}
                <span>{activeLinks.length > 0 ? "Link another channel" : "Link my account"}</span>
              </button>
            </div>

            {showUserLinkPanel && linkCode && (
              <div className="mt-3 rounded-xl bg-white border border-[#DCE3F0] p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <code className="rounded-lg bg-[#F1F5F9] px-3 py-1 font-mono text-sm font-black tracking-wider text-[#0F172A]">
                      {linkCode.code}
                    </code>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={handleCopyCode}
                      className="h-7 rounded-lg text-xs px-2.5"
                    >
                      {copied ? <Check className="w-3 h-3 mr-1 text-emerald-600" /> : <Copy className="w-3 h-3 mr-1" />}
                      {copied ? "Copied" : "Copy"}
                    </Button>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-bold ${
                      codeExpired
                        ? "bg-red-50 text-red-700 border border-red-200"
                        : "bg-amber-50 text-amber-700 border border-amber-200"
                    }`}
                  >
                    <Clock className="w-3 h-3" />
                    {formatRemainingMinutes(linkCode.expiresAt, nowMs)}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {linkCode.whatsappUrl && (
                    <a
                      href={linkCode.whatsappUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[#25D366] hover:bg-[#1FB858] px-3.5 py-2 text-xs font-bold text-white transition-colors"
                    >
                      <MessageCircle className="w-3.5 h-3.5" />
                      Open in WhatsApp
                      <ExternalLink className="w-3 h-3 opacity-80" />
                    </a>
                  )}
                  {linkCode.telegramUrl && (
                    <a
                      href={linkCode.telegramUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[#229ED9] hover:bg-[#1B8BC2] px-3.5 py-2 text-xs font-bold text-white transition-colors"
                    >
                      <Send className="w-3.5 h-3.5" />
                      Open in Telegram
                      <ExternalLink className="w-3 h-3 opacity-80" />
                    </a>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  // ── STAFF & AGENT MODE ─────────────────────────────────────────────────
  const isStaff = mode === "staff";
  const whatsappLabel =
    channels.whatsappProvider === "twilio" ? "Twilio WhatsApp" : "WhatsApp";

  return (
    <div
      className={`rounded-2xl border border-[#DCE3F0] bg-white shadow-sm overflow-hidden ${className}`}
      data-testid={`channel-registration-card-${mode}`}
    >
      {/* Top header / compact banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3.5 sm:px-5 bg-gradient-to-r from-[#F8FAFF] via-white to-[#EEF0FF]/50">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-[#EEF0FF] border border-[#C7CCF5] flex items-center justify-center shrink-0 mt-0.5">
            <MessageCircle className="w-4 h-4 text-[#2D3199]" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h3 className="font-black text-[#0F172A] text-sm leading-tight">
                Register Pilgrims via WhatsApp &amp; Telegram
              </h3>
              {channels.enabled ? (
                <>
                  {channels.whatsappEnabled && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-bold text-emerald-700">
                      <span className="w-1.5 h-1.5 rounded-full bg-[#25D366]" />
                      {whatsappLabel}
                    </span>
                  )}
                  {channels.telegramEnabled && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-sky-50 border border-sky-200 px-2 py-0.5 text-[10px] font-bold text-sky-700">
                      <span className="w-1.5 h-1.5 rounded-full bg-[#229ED9]" />
                      Telegram
                    </span>
                  )}
                </>
              ) : (
                <span className="inline-flex items-center rounded-full bg-amber-50 border border-amber-200 px-2 py-0.5 text-[10px] font-bold text-amber-700">
                  Paused
                </span>
              )}
              {activeLinks.length > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-[#EEF0FF] border border-[#C7CCF5] px-2 py-0.5 text-[10px] font-bold text-[#2D3199]">
                  <ShieldCheck className="w-3 h-3" />
                  {activeLinks.length} linked
                </span>
              )}
            </div>
            <p className="text-xs text-[#64748B] mt-0.5">
              {!channels.enabled
                ? "WhatsApp/Telegram registration is currently paused — an administrator can enable it in Settings."
                : isStaff
                  ? "Link your WhatsApp or Telegram to register walk-in or group pilgrims directly from chat."
                  : "Link your WhatsApp or Telegram to register clients from chat with automatic agency & commission attribution."}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {channels.enabled && (
            <Button
              type="button"
              size="sm"
              disabled={generating}
              onClick={handleGenerateCode}
              className="bg-[#2D3199] hover:bg-[#1C1F66] text-white rounded-xl text-xs font-bold h-8 px-3 gap-1.5"
            >
              {generating ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Link2 className="w-3.5 h-3.5" />
              )}
              Connect WhatsApp / Telegram
            </Button>
          )}
          {compact && (
            <button
              type="button"
              onClick={() => setExpanded((e) => !e)}
              aria-label={expanded ? "Collapse chat registration details" : "Expand chat registration details"}
              className="w-8 h-8 rounded-xl border border-[#DCE3F0] bg-white hover:bg-[#F8FAFF] flex items-center justify-center text-[#64748B] transition-colors"
            >
              {expanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>
          )}
        </div>
      </div>

      {/* Expandable body */}
      {expanded && (
        <div className="border-t border-[#F1F5F9] px-4 py-4 sm:px-5 space-y-4">
          {!channels.enabled && (
            <div className="rounded-xl bg-amber-50/70 border border-amber-200 px-3.5 py-2.5 text-xs text-amber-900">
              WhatsApp/Telegram registration is currently paused — an administrator can enable it in Settings.
            </div>
          )}

          {/* Generated Link Code & 1-Tap Deep Links */}
          {linkCode && (
            <div className="rounded-2xl border border-[#C7CCF5] bg-[#F8FAFF] p-4 space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <p className="text-xs font-black uppercase tracking-wider text-[#2D3199]">
                  One-Time Connection Code
                </p>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                    codeExpired
                      ? "bg-red-50 text-red-700 border border-red-200"
                      : "bg-amber-50 text-amber-800 border border-amber-200"
                  }`}
                >
                  <Clock className="w-3 h-3" />
                  {formatRemainingMinutes(linkCode.expiresAt, nowMs)}
                </span>
              </div>

              <div className="flex items-center gap-2.5 flex-wrap">
                <div className="rounded-xl bg-white border-2 border-[#2D3199]/20 px-4 py-2 font-mono text-lg sm:text-xl font-black tracking-[0.14em] text-[#0F172A] select-all">
                  {linkCode.code}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={handleCopyCode}
                  className="rounded-xl h-9 text-xs font-bold border-[#DCE3F0]"
                >
                  {copied ? (
                    <>
                      <Check className="w-3.5 h-3.5 mr-1.5 text-emerald-600" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5 mr-1.5" />
                      Copy
                    </>
                  )}
                </Button>
                {codeExpired && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={generating}
                    onClick={handleGenerateCode}
                    className="rounded-xl h-9 text-xs font-bold"
                  >
                    <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
                    New Code
                  </Button>
                )}
              </div>

              <div className="flex flex-wrap gap-2.5 pt-1">
                {linkCode.whatsappUrl && (
                  <a
                    href={linkCode.whatsappUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#25D366] hover:bg-[#1FB858] px-4 py-2.5 text-xs font-bold text-white shadow-sm transition-colors"
                  >
                    <MessageCircle className="w-4 h-4" />
                    Open in WhatsApp
                    <ExternalLink className="w-3.5 h-3.5 opacity-85" />
                  </a>
                )}
                {linkCode.telegramUrl && (
                  <a
                    href={linkCode.telegramUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#229ED9] hover:bg-[#1B8BC2] px-4 py-2.5 text-xs font-bold text-white shadow-sm transition-colors"
                  >
                    <Send className="w-4 h-4" />
                    Open in Telegram
                    <ExternalLink className="w-3.5 h-3.5 opacity-85" />
                  </a>
                )}
              </div>
            </div>
          )}

          {/* Currently Linked Accounts */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2">
                <p className="text-[11px] font-black uppercase tracking-wider text-[#64748B]">
                  Linked Accounts
                </p>
                <button
                  type="button"
                  disabled={refreshing || isFetching}
                  onClick={handleRefreshLinks}
                  aria-label="Refresh linked accounts"
                  className="inline-flex items-center gap-1 rounded-lg border border-[#DCE3F0] bg-white hover:bg-[#F8FAFF] px-2 py-0.5 text-[11px] font-semibold text-[#64748B] hover:text-[#2D3199] transition-colors disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${refreshing || isFetching ? "animate-spin" : ""}`} />
                  <span>Refresh</span>
                </button>
              </div>
              {isStaff && (
                <span className="text-[11px] font-semibold text-[#2D3199]">
                  {data.canDirectBook
                    ? "Instant booking & Paystack link enabled"
                    : "Submissions route to Channel Review Queue"}
                </span>
              )}
              {!isStaff && data.agentName && (
                <span className="text-[11px] font-semibold text-[#2D3199]">
                  Agency: {data.agentName}
                </span>
              )}
            </div>

            {activeLinks.length === 0 ? (
              <p className="text-xs text-[#94A3B8] bg-[#F8FAFC] border border-dashed border-[#DCE3F0] rounded-xl px-3.5 py-2.5">
                No WhatsApp or Telegram accounts linked yet. Click <strong>Connect WhatsApp / Telegram</strong> above to generate a 1-tap code.
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {activeLinks.map((link) => (
                  <div
                    key={link.id}
                    className="flex items-center justify-between gap-2 rounded-xl border border-[#DCE3F0] bg-[#F8FAFF] px-3 py-2.5"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div
                        className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 text-white ${
                          link.channel === "whatsapp" ? "bg-[#25D366]" : "bg-[#229ED9]"
                        }`}
                      >
                        {link.channel === "whatsapp" ? (
                          <MessageCircle className="w-3.5 h-3.5" />
                        ) : (
                          <Send className="w-3.5 h-3.5" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-[#0F172A] truncate">
                          {link.displayLabel || (link.channel === "whatsapp" ? "WhatsApp" : "Telegram")}
                        </p>
                        <p className="text-[11px] text-[#64748B] truncate">
                          {link.channel === "whatsapp" ? "WhatsApp" : "Telegram"} ·{" "}
                          {maskChannelIdentifier(link)}
                        </p>
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={unlinkingId === link.id}
                      onClick={() => handleUnlink(link.id)}
                      className="h-7 px-2 text-xs text-red-600 hover:text-red-700 hover:bg-red-50 rounded-lg shrink-0"
                    >
                      {unlinkingId === link.id ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <>
                          <Unlink className="w-3 h-3 mr-1" />
                          Unlink
                        </>
                      )}
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 3-Step Role-Tailored Guide */}
          <div className="rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] p-3.5 space-y-2">
            <p className="text-[11px] font-black uppercase tracking-wider text-[#64748B]">
              How it works
            </p>
            {isStaff ? (
              <ol className="text-xs text-[#334155] space-y-1.5 list-decimal list-inside">
                <li>Tap <strong>Open in WhatsApp</strong> or <strong>Open in Telegram</strong> &amp; send the pre-filled code.</li>
                <li>Send a pilgrim&apos;s passport photo or start a group (2–20).</li>
                <li>Confirm to create the booking &amp; Paystack link immediately, or send to review.</li>
              </ol>
            ) : (
              <>
                <ol className="text-xs text-[#334155] space-y-1.5 list-decimal list-inside">
                  <li>Tap <strong>Open in WhatsApp</strong> or <strong>Open in Telegram</strong> &amp; send the pre-filled code.</li>
                  <li>Send a client&apos;s passport photo (or tap <strong>1 Client</strong> / <strong>Group 2–20</strong>).</li>
                  <li>All clients are automatically linked to your agency &amp; commission.</li>
                </ol>
                {data.agentCode && (
                  <p className="text-[11px] text-[#2D3199] bg-[#EEF0FF] border border-[#C7CCF5] rounded-lg px-2.5 py-1.5 mt-1">
                    Quick WhatsApp shortcut: from your registered agency number, you can also send{" "}
                    <code className="font-mono font-bold">/agent {data.agentCode}</code> directly.
                  </p>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
