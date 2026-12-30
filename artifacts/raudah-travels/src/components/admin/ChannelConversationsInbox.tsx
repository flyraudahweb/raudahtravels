import { useChatViewport } from "@/components/admin/useChatViewport";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  retryAiRegistrationJob,
  skipAiRegistrationJob,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { format, formatDistanceToNow } from "date-fns";
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  Briefcase,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileImage,
  Inbox,
  Loader2,
  MessageCircle,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  User as UserIcon,
  X,
} from "lucide-react";

/* ── Types ─────────────────────────────────────────────────────────────── */

export type ConversationFilter =
  | "all"
  | "needs_assistance"
  | "human_takeover"
  | "active"
  | "failed"
  | "payment_review" | "ocr_failed" | "booking_help"
  | "user_requested_human" | "overdue" | "unclassified";

const reviewQueues = {
  payment_review: "Payment checks", ocr_failed: "Passport review",
  booking_help: "Booking help", user_requested_human: "Human requests",
  overdue: "Waiting 30 min or more", unclassified: "Other requests",
};

export interface ConversationSummary {
  sessionId: string;
  channel: "whatsapp" | "telegram";
  channelUserId: string;
  displayName?: string | null;
  phone?: string | null;
  telegramUsername?: string | null;
  status: string;
  currentStep: string;
  needsAssistance: boolean;
  assistanceReason?: string | null;
  assistanceRequestedAt?: string | null;
  humanTakeover: boolean;
  assignedStaffId?: string | null;
  assignedStaffName?: string | null;
  lastStaffReplyAt?: string | null;
  lastMessageAt?: string | null;
  lastMessageBody?: string | null;
  lastMessageDirection?: "inbound" | "outbound" | null;
  lastMessageSender?: string | null;
  unreadCount: number;
  failedJobsCount: number;
  lastJobError?: string | null;
  linkedRole?: string | null;
  linkedName?: string | null;
  linkedAgentName?: string | null;
  latestSubmissionId?: string | null;
  latestBookingRef?: string | null;
  whatsappWindowOpen?: boolean;
}

interface ConversationsCounts {
  all: number;
  needsAssistance: number;
  humanTakeover: number;
  active: number;
  failed: number;
  unread: number;
}

interface ConversationsListResponse {
  conversations: ConversationSummary[];
  total: number;
  page: number;
  limit: number;
  counts: ConversationsCounts;
  health?: { pending: number; failed: number; oldestSeconds: number; reviewSeconds: number };
}

interface ConversationMessage {
  id: string;
  sessionId: string;
  direction: "inbound" | "outbound";
  type: string;
  body?: string | null;
  mediaR2Key?: string | null;
  mediaMimeType?: string | null;
  metadata?: {
    sender?: string;
    staffId?: string;
    staffName?: string;
    [key: string]: unknown;
  } | null;
  createdAt: string;
}

function DeliveryLabel({ status }: { status: unknown }) {
  const labels = new Map([
    ["accepted", "Provider accepted"], ["queued", "Queued"], ["sending", "Sending"],
    ["sent", "Sent"], ["delivered", "Delivered"], ["read", "Read"], ["failed", "Delivery failed"],
  ]);
  const label = typeof status === "string" && labels.get(status);
  if (!label) return null;
  return <span className={status === "failed" ? "rounded bg-red-50 text-red-800 font-bold px-1" : ""}>{label} · </span>;
}

interface FailedJobItem {
  retryable?: boolean;
  id: string;
  direction: string;
  channel: string;
  attempts?: number;
  lastError?: string | null;
  last_error?: string | null;
  createdAt?: string;
  created_at?: string;
}

interface LinkedSubmissionItem {
  id: string;
  status: string;
  bookingId?: string | null;
  bookingRef?: string | null;
  reference?: string | null;
  createdAt?: string;
}

interface LinkedActorInfo {
  role?: string | null;
  name?: string | null;
  agentName?: string | null;
  agentCode?: string | null;
  displayLabel?: string | null;
}

interface ConversationDetailResponse {
  conversation: ConversationSummary;
  messages: ConversationMessage[];
  failedJobs: FailedJobItem[];
  linkedSubmissions: LinkedSubmissionItem[];
  linkedActor?: LinkedActorInfo | null;
  whatsappWindowOpen: boolean;
}

export interface ChannelConversationsInboxProps {
  initialSessionId?: string | null;
  initialFilter?: ConversationFilter;
  onSelectSession?: (sessionId: string | null) => void;
  onOpenSubmission?: (submissionId: string) => void;
}

/* ── Constants & Helpers ───────────────────────────────────────────────── */

const QUICK_REPLIES = [
  {
    label: "Greeting & Offer Help",
    text: "Assalamu Alaikum! This is a FlyRaudah team member stepping in to help you. How can I assist with your registration?",
  },
  {
    label: "Request Clearer Passport",
    text: "Please send a bright, clear photo of the full passport bio-data page (including the bottom machine-readable lines) with no glare or cropped corners.",
  },
  {
    label: "Confirm Update",
    text: "Thank you! We have received your update and updated your record. Please let us know if you need anything else.",
  },
] as const;

const STEP_LABELS: Record<string, string> = {
  awaiting_name: "Awaiting Name",
  awaiting_contact: "Confirming Phone",
  awaiting_package: "Choosing Package",
  awaiting_passport_image: "Passport Photo",
  awaiting_confirmation: "Confirming Details",
  done: "Completed",
};

function formatStepLabel(step?: string | null): string {
  if (!step) return "Active";
  return STEP_LABELS[step] || step.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function formatAssistanceReason(reason?: string | null): string {
  if (!reason) return "This conversation has been flagged for live staff assistance.";
  switch (reason) {
    case "user_requested_human":
      return "The user requested to speak with a FlyRaudah staff member.";
    case "ocr_failed":
      return "Passport photo extraction encountered repeated issues and may need staff review.";
    case "delivery_failed":
      return "An outbound or inbound message failed to deliver and needs attention.";
    default:
      return reason.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
  }
}

function safeRelativeTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return formatDistanceToNow(d, { addSuffix: true });
}

function safeMessageTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return format(d, "MMM d, HH:mm");
}

function getConversationTitle(conv: ConversationSummary): string {
  return (
    conv.linkedName ||
    conv.displayName ||
    conv.phone ||
    (conv.telegramUsername ? `@${conv.telegramUsername.replace(/^@/, "")}` : "") ||
    conv.channelUserId
  );
}

function getConversationSubtitle(conv: ConversationSummary): string {
  const parts: string[] = [];
  if (conv.phone && conv.phone !== getConversationTitle(conv)) parts.push(conv.phone);
  if (conv.telegramUsername) {
    const handle = `@${conv.telegramUsername.replace(/^@/, "")}`;
    if (handle !== getConversationTitle(conv)) parts.push(handle);
  }
  if (parts.length === 0 && conv.channelUserId !== getConversationTitle(conv)) {
    parts.push(conv.channelUserId);
  }
  return parts.join(" · ");
}

function getRoleBadge(
  role?: string | null,
  agentName?: string | null,
): { label: string; cls: string; Icon: typeof UserIcon } {
  const normalized = String(role || "user").toLowerCase();
  if (normalized === "staff" || normalized === "admin" || normalized === "super_admin") {
    return {
      label: "Staff",
      cls: "bg-[#EEF0FF] text-[#2D3199] border-[#C7CCF5]",
      Icon: ShieldCheck,
    };
  }
  if (normalized === "agent") {
    return {
      label: agentName ? `Agent: ${agentName}` : "Agent",
      cls: "bg-purple-50 text-purple-700 border-purple-200",
      Icon: Briefcase,
    };
  }
  return {
    label: "Pilgrim",
    cls: "bg-slate-50 text-slate-600 border-slate-200",
    Icon: UserIcon,
  };
}

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(t);
  }, [value, delayMs]);
  return debounced;
}

/* ── API helpers ───────────────────────────────────────────────────────── */

async function fetchConversations(params: {
  filter: ConversationFilter;
  channel: string;
  q: string;
  page: number;
  signal: AbortSignal;
}): Promise<ConversationsListResponse> {
  const qs = new URLSearchParams({ filter: params.filter, limit: "50", page: String(params.page) });
  if (params.channel !== "all") qs.set("channel", params.channel);
  if (params.q.trim()) qs.set("q", params.q.trim());
  const res = await fetch(`/api/admin/ai-registrations/conversations?${qs.toString()}`, {
    credentials: "include", signal: params.signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Could not load live conversations");
  return data as ConversationsListResponse;
}

async function fetchConversationDetail(
  sessionId: string,
  markRead: boolean,
  signal?: AbortSignal,
): Promise<ConversationDetailResponse> {
  const res = await fetch(
    `/api/admin/ai-registrations/conversations/${encodeURIComponent(sessionId)}?includeHistory=true&markRead=${markRead ? "true" : "false"}`,
    { credentials: "include", signal },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Could not load conversation transcript");
  return data as ConversationDetailResponse;
}

async function sendStaffReply(
  sessionId: string,
  payload: { text: string; pauseBot: boolean },
): Promise<any> {
  const res = await fetch(
    `/api/admin/ai-registrations/conversations/${encodeURIComponent(sessionId)}/reply`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Failed to send reply");
  return data;
}

async function patchConversationAssistance(
  sessionId: string,
  payload: {
    needsAssistance?: boolean;
    humanTakeover?: boolean;
    notifyUserOnResume?: boolean;
  },
): Promise<any> {
  const res = await fetch(
    `/api/admin/ai-registrations/conversations/${encodeURIComponent(sessionId)}/assistance`,
    {
      method: "PATCH",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Could not update conversation status");
  return data;
}

/* ── Component ─────────────────────────────────────────────────────────── */

export default function ChannelConversationsInbox({
  initialSessionId = null,
  initialFilter = "all",
  onSelectSession,
  onOpenSubmission,
}: ChannelConversationsInboxProps) {
  const { toast } = useToast();
  const qc = useQueryClient();

  const [filter, setFilter] = useState<ConversationFilter>(initialFilter);
  const [channel, setChannel] = useState<string>("all");
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebouncedValue(search, 300);

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(initialSessionId);
  const [draftsBySession, setDraftsBySession] = useState<Record<string, string>>({});
  const [pauseBotOnReply, setPauseBotOnReply] = useState(true);

  const replyText = selectedSessionId ? draftsBySession[selectedSessionId] ?? "" : "";
  const setReplyText = (value: string) => {
    if (!selectedSessionId) return;
    setDraftsBySession((prev) => {
      if (value === "") {
        if (!(selectedSessionId in prev)) return prev;
        const next = { ...prev };
        delete next[selectedSessionId];
        return next;
      }
      return { ...prev, [selectedSessionId]: value };
    });
  };

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const transcriptContainerRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef<boolean>(true);
  const lastAutoScrollSessionRef = useRef<string | null>(null);
  const lastMessageIdRef = useRef<string | null>(null);
  const selectedSessionIdRef = useRef<string | null>(selectedSessionId);
  selectedSessionIdRef.current = selectedSessionId;
  const lastMarkedReadSessionRef = useRef<string | null>(null);
  const selectedUnreadCountRef = useRef<number>(0);
  const selectedFromListRef = useRef<boolean>(false);
  const detailUnreadCountRef = useRef<number>(0);
  const lastSeenInboundMsgRef = useRef<{ sessionId: string | null; messageId: string | null }>({
    sessionId: null,
    messageId: null,
  });

  // Sync external session selection (e.g. URL ?session=... notification deep link or clearing selection)
  useEffect(() => {
    const nextSessionId = initialSessionId ?? null;
    if (nextSessionId !== selectedSessionIdRef.current) {
      if (!nextSessionId) {
        lastMarkedReadSessionRef.current = null;
        selectedUnreadCountRef.current = 0;
        detailUnreadCountRef.current = 0;
      }
      setSelectedSessionId(nextSessionId);
    }
  }, [initialSessionId]);

  const selectConversation = (id: string | null) => {
    if (!id) {
      lastMarkedReadSessionRef.current = null;
      selectedUnreadCountRef.current = 0;
      detailUnreadCountRef.current = 0;
    }
    setSelectedSessionId(id);
    onSelectSession?.(id);
  };

  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [filter, channel, debouncedSearch]);
  const listQuery = useQuery({
    queryKey: ["channel-conversations", filter, channel, debouncedSearch, page],
    queryFn: ({signal}) => fetchConversations({ filter, channel, q: debouncedSearch, page, signal }),
    refetchInterval: page === 1 ? 10000 : 30000,
  });

  const health = listQuery.data?.health;
  const pages = Math.max(1, Math.ceil((listQuery.data?.total ?? 0) / 50));
  useEffect(() => {
    if (listQuery.data && page > pages) setPage(pages);
  }, [listQuery.data, page, pages]);
  const conversations = listQuery.data?.conversations ?? [];
  const counts: ConversationsCounts = listQuery.data?.counts ?? {
    all: 0,
    needsAssistance: 0,
    humanTakeover: 0,
    active: 0,
    failed: 0,
    unread: 0,
  };

  const selectedFromList = useMemo(
    () => conversations.find((c) => c.sessionId === selectedSessionId) ?? null,
    [conversations, selectedSessionId],
  );
  selectedFromListRef.current = Boolean(selectedFromList);
  selectedUnreadCountRef.current = selectedFromList?.unreadCount ?? 0;

  const detailQuery = useQuery({
    queryKey: ["channel-conversation-detail", selectedSessionId],
    queryFn: async ({ signal }) => {
      const sessionId = selectedSessionId!;
      const shouldMarkRead =
        lastMarkedReadSessionRef.current !== sessionId ||
        selectedUnreadCountRef.current > 0 ||
        (!selectedFromListRef.current && detailUnreadCountRef.current > 0);
      let result = await fetchConversationDetail(sessionId, shouldMarkRead, signal);

      const getLatestInboundId = (msgs: ConversationMessage[]) => {
        for (let i = msgs.length - 1; i >= 0; i -= 1) {
          if (msgs[i].direction === "inbound") return msgs[i].id;
        }
        return null;
      };

      const latestInboundId = getLatestInboundId(result.messages ?? []);
      const hasNewInboundWhileActive =
        Boolean(latestInboundId) &&
        lastSeenInboundMsgRef.current.sessionId === sessionId &&
        lastSeenInboundMsgRef.current.messageId !== latestInboundId;
      const hasUnreadOnDetail = (result.conversation?.unreadCount ?? 0) > 0;

      let markedReadSucceeded = shouldMarkRead;
      if (
        !shouldMarkRead &&
        !selectedFromListRef.current &&
        selectedSessionIdRef.current === sessionId &&
        (hasUnreadOnDetail || hasNewInboundWhileActive)
      ) {
        result = await fetchConversationDetail(sessionId, true, signal);
        markedReadSucceeded = true;
      }

      const finalInboundId = getLatestInboundId(result.messages ?? []) ?? latestInboundId;
      if (selectedSessionIdRef.current === sessionId) {
        lastSeenInboundMsgRef.current = { sessionId, messageId: finalInboundId };
      }

      if (markedReadSucceeded) {
        if (selectedSessionIdRef.current === sessionId) {
          lastMarkedReadSessionRef.current = sessionId;
          selectedUnreadCountRef.current = 0;
          detailUnreadCountRef.current = 0;
        }
        qc.invalidateQueries({ queryKey: ["channel-conversations"] });
      }
      return result;
    },
    enabled: Boolean(selectedSessionId),
    refetchInterval: 5000,
  });

  detailUnreadCountRef.current =
    !selectedFromList && detailQuery.data?.conversation?.sessionId === selectedSessionId
      ? detailQuery.data.conversation.unreadCount ?? 0
      : 0;

  const activeConversation = detailQuery.data?.conversation ?? selectedFromList;
  const messages = detailQuery.data?.messages ?? [];
  const failedJobs = detailQuery.data?.failedJobs ?? [];
  const linkedSubmissions = detailQuery.data?.linkedSubmissions ?? [];
  const linkedActor = detailQuery.data?.linkedActor ?? null;
  const whatsappWindowOpen =
    detailQuery.data?.whatsappWindowOpen ?? activeConversation?.whatsappWindowOpen ?? true;

  const handleTranscriptScroll = () => {
    const container = transcriptContainerRef.current;
    if (!container) return;
    isNearBottomRef.current =
      container.scrollHeight - container.scrollTop - container.clientHeight < 140;
  };

  const loadedSessionId = detailQuery.data?.conversation?.sessionId ?? null;
  const latestMessageId = messages.length > 0 ? messages[messages.length - 1]?.id ?? null : null;

  // Auto-scroll transcript to bottom when changing threads or receiving new messages while near bottom
  useEffect(() => {
    if (!selectedSessionId) {
      lastAutoScrollSessionRef.current = null;
      lastMessageIdRef.current = null;
      isNearBottomRef.current = true;
      return;
    }
    if (loadedSessionId !== selectedSessionId) {
      isNearBottomRef.current = true;
      return;
    }

    const isNewSession = lastAutoScrollSessionRef.current !== selectedSessionId;
    const hasNewMessage = Boolean(latestMessageId) && latestMessageId !== lastMessageIdRef.current;

    if (isNewSession || (hasNewMessage && isNearBottomRef.current)) {
      messagesEndRef.current?.scrollIntoView({ behavior: isNewSession ? "auto" : "smooth" });
      isNearBottomRef.current = true;
    }
    lastAutoScrollSessionRef.current = selectedSessionId;
    lastMessageIdRef.current = latestMessageId;
  }, [selectedSessionId, loadedSessionId, latestMessageId]);

  const invalidateAll = (targetSessionId?: string | null) => {
    const sessionToInvalidate = targetSessionId ?? selectedSessionIdRef.current;
    qc.invalidateQueries({ queryKey: ["channel-conversations"] });
    if (sessionToInvalidate) {
      qc.invalidateQueries({ queryKey: ["channel-conversation-detail", sessionToInvalidate] });
    }
    qc.invalidateQueries({ queryKey: ["ai-registration-stats"] });
    qc.invalidateQueries({ queryKey: ["ai-registration-failed-jobs"] });
  };

  const replyMutation = useMutation({
    mutationFn: (vars: { sessionId: string; text: string; pauseBot: boolean }) =>
      sendStaffReply(vars.sessionId, { text: vars.text, pauseBot: vars.pauseBot }),
    onSuccess: (_data, vars) => {
      setDraftsBySession((prev) => {
        if (prev[vars.sessionId]?.trim() !== vars.text.trim()) return prev;
        const next = { ...prev };
        delete next[vars.sessionId];
        return next;
      });
      invalidateAll(vars.sessionId);
      toast({
        title: "Reply sent",
        description: vars.pauseBot
          ? "Delivered to the user and automated bot is paused for human handoff."
          : "Delivered to the user.",
      });
    },
    onError: (e: any) => {
      toast({
        title: "Could not send reply",
        description: e?.message || "Channel delivery failed.",
        variant: "destructive",
      });
    },
  });

  const assistanceMutation = useMutation({
    mutationFn: (vars: {
      sessionId: string;
      payload: {
        needsAssistance?: boolean;
        humanTakeover?: boolean;
        notifyUserOnResume?: boolean;
      };
      successMessage: string;
    }) => patchConversationAssistance(vars.sessionId, vars.payload),
    onSuccess: (_data, vars) => {
      invalidateAll(vars.sessionId);
      toast({ title: vars.successMessage });
    },
    onError: (e: any) => {
      toast({
        title: "Action failed",
        description: e?.message || "Could not update assistance status.",
        variant: "destructive",
      });
    },
  });

  const retryJobMutation = useMutation({
    mutationFn: (vars: { jobId: string; sessionId: string }) => retryAiRegistrationJob(vars.jobId),
    onSuccess: (_data, vars) => {
      invalidateAll(vars.sessionId);
      toast({ title: "Delivery queued for retry" });
    },
    onError: () => {
      toast({ title: "Job cannot be retried", variant: "destructive" });
    },
  });

  const skipJobMutation = useMutation({
    mutationFn: (vars: { jobId: string; sessionId: string }) =>
      skipAiRegistrationJob(vars.jobId, {
        reason: "Staff skipped failed message from Live Conversations Inbox",
      }),
    onSuccess: (_data, vars) => {
      invalidateAll(vars.sessionId);
      toast({ title: "Failed message skipped" });
    },
    onError: () => {
      toast({ title: "Message could not be skipped", variant: "destructive" });
    },
  });

  const handleSendReply = () => {
    const trimmed = replyText.trim();
    if (!selectedSessionId || !trimmed || replyMutation.isPending) return;
    replyMutation.mutate({
      sessionId: selectedSessionId,
      text: trimmed,
      pauseBot: pauseBotOnReply,
    });
  };

  const filterChips: Array<{
    key: ConversationFilter;
    label: string;
    count: number;
    accent?: "amber" | "indigo" | "red";
  }> = [
    { key: "needs_assistance", label: "Needs Assistance", count: counts.needsAssistance, accent: "amber" },
    { key: "human_takeover", label: "Bot Paused", count: counts.humanTakeover, accent: "indigo" },
    { key: "active", label: "Active", count: counts.active },
    { key: "failed", label: "Errors", count: counts.failed, accent: "red" },
    { key: "all", label: "All", count: counts.all },
  ];

  const linkedSubmissionId =
    activeConversation?.latestSubmissionId || linkedSubmissions[0]?.id || null;
  const linkedBookingRef =
    activeConversation?.latestBookingRef ||
    linkedSubmissions[0]?.bookingRef ||
    linkedSubmissions[0]?.reference ||
    null;

  const chatViewport = useChatViewport();
  return (
    <div
      className="bg-white rounded-2xl border border-[#DCE3F0] shadow-[0_2px_16px_rgba(45,49,153,0.05)] chat-pane overflow-hidden flex flex-col lg:flex-row"
      ref={chatViewport}
      data-testid="channel-conversations-inbox"
    >
      {/* ── Left Pane: Filter + Conversation List ── */}
      <aside
        className={`min-h-0 w-full lg:w-[320px] xl:w-[360px] lg:shrink-0 border-b lg:border-b-0 lg:border-r border-[#E2E8F0] flex flex-col bg-[#FAFBFF] ${
          selectedSessionId ? "hidden lg:flex" : "flex"
        }`}
      >
        {/* Top filter & search controls */}
        <div className="max-h-[55%] overflow-y-auto p-3 border-b border-[#E2E8F0] bg-white space-y-2.5 shrink-0">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-[#52627A] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search name, phone, message…"
                aria-label="Search live conversations"
                className="pl-8 pr-7 h-9 text-xs rounded-xl border-[#DCE3F0]"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  aria-label="Clear search"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#52627A] hover:text-[#334155]"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <Select value={channel} onValueChange={setChannel}>
              <SelectTrigger className="w-[116px] h-9 text-xs rounded-xl border-[#DCE3F0]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Channels</SelectItem>
                <SelectItem value="whatsapp">WhatsApp</SelectItem>
                <SelectItem value="telegram">Telegram</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {/* Filter chips */}
          <div className="flex flex-wrap gap-1.5">
            {filterChips.map((chip) => {
              const active = filter === chip.key;
              const activeCls =
                chip.accent === "amber"
                  ? "bg-amber-600 text-white border-amber-600"
                  : chip.accent === "red"
                    ? "bg-red-600 text-white border-red-600"
                    : "bg-[#2D3199] text-white border-[#2D3199]";
              const inactiveCls =
                chip.accent === "amber" && chip.count > 0
                  ? "bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100"
                  : chip.accent === "red" && chip.count > 0
                    ? "bg-red-50 text-red-700 border-red-200 hover:bg-red-100"
                    : "bg-white text-[#475569] border-[#DCE3F0] hover:bg-[#F8FAFF]";
              return (
                <button
                  key={chip.key}
                  type="button"
                  onClick={() => setFilter(chip.key)}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-bold border transition-colors ${
                    active ? activeCls : inactiveCls
                  }`}
                >
                  <span>{chip.label}</span>
                  <span
                    className={`rounded-full px-1.5 py-0.2 text-[10px] ${
                      active ? "bg-white/20 text-white" : "bg-black/5 text-current"
                    }`}
                  >
                    {chip.count}
                  </span>
                </button>
              );
            })}
          </div>
          <select aria-label="Review queue" className="w-full rounded-xl border border-indigo-100 bg-white p-2 text-xs font-semibold text-[#1C1F66]"
            value={Object.hasOwn(reviewQueues, filter) ? filter : ""}
            onChange={e => setFilter((e.target.value || "all") as ConversationFilter)}>
            <option value="">Filter by review queue</option>
            {Object.entries(reviewQueues).map(([key,label]) => <option key={key} value={key}>{label}</option>)}
          </select>
          {health && (health.pending > 0 || health.failed > 0 || health.reviewSeconds > 0) && (
            <div role="status" className={`rounded-xl p-2 text-xs ${health.oldestSeconds >= 120 || health.failed || health.reviewSeconds >= 1800 ? "bg-amber-50 text-amber-900" : "bg-indigo-50 text-[#1C1F66]"}`}>
              {health.oldestSeconds >= 120 && <strong>Delivery backlog · </strong>}
              {health.pending} queued · {health.failed} failed sends
              {health.pending > 0 && <div>Oldest job · {Math.floor(health.oldestSeconds/60)} min</div>}
              {health.reviewSeconds > 0 && <div>Longest wait for help · {Math.floor(health.reviewSeconds/60)} min</div>}
            </div>
          )}
        </div>
        {(pages > 1 || page > 1) && <nav aria-label="Conversation pages" className="flex shrink-0 items-center justify-between px-3 py-1 text-xs text-[#1C1F66]">
          <button type="button" className="min-h-9 font-bold disabled:opacity-40" disabled={page === 1 || !listQuery.data} onClick={() => setPage(page-1)}>Previous</button>
          <span>{listQuery.data ? page + " / " + pages : "Loading…"}</span>
          <button type="button" className="min-h-9 font-bold disabled:opacity-40" disabled={page >= pages || !listQuery.data} onClick={() => setPage(page+1)}>Next</button>
        </nav>}

        {/* Conversation List */}
        <div className="flex-1 overflow-y-auto divide-y divide-[#EEF2F7]">
          {listQuery.isLoading ? (
            <div className="p-4 space-y-3">
              {[...Array(5)].map((_, i) => (
                <div key={i} className="h-20 rounded-xl bg-white border border-[#E2E8F0] animate-pulse" />
              ))}
            </div>
          ) : listQuery.isError ? (
            <div className="p-6 text-center space-y-2">
              <AlertTriangle className="w-8 h-8 text-red-400 mx-auto" />
              <p className="text-xs font-bold text-red-700">Failed to load conversations</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => listQuery.refetch()}
                className="rounded-xl text-xs"
              >
                <RefreshCw className="w-3.5 h-3.5 mr-1.5" /> Retry
              </Button>
            </div>
          ) : conversations.length === 0 ? (
            <div className="p-10 text-center space-y-2">
              <div className="w-11 h-11 rounded-2xl bg-[#EEF0FF] flex items-center justify-center mx-auto">
                <Inbox className="w-5 h-5 text-[#2D3199]/50" />
              </div>
              <p className="text-sm font-bold text-[#334155]">No conversations found</p>
              <p className="text-xs text-[#52627A]">
                {filter !== "all" || channel !== "all" || search
                  ? "Try clearing your filters or search query."
                  : "Live WhatsApp and Telegram chats will appear here automatically."}
              </p>
            </div>
          ) : (
            conversations.map((conv) => {
              const isSelected = conv.sessionId === selectedSessionId;
              const isWa = conv.channel === "whatsapp";
              const title = getConversationTitle(conv);
              const roleBadge = getRoleBadge(conv.linkedRole, conv.linkedAgentName);
              const RoleIcon = roleBadge.Icon;
              const hasUnread = conv.unreadCount > 0;

              return (
                <button
                  key={conv.sessionId}
                  type="button"
                  onClick={() => selectConversation(conv.sessionId)}
                  className={`w-full text-left px-3.5 py-3 transition-colors flex items-start gap-3 ${
                    isSelected
                      ? "bg-[#EEF0FF]/90 border-l-[3px] border-l-[#2D3199]"
                      : "bg-white hover:bg-[#F8FAFF] border-l-[3px] border-l-transparent"
                  }`}
                >
                  {/* Channel avatar icon */}
                  <div className="relative shrink-0 mt-0.5">
                    <div
                      className={`w-9 h-9 rounded-xl flex items-center justify-center text-white shadow-sm ${
                        isWa ? "bg-[#25D366]" : "bg-[#229ED9]"
                      }`}
                    >
                      {isWa ? (
                        <MessageCircle className="w-4 h-4" />
                      ) : (
                        <Send className="w-4 h-4" />
                      )}
                    </div>
                    {hasUnread && (
                      <span
                        title={`${conv.unreadCount} unread`}
                        className="absolute -top-1 -right-1 w-3 h-3 rounded-full bg-[#FF3B00] ring-2 ring-white"
                      />
                    )}
                  </div>

                  <div className="flex-1 min-w-0 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <p className={`text-xs truncate ${hasUnread ? "font-black text-[#0F172A]" : "font-bold text-[#0F172A]"}`}>
                        {title}
                      </p>
                      <span className="text-[10px] text-[#52627A] shrink-0">
                        {safeRelativeTime(conv.lastMessageAt)}
                      </span>
                    </div>

                    {/* Role + Step row */}
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span
                        className={`inline-flex items-center gap-0.5 text-[10px] border px-1.5 py-0 rounded-full font-bold ${roleBadge.cls}`}
                      >
                        <RoleIcon className="w-2.5 h-2.5" />
                        <span className="truncate max-w-[130px]">{roleBadge.label}</span>
                      </span>
                      <span className="text-[10px] text-[#64748B] font-medium truncate">
                        · {formatStepLabel(conv.currentStep)}
                      </span>
                    </div>

                    {/* Snippet */}
                    <p className={`text-[11px] truncate ${hasUnread ? "text-[#1E293B] font-semibold" : "text-[#64748B]"}`}>
                      {conv.lastMessageDirection === "outbound" && (
                        <span className="text-[#52627A] font-semibold mr-1">
                          {conv.lastMessageSender === "staff" ? "Staff:" : "Bot:"}
                        </span>
                      )}
                      {conv.lastMessageBody || "No messages yet"}
                    </p>

                    {/* Status pills */}
                    {(conv.needsAssistance || conv.humanTakeover || conv.failedJobsCount > 0 || conv.latestBookingRef) && (
                      <div className="flex items-center gap-1 flex-wrap pt-0.5">
                        {conv.needsAssistance && (
                          <span className="inline-flex items-center gap-1 text-[9.5px] font-bold px-1.5 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200">
                            <AlertTriangle className="w-2.5 h-2.5" />
                            {reviewQueues[conv.assistanceReason as keyof typeof reviewQueues] || "Needs Assistance"}
                          </span>
                        )}
                        {conv.humanTakeover && (
                          <span className="inline-flex items-center gap-1 text-[9.5px] font-bold px-1.5 py-0.5 rounded-full bg-[#EEF0FF] text-[#2D3199] border border-[#C7CCF5]">
                            <PauseCircle className="w-2.5 h-2.5" />
                            Bot Paused
                          </span>
                        )}
                        {conv.failedJobsCount > 0 && (
                          <span className="inline-flex items-center gap-1 text-[9.5px] font-bold px-1.5 py-0.5 rounded-full bg-red-50 text-red-700 border border-red-200">
                            <ShieldAlert className="w-2.5 h-2.5" />
                            Error ({conv.failedJobsCount})
                          </span>
                        )}
                        {conv.latestBookingRef && (
                          <span className="text-[9.5px] font-bold px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-700 border border-slate-200">
                            {conv.latestBookingRef}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* ── Right Pane: Active Conversation Detail & Composer ── */}
      <section
        className={`flex-1 min-w-0 min-h-0 flex-col bg-[#F6F8FE] ${
          selectedSessionId ? "flex" : "hidden lg:flex"
        }`}
      >
        {!selectedSessionId ? (
          <div className="flex-1 flex flex-col items-center justify-center p-10 text-center">
            <div className="w-14 h-14 rounded-2xl bg-[#EEF0FF] flex items-center justify-center mb-4">
              <MessageCircle className="w-7 h-7 text-[#2D3199]/60" />
            </div>
            <h3 className="text-base font-black text-[#0F172A]">Select a Live Conversation</h3>
            <p className="text-xs text-[#64748B] max-w-sm mt-1 leading-relaxed">
              Monitor live WhatsApp and Telegram registrations, pause the automated assistant to reply directly, and resolve failed deliveries.
            </p>
          </div>
        ) : detailQuery.isLoading && !activeConversation ? (
          <div className="flex-1 flex flex-col">
            <div className="lg:hidden px-4 py-3 bg-white border-b border-[#E2E8F0] flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={() => selectConversation(null)}
                aria-label="Back to conversations"
                className="w-8 h-8 rounded-xl border border-[#DCE3F0] flex items-center justify-center text-[#475569] hover:bg-[#F8FAFF] shrink-0"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
              <span className="text-xs font-bold text-[#475569]">Back to conversations</span>
            </div>
            <div className="flex-1 flex items-center justify-center p-10 text-sm text-[#64748B] gap-2">
              <Loader2 className="w-4 h-4 animate-spin text-[#2D3199]" />
              Loading conversation…
            </div>
          </div>
        ) : detailQuery.isError && !activeConversation ? (
          <div className="flex-1 flex flex-col items-center justify-center p-10 text-center space-y-3">
            <AlertTriangle className="w-8 h-8 text-red-400" />
            <p className="text-sm font-bold text-red-700">Could not load this conversation</p>
            <div className="flex gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => selectConversation(null)} className="rounded-xl text-xs">
                Back to List
              </Button>
              <Button type="button" size="sm" onClick={() => detailQuery.refetch()} className="rounded-xl text-xs bg-[#2D3199] text-white">
                Retry
              </Button>
            </div>
          </div>
        ) : activeConversation ? (
          <>
            <div className="chat-context">
            {/* Thread Header */}
            <div className="px-3 py-2 bg-white border-b border-[#E2E8F0] flex flex-wrap items-center justify-between gap-2 shrink-0">
              <div className="flex items-start gap-2 min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => selectConversation(null)}
                  aria-label="Back to conversations"
                  className="lg:hidden min-w-11 min-h-11 rounded-xl border border-[#DCE3F0] flex items-center justify-center text-[#475569] hover:bg-[#F8FAFF] shrink-0"
                >
                  <ArrowLeft className="w-4 h-4" />
                </button>
                <div className="min-w-0">
                  <div className="flex items-center gap-1 flex-wrap">
                    <h3 className="font-black text-sm text-[#0F172A] truncate">
                      {getConversationTitle(activeConversation)}
                    </h3>
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold border ${
                        activeConversation.channel === "whatsapp"
                          ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                          : "bg-sky-50 text-sky-700 border-sky-200"
                      }`}
                    >
                      {activeConversation.channel === "whatsapp" ? (
                        <MessageCircle className="w-2.5 h-2.5" />
                      ) : (
                        <Send className="w-2.5 h-2.5" />
                      )}
                      {activeConversation.channel === "whatsapp" ? "WhatsApp" : "Telegram"}
                    </span>
                    {(() => {
                      const rb = getRoleBadge(
                        linkedActor?.role ?? activeConversation.linkedRole,
                        linkedActor?.agentName ?? activeConversation.linkedAgentName,
                      );
                      const RbIcon = rb.Icon;
                      return (
                        <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold border ${rb.cls}`}>
                          <RbIcon className="w-2.5 h-2.5" />
                          {rb.label}
                        </span>
                      );
                    })()}
                    <span className="rounded-full bg-[#F1F5F9] border border-[#E2E8F0] px-2 py-0.5 text-[10px] font-semibold text-[#475569]">
                      {formatStepLabel(activeConversation.currentStep)}
                    </span>
                  </div>
                  {(() => {
                    const headerMeta = [
                      getConversationSubtitle(activeConversation),
                      activeConversation.assignedStaffName
                        ? `Assigned to ${activeConversation.assignedStaffName}`
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return headerMeta ? (
                      <p className="text-[11px] text-[#64748B] mt-0.5 truncate">{headerMeta}</p>
                    ) : null;
                  })()}
                </div>
              </div>

              {/* Action Buttons */}
              <div className="flex max-w-[43%] flex-col items-end gap-1 xl:flex-row xl:flex-wrap [&>button]:max-w-full [&>button]:whitespace-normal">
                {linkedSubmissionId && onOpenSubmission && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onOpenSubmission(linkedSubmissionId)}
                    className="h-8 rounded-xl text-xs font-bold border-[#C7CCF5] text-[#2D3199] hover:bg-[#EEF0FF] gap-1.5"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    {linkedBookingRef ? `Open ${linkedBookingRef}` : "Open Submission"}
                  </Button>
                )}

                {activeConversation.humanTakeover ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={assistanceMutation.isPending}
                    onClick={() => {
                      const canNotify =
                        activeConversation.channel === "telegram" || whatsappWindowOpen;
                      assistanceMutation.mutate({
                        sessionId: activeConversation.sessionId,
                        payload: {
                          humanTakeover: false,
                          ...(activeConversation.assistanceReason === "payment_review" ? {} : { needsAssistance: false }),
                          notifyUserOnResume: canNotify,
                        },
                        successMessage: canNotify
                          ? "Automated assistant resumed"
                          : "Automated assistant resumed (WhatsApp 24h window closed — skipped notification)",
                      });
                    }}
                    className="h-8 rounded-xl text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white gap-1.5"
                  >
                    <PlayCircle className="w-3.5 h-3.5" />
                    Resume Bot
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={assistanceMutation.isPending}
                    onClick={() =>
                      assistanceMutation.mutate({
                        sessionId: activeConversation.sessionId,
                        payload: { humanTakeover: true },
                        successMessage: "Bot paused — human takeover active",
                      })
                    }
                    className="h-8 rounded-xl text-xs font-bold border-[#DCE3F0] text-[#334155] hover:bg-[#F8FAFF] gap-1.5"
                  >
                    <PauseCircle className="w-3.5 h-3.5 text-[#2D3199]" />
                    Pause Bot
                  </Button>
                )}

                {activeConversation.needsAssistance && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={assistanceMutation.isPending}
                    onClick={() =>
                      assistanceMutation.mutate({
                        sessionId: activeConversation.sessionId,
                        payload: { needsAssistance: false },
                        successMessage: "Marked as resolved",
                      })
                    }
                    className="h-8 rounded-xl text-xs font-bold border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 gap-1.5"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Mark Resolved
                  </Button>
                )}
              </div>
            </div>

            {/* Context Banners */}
            <div className="px-3 pt-2 space-y-2 shrink-0 empty:hidden">
              {activeConversation.needsAssistance && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-amber-900">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <div className="min-w-0 flex-1">
                    <span className="font-bold">Needs Staff Assistance: </span>
                    <span>{formatAssistanceReason(activeConversation.assistanceReason)}</span>
                    {activeConversation.assistanceRequestedAt && (
                      <span className="text-amber-700/80 ml-1.5">
                        ({safeRelativeTime(activeConversation.assistanceRequestedAt)})
                      </span>
                    )}
                  </div>
                </div>
              )}

              {activeConversation.channel === "whatsapp" && !whatsappWindowOpen && (
                <div className="rounded-xl border border-orange-200 bg-orange-50 px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-orange-900">
                  <Clock className="w-4 h-4 text-orange-600 shrink-0 mt-0.5" />
                  <div>
                    <span className="font-bold">WhatsApp 24-Hour Window Closed: </span>
                    <span>
                      The user&apos;s last inbound message was over 24 hours ago. Free-form WhatsApp replies may be rejected by Meta/Twilio until the user messages again.
                    </span>
                  </div>
                </div>
              )}

              {failedJobs.length > 0 && (
                <div className="rounded-xl border border-red-200 bg-red-50/70 px-3.5 py-2.5 space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-red-900">
                    <ShieldAlert className="w-4 h-4 text-red-600 shrink-0" />
                    <span>{failedJobs.length} Failed Channel Job{failedJobs.length > 1 ? "s" : ""}</span>
                  </div>
                  <div className="space-y-1.5">
                    {failedJobs.map((job) => {
                      const errText = job.lastError || job.last_error || "Delivery failed";
                      return (
                        <div
                          key={job.id}
                          className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-lg bg-white border border-red-100 px-3 py-2 text-xs"
                        >
                          <div className="min-w-0">
                            <p className="font-semibold text-[#0F172A] capitalize">
                              {job.channel} · {job.direction}
                              {typeof job.attempts === "number" ? ` (Attempts: ${job.attempts})` : ""}
                            </p>
                            <p className="text-[11px] text-red-700 break-words">{errText}</p>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {job.retryable !== false && <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={retryJobMutation.isPending}
                              onClick={() =>
                                retryJobMutation.mutate({
                                  jobId: job.id,
                                  sessionId: activeConversation.sessionId,
                                })
                              }
                              className="h-7 rounded-lg text-[11px] px-2.5"
                            >
                              Retry
                            </Button>}
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={skipJobMutation.isPending}
                              onClick={() =>
                                skipJobMutation.mutate({
                                  jobId: job.id,
                                  sessionId: activeConversation.sessionId,
                                })
                              }
                              className="h-7 rounded-lg text-[11px] px-2.5"
                            >
                              {job.retryable === false ? "Dismiss" : "Skip"}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            </div>
            {/* Scrollable Chat Transcript */}
            <div
              ref={transcriptContainerRef}
              onScroll={handleTranscriptScroll}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3 space-y-3 [overflow-wrap:anywhere]"
            >
              {detailQuery.isLoading && messages.length === 0 ? (
                <div className="h-full flex items-center justify-center gap-2 py-12 text-xs font-medium text-[#64748B]">
                  <Loader2 className="w-4 h-4 animate-spin text-[#2D3199]" />
                  <span>Loading messages…</span>
                </div>
              ) : messages.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-center py-12">
                  <MessageCircle className="w-8 h-8 text-[#CBD5E1] mb-2" />
                  <p className="text-xs font-bold text-[#64748B]">No messages in this conversation yet</p>
                </div>
              ) : (
                messages.map((msg) => {
                  const isInbound = msg.direction === "inbound";
                  const isStaff =
                    !isInbound &&
                    (msg.metadata?.sender === "staff" ||
                      Boolean(msg.metadata?.staffName) ||
                      Boolean(msg.metadata?.staffId));
                  const hasMedia =
                    Boolean(msg.mediaR2Key) ||
                    msg.type === "image" ||
                    msg.type === "document" ||
                    Boolean(msg.body?.includes("[Passport photo uploaded]"));
                  const canOpenMedia = Boolean(msg.mediaR2Key && msg.sessionId);
                  const mediaUrl = canOpenMedia
                    ? `/api/admin/ai-registrations/conversations/${encodeURIComponent(msg.sessionId)}/messages/${encodeURIComponent(msg.id)}/media`
                    : null;
                  const staffName =
                    typeof msg.metadata?.staffName === "string" && msg.metadata.staffName.trim()
                      ? msg.metadata.staffName.trim()
                      : "FlyRaudah Staff";

                  if (isInbound) {
                    return (
                      <div key={msg.id} className="flex justify-start">
                        <div className="max-w-[82%] sm:max-w-[75%] rounded-2xl rounded-tl-sm bg-white border border-[#DCE3F0] px-3.5 py-2.5 shadow-sm space-y-1.5">
                          <div className="flex items-center gap-1.5 text-[10px] font-bold text-[#64748B]">
                            <UserIcon className="w-3 h-3 text-[#2D3199]" />
                            <span>{getConversationTitle(activeConversation)}</span>
                          </div>
                          {hasMedia && (
                            mediaUrl ? (
                              <a
                                href={mediaUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="group block space-y-1.5"
                              >
                                <div className="inline-flex items-center gap-1.5 rounded-lg bg-[#EEF0FF] border border-[#C7CCF5] px-2.5 py-1 text-[11px] font-semibold text-[#2D3199] group-hover:bg-[#E0E4FF] transition-colors">
                                  <FileImage className="w-3.5 h-3.5 shrink-0" />
                                  <span>
                                    {msg.type === "document"
                                      ? "View uploaded document"
                                      : "View passport photo"}
                                  </span>
                                  <ExternalLink className="w-3 h-3 shrink-0 opacity-70" />
                                </div>
                                {(msg.type === "image" || msg.mediaMimeType?.startsWith("image/")) && (
                                  <img
                                    src={mediaUrl}
                                    alt={msg.type === "document" ? "Uploaded document" : "Uploaded passport photo"}
                                    loading="lazy"
                                    onError={(e) => {
                                      (e.currentTarget as HTMLImageElement).style.display = "none";
                                    }}
                                    className="block max-h-48 max-w-full rounded-lg border border-[#DCE3F0] object-contain bg-[#F8FAFF]"
                                  />
                                )}
                              </a>
                            ) : (
                              <div className="inline-flex items-center gap-1.5 rounded-lg bg-[#EEF0FF] border border-[#C7CCF5] px-2.5 py-1 text-[11px] font-semibold text-[#2D3199]">
                                <FileImage className="w-3.5 h-3.5 shrink-0" />
                                <span>
                                  {msg.type === "document"
                                    ? "Document uploaded"
                                    : "Passport photo uploaded"}
                                </span>
                              </div>
                            )
                          )}
                          {msg.body && msg.body !== "[Passport photo uploaded]" && (
                            <p className="text-xs text-[#0F172A] whitespace-pre-wrap break-words leading-relaxed">
                              {msg.body}
                            </p>
                          )}
                          <p className="text-[10px] text-[#52627A] text-right">
                            {safeMessageTime(msg.createdAt)}
                          </p>
                        </div>
                      </div>
                    );
                  }

                  if (isStaff) {
                    return (
                      <div key={msg.id} className="flex justify-end">
                        <div className="max-w-[82%] sm:max-w-[75%] rounded-2xl rounded-tr-sm bg-[#2D3199] text-white px-3.5 py-2.5 shadow-sm space-y-1.5">
                          <div className="flex items-center justify-end gap-1.5">
                            <span className="inline-flex items-center gap-1 rounded-full bg-white/15 px-2 py-0.5 text-[10px] font-bold text-white">
                              <ShieldCheck className="w-2.5 h-2.5" />
                              {staffName}
                            </span>
                          </div>
                          {msg.body && (
                            <p className="text-xs text-white whitespace-pre-wrap break-words leading-relaxed">
                              {msg.body}
                            </p>
                          )}
                          <p className="text-[10px] text-white text-right">
                            <DeliveryLabel status={msg.metadata?.deliveryStatus} />{safeMessageTime(msg.createdAt)}
                          </p>
                        </div>
                      </div>
                    );
                  }

                  // Automated Bot outbound message
                  return (
                    <div key={msg.id} className="flex justify-end">
                      <div className="max-w-[82%] sm:max-w-[75%] rounded-2xl rounded-tr-sm bg-[#EEF2F7] border border-[#DCE3F0] px-3.5 py-2.5 space-y-1.5">
                        <div className="flex items-center justify-end gap-1 text-[10px] font-bold text-[#64748B]">
                          <Bot className="w-3 h-3 text-[#2D3199]" />
                          <span>Automated Assistant</span>
                        </div>
                        {msg.body && (
                          <p className="text-xs text-[#1E293B] whitespace-pre-wrap break-words leading-relaxed">
                            {msg.body}
                          </p>
                        )}
                        <p className="text-[10px] text-[#52627A] text-right">
                          <DeliveryLabel status={msg.metadata?.deliveryStatus} />{safeMessageTime(msg.createdAt)}
                        </p>
                      </div>
                    </div>
                  );
                })
              )}
              <div ref={messagesEndRef} />
            </div>

            {/* Reply Composer */}
            <div className="chat-composer p-2.5 bg-white border-t border-[#E2E8F0] space-y-1.5 shrink-0">
              {/* Quick-reply chips */}
              <div className="chat-suggestions flex items-center gap-1.5 overflow-x-auto whitespace-nowrap [&>*]:shrink-0 [&>button]:min-h-10">
                <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-[#52627A] mr-0.5">
                  <Sparkles className="w-3 h-3 text-[#2D3199]" /> Quick Reply:
                </span>
                {QUICK_REPLIES.map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    onClick={() => setReplyText(chip.text)}
                    className="text-[11px] font-semibold px-2.5 py-1 rounded-full border border-[#DCE3F0] bg-[#F8FAFF] text-[#2D3199] hover:bg-[#EEF0FF] transition-colors"
                  >
                    {chip.label}
                  </button>
                ))}
              </div>

              <div className="flex items-end gap-2">
                <Textarea
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  onKeyDown={(e) => {
                    if (
                      e.key === "Enter" &&
                      !e.shiftKey &&
                      !e.nativeEvent.isComposing &&
                      e.keyCode !== 229
                    ) {
                      e.preventDefault();
                      handleSendReply();
                    }
                  }}
                  aria-label="Reply to conversation"
                  title="Enter to send, Shift+Enter for a new line"
                  placeholder={`Reply via ${activeConversation.channel === "whatsapp" ? "WhatsApp" : "Telegram"}…`}
                  rows={2}
                  maxLength={1500}
                  className="min-w-0 flex-1 resize-none rounded-xl border-[#DCE3F0] text-sm focus-visible:ring-[#2D3199]/20"
                />
                <Button
                  type="button"
                  disabled={!replyText.trim() || replyMutation.isPending}
                  onClick={handleSendReply}
                  className="min-h-11 px-4 rounded-xl bg-[#2D3199] hover:bg-[#1C1F66] text-white font-bold text-xs gap-1.5 shrink-0"
                >
                  {replyMutation.isPending ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Send className="w-3.5 h-3.5" />
                  )}
                  Send
                </Button>
              </div>

              <div className="flex items-center justify-between gap-2 flex-wrap">
                <label className="inline-flex min-h-10 items-center gap-2 cursor-pointer select-none">
                  <Switch
                    checked={pauseBotOnReply}
                    onCheckedChange={setPauseBotOnReply}
                    id="pause-bot-on-reply"
                  />
                  <span className="text-[11px] font-semibold text-[#475569]">
                    Pause bot on reply
                  </span>
                </label>
                <span className="text-[10px] text-[#52627A]">
                  {replyText.length}/1500
                </span>
              </div>
            </div>
          </>
        ) : null}
      </section>
    </div>
  );
}
