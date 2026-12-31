import { packageFlightScope } from "./departure";
import { isPublishedPackage, isRegistrationClosed } from "../../lib/packagePublication";
import { addMonthsIso, passportValidity } from "./passportValidity";
import { interpretCommand } from "./chatCommands";
import { aircraft } from "../../lib/aircraft";
import { scheduleAvailability } from "./scheduleAvailability";
import { holdNotice } from "../payments/holdTiming";
import { maskedPassport, normalizePassport } from "./normalizers";
import { botText } from "../channels/messageStyle";
import { textCheck, inspectMedia } from "../payments/slipReader";
import { checkPayment } from "../payments/channelChecks";
import { registrationDb as db, registrationTransaction, runOutsideTransaction, afterRegistrationCommit } from "./database";
import { requestedPlaces, typedDeparture, umrahPartySize, umrahTier } from "./umrahIntent";
import { getRegistrationConfig, getPublicTelegramUsername } from "./config";
import { availablePackages } from "./packages";
import { extractionFields, reviewFieldsSchema } from "./validation";
import { imageMime } from "../channels/media";
import {
  db as rootDb,
  aiRegistrationSessionsTable,
  aiRegistrationMessagesTable,
  aiRegistrationSubmissionsTable,
  aiRegistrationAuditTable,
  agentsTable,
  agentWalletsTable,
  bookingsTable,
  packagesTable,
  packageDatesTable,
  profilesTable,
  staffPermissionsTable,
  notificationsTable,
  userActivityTable,
  walletApprovalsTable,
  type AiRegistrationSession,
} from "@workspace/db";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { createHash, randomUUID } from "crypto";
import { isR2Configured, uploadToR2 } from "../../lib/r2";
import { extractPassport } from "../passport/PassportExtractionService";
import { detectDuplicate } from "./DuplicateDetectionService";
import { answerCompanyQuestion, isCompanyQuestion } from "./CompanyAssistantService";
import { channelQuote, createBooking, RegistrationError } from "./RegistrationService";
import { assistedPrice, detectPilgrimTypeFromDob } from "./pricing";
import {
  getSpecialRequestAddons,
  parseBookingSpecialRequestSnapshots,
  resolveSelectedSpecialRequests,
  type SpecialRequestAddonConfig,
} from "../specialRequests";
import {
  packageAddons,
  packageIncludesRoom,
  roomUpgrade,
} from "../roomUpgradePricing";
import {
  resolveChannelActor,
  redeemLinkCode,
  linkByAgentCode,
  unlinkChannel,
  getRecentActorSubmissions,
  findActiveAgents,
  findActiveAgentByQuery,
  type ActiveAgentSummary,
  type ResolvedChannelActor,
} from "./ChannelIdentityService";
import {
  ChannelPaystackError,
  createChannelPaystackCheckout,
  createChannelPaystackPaymentLink,
} from "../payments/channelPaystack";
import {
  enqueueChannelPaymentLink,
  quoteAgentPackagePrice,
} from "../payments/channelNotifications";
import {
  buildChatPackageInfoLines,
  formatShortTravelDate,
  formatTravelWindow,
  resolveBookingPackageSummary,
} from "../payments/packageSummary";
import {
  WalletApprovalError,
  approvalSnapshot,
  requestedWallet,
  requestBookingWalletApproval,
  listWalletApprovalsForActor,
  approveWalletBooking,
  revokeWalletBooking,
  declineWalletBooking,
  chargeApprovedWalletBooking,
  getAgentWalletBalance,
  payBookingFromOwnAgentWallet,
} from "../payments/walletApprovals";
import { logger } from "../../lib/logger";
import type { NormalizedInboundMessage, OutboundReply } from "../channels/ChannelAdapter";
import {
  TRANSIENT_UI_KEYS,
  getOrCreateSession,
  beginInboundTurn,
  recordMessage,
  mergeCollectedData,
  attachPassportImage,
  recordExtractionResult,
  transitionStatus,
  recordAudit,
  flagSessionAssistance,
  clearSessionAssistance,
  type AiChannel,
} from "./ConversationService";
import {
  DepartmentActionError,
  lookupBookingForStaff,
  searchBookingsForStaff,
  updateVisaFromChannel,
  updatePassportFromChannel,
  handoffBookingToDepartment,
  addDepartmentNoteFromChannel,
  type StaffDepartment,
  type PassportWorkflowStatus,
  type VisaWorkflowStatus,
  type StaffBookingHubCard,
} from "./DepartmentCollaborationService";

/** Re-exported so adapters/routes importing from here keep one source of truth. */
export type InboundMessage = NormalizedInboundMessage;

export interface QuickChoice {
  key: string;
  action: string;
}

export interface AgentTurnResult {
  session: AiRegistrationSession;
  /** True when this inbound message was a duplicate delivery and was skipped */
  deduped: boolean;
  /** Set when the agent has something to say back to the user on this turn */
  reply?: OutboundReply;
}

const PACKAGE_PAGE_SIZE = 5;
const FLIGHT_DATE_PAGE_SIZE = 5;
const AGENT_PAGE_SIZE = 5;

const LINK_CODE_RE = /^(?:\/start\s+|\/link\s+)?(LINK-[A-Z0-9]{4,12})$/i;
const WELCOME_GREETING_RE =
  /^(?:hi|hello|hey|salam|salaam|(?:as-?)?salam(?:u)?\s*al(?:ai|ay)kum|assalam(?:u)?al(?:ai|ay)kum|good\s*(?:morning|afternoon|evening)|\/?start|register|join\s+[a-z0-9-]+)[!.?,\s]*$/i;
const SPECIAL_REQ_OPEN_RE =
  /^(?:\/?special(?:_req|\s+requests?)?|(?:add|edit|change)\s+(?:special(?:\s+requests?)?|requests?))$/i;
const FLIGHT_DATE_OPEN_RE =
  /^(?:\/?(?:edit|change)\s+(?:flight(?:\s+(?:date|schedule))?|date|schedule|departure)|\/(?:flight|date|schedule))$/i;
const FD_PICK_CB_RE = /^(?:fd_pick:[A-Za-z0-9_-]{1,56}|fd_long:[a-f0-9]{32})$/i;
const FD_NEXT_RE = /^\/?(?:fd_next|n|next)[.)!\s]*$/i;
const FD_PREV_RE = /^\/?(?:fd_prev|p|prev|previous)[.)!\s]*$/i;
const FD_STAFF_RE = /^(?:\/?(?:fd_staff|staff|skip)|0)[.)!\s]*$/i;
const SR_TOGGLE_CB_RE = /^(?:sr_toggle:[a-zA-Z0-9_-]{1,64}|sr_long:[a-f0-9]{32})$/i;
const SR_DONE_RE = /^(?:\/?(?:sr_done|done|finish|finished|skip|none|ok|okay|confirm|yes|y|no|continue|next|back)|0)[.)!\s]*$/i;
const SR_CLEAR_RE = /^(?:\/?(?:sr_clear|clear|reset)|remove\s+all)[.!\s]*$/i;
const INLINE_SPECIAL_NOTE_RE =
  /^(?:actually\s+)?(?:my\s+)?(?:special(?:\s+requests?)?|requests?)\s*(?:is|:|=)\s*([\s\S]+)$/i;
const AGENT_CMD_RE = /^\/agent(?:\s+([A-Za-z0-9_-]{2,40}))?$/i;
const PKG_DEEPLINK_RE = /^(?:\/start|register)\s+pkg_([A-Za-z0-9_-]+)$/i;
const FOR_AGENT_CMD_RE = /^\/?for_agent(?:\s+(.+))?$/i;
const EDIT_AGENT_CMD_RE = /^(?:edit|change)\s+agent$/i;
const INLINE_AGENT_CMD_RE = /^(?:actually\s+)?agent\s*(?:is|:|=)\s*(.+)$/i;
const DIRECT_CMD_RE = /^\/?direct$/i;
const SELECT_AGENT_CB_RE = /^select_agent:([A-Za-z0-9_-]+)$/i;

const PAY_PAYSTACK_CB_RE = /^pay_paystack:([A-Za-z0-9_-]+)$/i;
const AGENT_PAY_PAYSTACK_CB_RE = /^agent_pay_paystack:([A-Za-z0-9_-]+)$/i;
const AGENT_PAY_WALLET_CB_RE = /^agent_pay_wallet:([A-Za-z0-9_-]+)$/i;
const PAY_MY_WALLET_CMD_RE = /^\/pay_my_wallet(?:\s+([A-Za-z0-9_-]+))?$/i;
const PAY_LINK_CMD_RE = /^\/?pay_link(?:\s+([A-Za-z0-9_-]+))?$/i;
const REQ_WALLET_CB_RE = /^req_wallet:([A-Za-z0-9_-]+)$/i;
const REQ_WALLET_CMD_RE = /^\/request_wallet(?:\s+([A-Za-z0-9_-]+))?$/i;
const WA_APP_CB_RE = /^wa_app:([A-Za-z0-9_-]+)(?::([0-9a-f]{16}))?$/i;
const APPROVE_WALLET_CMD_RE = /^\/approve_wallet(?:\s+([A-Za-z0-9_-]+))?(?:\s+(15m|1h|6h|24h))?$/i;
const WA_DEC_CB_RE = /^wa_dec:([A-Za-z0-9_-]+)$/i;
const DECLINE_WALLET_CMD_RE = /^\/decline_wallet(?:\s+([A-Za-z0-9_-]+))?$/i;
const REVOKE_WALLET_CMD_RE = /^\/revoke_wallet(?:\s+([A-Za-z0-9_-]+))?$/i;
const PAY_WAL_CB_RE = /^pay_wal:([A-Za-z0-9_-]+)$/i;
const PAY_WALLET_CMD_RE = /^\/pay_wallet(?:\s+([A-Za-z0-9_-]+))?$/i;
const APPROVALS_CMD_RE = /^\/?approvals$/i;

const MENU_CMD_RE = /^\/?menu$/i;
const HUMAN_HELP_CMD_RE =
  /^(?:\/(?:human|support|help_human|payment_help|booking_help)|talk\s+to\s+(?:a\s+)?human|speak\s+(?:to|with)\s+(?:a\s+)?(?:staff|human|agent)|need\s+human\s+help)$/i;
const BOT_RESUME_CMD_RE = /^\/?(bot|resume_bot)$/i;

const BOOKING_CMD_RE = /^\/booking(?:\s+([A-Za-z0-9_-]+))?$/i;
const BARE_BOOKING_REF_RE = /^(RDH-[A-Z0-9]{4,20})$/i;
const BK_OPEN_CB_RE = /^bk_open:([A-Za-z0-9_-]+)$/i;
const FIND_CMD_RE = /^\/find(?:\s+(.+))?$/i;
const VISA_CMD_RE = /^\/visa(?:\s+(.+))?$/i;
const BK_VISA_CB_RE = /^bk_visa:([A-Za-z0-9_-]+)$/i;
const BK_VISA_SET_CB_RE =
  /^bk_visa_set:([A-Za-z0-9_-]+):(awaiting_payment|pending|submitted|approved|rejected)$/i;
const PASSPORT_CMD_RE = /^\/passport(?:\s+(.+))?$/i;
const BK_PASS_CB_RE = /^bk_pass:([A-Za-z0-9_-]+)$/i;
const BK_PASS_SET_CB_RE =
  /^bk_pass_set:([A-Za-z0-9_-]+):(pending|received|verified|submitted_embassy|issue_flagged|returned|embassy|issue)$/i;
const HANDOFF_CMD_RE = /^\/handoff(?:\s+(.+))?$/i;
const BK_HANDOFF_CB_RE = /^bk_handoff:([A-Za-z0-9_-]+)$/i;
const BK_HO_SET_CB_RE =
  /^bk_ho_set:([A-Za-z0-9_-]+):(registration|passport|visa|finance|operations)$/i;
const NOTE_CMD_RE = /^\/note(?:\s+(.+))?$/i;
const BK_NOTE_CB_RE = /^bk_note:([A-Za-z0-9_-]+)$/i;

const STAFF_DEPT_LABELS: Record<StaffDepartment, string> = {
  registration: "Registration",
  passport: "Passport",
  visa: "Visa",
  finance: "Finance",
  operations: "Operations",
};

const PASSPORT_STATUS_LABELS: Record<PassportWorkflowStatus, string> = {
  pending: "Pending",
  received: "Received",
  verified: "Verified ✅",
  submitted_embassy: "Submitted to Embassy",
  issue_flagged: "Issue Flagged ⚠️",
  returned: "Returned",
};

const VISA_STATUS_LABELS: Record<VisaWorkflowStatus, string> = {
  awaiting_payment: "Awaiting Payment",
  pending: "Pending",
  submitted: "Submitted",
  approved: "Approved ✅",
  rejected: "Rejected ❌",
};

function formatBookingStatusLabel(status: string): string {
  const clean = (status || "pending").toLowerCase();
  if (clean === "confirmed") return "Confirmed ✅";
  if (clean === "completed") return "Completed ✅";
  if (clean === "cancelled") return "Cancelled ❌";
  return clean.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function formatPassportStatusLabel(status: PassportWorkflowStatus): string {
  return PASSPORT_STATUS_LABELS[status] ?? status.replace(/_/g, " ");
}

function formatVisaStatusLabel(status: VisaWorkflowStatus): string {
  return VISA_STATUS_LABELS[status] ?? status.replace(/_/g, " ");
}

function normalizePassportStatusToken(token: string): PassportWorkflowStatus | null {
  const t = token.trim().toLowerCase();
  if (t === "embassy") return "submitted_embassy";
  if (t === "issue") return "issue_flagged";
  if (
    t === "pending" ||
    t === "received" ||
    t === "verified" ||
    t === "submitted_embassy" ||
    t === "issue_flagged" ||
    t === "returned"
  ) {
    return t;
  }
  return null;
}

function normalizeVisaStatusToken(token: string): VisaWorkflowStatus | null {
  const t = token.trim().toLowerCase();
  if (
    t === "awaiting_payment" ||
    t === "pending" ||
    t === "submitted" ||
    t === "approved" ||
    t === "rejected"
  ) {
    return t;
  }
  return null;
}

function normalizeDepartmentToken(token: string): StaffDepartment | null {
  const t = token.trim().toLowerCase();
  if (
    t === "registration" ||
    t === "passport" ||
    t === "visa" ||
    t === "finance" ||
    t === "operations"
  ) {
    return t;
  }
  return null;
}

function isLinkedStaff(actor: ResolvedChannelActor): boolean {
  return actor.actorRole === "staff" && actor.isLinked && Boolean(actor.profileId);
}

function canUseBookingHub(actor: ResolvedChannelActor): boolean {
  if (!isLinkedStaff(actor)) return false;
  if (actor.profileRole === "admin" || actor.profileRole === "super_admin") return true;
  return Boolean(actor.departments && actor.departments.length > 0);
}

function canUpdatePassportStatus(actor: ResolvedChannelActor): boolean {
  if (!isLinkedStaff(actor)) return false;
  if (actor.profileRole === "admin" || actor.profileRole === "super_admin") return true;
  return Boolean(
    actor.permissions?.includes("passports") || actor.permissions?.includes("bookings"),
  );
}

function staffHasDepartment(actor: ResolvedChannelActor, dept: StaffDepartment): boolean {
  if (!isLinkedStaff(actor)) return false;
  if (actor.profileRole === "admin" || actor.profileRole === "super_admin") return true;
  return Boolean(actor.departments?.includes(dept));
}

async function patchTransientSessionData(
  session: AiRegistrationSession,
  patch: Record<string, unknown>,
): Promise<AiRegistrationSession> {
  const existing = (session.collectedData as Record<string, unknown>) || {};
  const nextData = { ...existing };
  let changed = false;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      if (key in nextData) {
        delete nextData[key];
        changed = true;
      }
    } else if (JSON.stringify(nextData[key]) !== JSON.stringify(value)) {
      nextData[key] = value;
      changed = true;
    }
  }
  if (!changed) return session;
  const [updated] = await db
    .update(aiRegistrationSessionsTable)
    .set({ collectedData: nextData, updatedAt: new Date() })
    .where(eq(aiRegistrationSessionsTable.id, session.id))
    .returning();
  return updated ?? session;
}

async function notifyAssistanceStaff(
  session: AiRegistrationSession,
  displayLabel: string,
): Promise<void> {
  const adminProfiles = await db
    .select({ id: profilesTable.id })
    .from(profilesTable)
    .where(
      and(
        eq(profilesTable.accountStatus, "active"),
        inArray(profilesTable.role, ["admin", "super_admin"]),
      ),
    );
  const grantedStaff = await db
    .select({ id: profilesTable.id })
    .from(profilesTable)
    .innerJoin(staffPermissionsTable, eq(staffPermissionsTable.userId, profilesTable.id))
    .where(
      and(
        eq(profilesTable.accountStatus, "active"),
        eq(profilesTable.role, "staff"),
        eq(staffPermissionsTable.permission, "ai_registrations"),
      ),
    );
  const recipientIds = Array.from(new Set([...adminProfiles, ...grantedStaff].map((r) => r.id)));
  if (!recipientIds.length) return;
  const channelLabel = session.channel === "whatsapp" ? "WhatsApp" : "Telegram";
  await db.insert(notificationsTable).values(
    recipientIds.map((userId) => ({
      id: randomUUID(),
      userId,
      title: "Channel user needs assistance",
      message: `${displayLabel} requested human assistance on ${channelLabel}.`,
      type: "support" as const,
      link: `/admin/ai-registrations?tab=conversations&session=${session.id}`,
    })),
  );
}

function formatNaira(price: string | number | null | undefined): string {
  const n = Number(price || 0);
  return Number.isFinite(n) && n > 0 ? `₦${n.toLocaleString("en-NG")}` : "Price on request";
}

function formatBookingAmount(price: string | number | null | undefined): string {
  const n = Number(price ?? 0);
  return Number.isFinite(n) && n >= 0 ? `₦${n.toLocaleString("en-NG")}` : "Price on request";
}

function formatAddonLabel(addon: { name: string; price: number }): string {
  return addon.price > 0 ? `${addon.name} (+${formatNaira(addon.price)})` : `${addon.name} (Included)`;
}

function formatExpiryTime(value: Date | string | null | undefined): string {
  if (!value) return "soon";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "soon";
  return d.toLocaleTimeString("en-NG", { hour: "2-digit", minute: "2-digit", hour12: true });
}

function agentDisplayName(agent: { businessName: string; companyName?: string | null }): string {
  return agent.businessName?.trim() || agent.companyName?.trim() || "Travel Agent";
}

function agentLabel(name: string, code?: string | null): string {
  return code ? `${name} (${code})` : name;
}

function bulkCarryoverAgentPatch(data: Record<string, unknown>): Record<string, unknown> {
  if (typeof data.agentId === "string" && data.agentId.trim()) {
    return {
      agentId: data.agentId.trim(),
      ...(typeof data.agentName === "string" && data.agentName ? { agentName: data.agentName } : {}),
      ...(typeof data.agentCode === "string" && data.agentCode ? { agentCode: data.agentCode } : {}),
    };
  }
  return {};
}

function effectiveAgentIdFor(
  data: Record<string, unknown>,
  actor: ResolvedChannelActor,
): string | undefined {
  if (typeof data.agentId === "string" && data.agentId.trim()) {
    return data.agentId.trim();
  }
  if (actor.actorRole === "agent" && actor.agentId) {
    return actor.agentId;
  }
  return undefined;
}

function hasStartedDraft(session: AiRegistrationSession): boolean {
  if (session.status !== "collecting") return false;
  const data = (session.collectedData as Record<string, any>) || {};
  return Boolean(data.fullName || data.phone || session.passportImageR2Key || data.bulkId || data.umrahPartySize);
}

async function findBookingByIdOrRef(idOrRef: string) {
  const clean = idOrRef.trim();
  if (!clean) return null;
  const [byId] = await rootDb
    .select()
    .from(bookingsTable)
    .where(eq(bookingsTable.id, clean))
    .limit(1);
  if (byId) return byId;
  const [byRef] = await rootDb
    .select()
    .from(bookingsTable)
    .where(sql`UPPER(${bookingsTable.reference}) = UPPER(${clean})`)
    .limit(1);
  return byRef ?? null;
}

function cleanSnapshotData(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (!TRANSIENT_UI_KEYS.has(k) && v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

const CLEAR_MODAL_FLAGS_PATCH: Record<string, unknown> = {
  awaitingBulkCount: undefined,
  awaitingAgentSelect: undefined,
  awaitingSpecialRequest: undefined,
  awaitingFlightDate: undefined,
  flightDatePage: undefined,
  flightDateMenu: undefined,
  agentSearchQuery: undefined,
  agentPage: undefined,
  activeBookingId: undefined,
  activeBookingAction: undefined,
  awaitingDeptInput: undefined,
  lastFeedback: undefined,
};

async function resetSessionsOnIdentitySwitch(
  currentSession: AiRegistrationSession,
  channel: AiChannel,
  channelUserId: string,
  actor: ResolvedChannelActor,
  reason: string,
): Promise<AiRegistrationSession> {
  await db
    .update(aiRegistrationSessionsTable)
    .set({ status: "cancelled", updatedAt: new Date() })
    .where(
      and(
        eq(aiRegistrationSessionsTable.channel, channel),
        eq(aiRegistrationSessionsTable.channelUserId, channelUserId),
        inArray(aiRegistrationSessionsTable.status, ["collecting", "expired"]),
      ),
    );
  await recordAudit(currentSession.id, undefined, "session_reset_on_identity_change", reason);
  const fresh = await getOrCreateSession(channel, channelUserId);
  return syncActorToSession(fresh, actor);
}

function actorMetadataPatch(
  actor: ResolvedChannelActor,
  prevData?: Record<string, unknown>,
): Record<string, unknown> {
  if (!actor.isLinked) {
    return {
      actorRole: undefined,
      actorProfileId: undefined,
      actorName: undefined,
      agentId: undefined,
      agentName: undefined,
      agentCode: undefined,
      activeBookingId: undefined,
    };
  }
  const actorSwitched = Boolean(
    prevData &&
      ((prevData.actorRole && prevData.actorRole !== actor.actorRole) ||
        (prevData.actorProfileId && prevData.actorProfileId !== actor.profileId)),
  );
  // Preserve Staff-selected agency across turns ONLY for the same linked Staff actor.
  // If switching from another role/profile (e.g. Agent A -> Staff S), clear stale agentId.
  if (actor.actorRole === "staff") {
    return {
      actorRole: actor.actorRole,
      actorProfileId: actor.profileId,
      actorName: actor.profileName,
      ...(actorSwitched
        ? { agentId: undefined, agentName: undefined, agentCode: undefined, activeBookingId: undefined }
        : {}),
    };
  }
  return {
    actorRole: actor.actorRole,
    actorProfileId: actor.profileId,
    actorName: actor.profileName,
    ...(actorSwitched ? { activeBookingId: undefined } : {}),
    ...(actor.actorRole === "agent" && actor.agentId
      ? { agentId: actor.agentId, agentName: actor.agentName, agentCode: actor.agentCode }
      : { agentId: undefined, agentName: undefined, agentCode: undefined }),
  };
}

async function syncActorToSession(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
): Promise<AiRegistrationSession> {
  if (session.status !== "collecting") return session;
  const data = (session.collectedData as Record<string, unknown>) || {};
  if (!actor.isLinked) {
    if (data.actorProfileId || data.actorRole || data.agentId) {
      return mergeCollectedData(session.id, actorMetadataPatch(actor, data), "system");
    }
    return session;
  }
  if (actor.actorRole === "staff") {
    if (
      data.actorRole === actor.actorRole &&
      data.actorProfileId === actor.profileId &&
      data.actorName === actor.profileName
    ) {
      return session;
    }
    return mergeCollectedData(session.id, actorMetadataPatch(actor, data), "system");
  }
  if (
    data.actorRole === actor.actorRole &&
    data.actorProfileId === actor.profileId &&
    (data.agentId ?? undefined) === (actor.agentId ?? undefined)
  ) {
    return session;
  }
  return mergeCollectedData(session.id, actorMetadataPatch(actor, data), "system");
}

function bulkCarryoverFlightPatch(data: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(data.umrahPartySize ? { umrahPartySize: data.umrahPartySize } : {}),
    ...(typeof data.packageDateId === "string" && data.packageDateId
      ? { packageDateId: data.packageDateId }
      : {}),
    ...(typeof data.departureCity === "string" && data.departureCity
      ? { departureCity: data.departureCity }
      : {}),
    ...(data.packageDateSkipped === true ? { packageDateSkipped: true } : {}),
  };
}

function resolveQuickChoice(session: AiRegistrationSession, rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return trimmed;
  // Expired sessions only ever show the "1. Resume / 2. Start again" prompt; never remap
  // numbers through stale pre-expiry quickChoices (prevents an infinite expired-prompt loop).
  if (session.status === "expired") return trimmed;
  const data = (session.collectedData as Record<string, unknown>) || {};
  // Never remap numbers when user is entering a custom group size (2–20), typing a department note,
  // toggling numbered special request upgrades, or picking a flight schedule
  if (
    data.awaitingBulkCount ||
    data.awaitingDeptInput === "note" ||
    data.awaitingSpecialRequest ||
    data.awaitingFlightDate
  ) {
    return trimmed;
  }
  // Never remap a full phone number when awaiting contact
  if (session.currentStep === "awaiting_contact" && /^\+?[\d\s()-]{7,25}$/.test(trimmed)) {
    return trimmed;
  }
  const choices = Array.isArray(data.quickChoices) ? (data.quickChoices as QuickChoice[]) : [];
  const normalizedKey = /^[0-9a-z][.)]$/i.test(trimmed) ? trimmed.slice(0, 1) : trimmed;
  const matched = choices.find(
    (c) => typeof c?.key === "string" && c.key.toLowerCase() === normalizedKey.toLowerCase(),
  );
  return matched?.action ?? trimmed;
}

function quickChoicesFromButtons(
  buttons?: Array<{ id: string; label: string; url?: string }>,
): QuickChoice[] | undefined {
  if (!buttons?.length) return undefined;
  const selectable = buttons.filter((b) => !b.url);
  if (!selectable.length) return undefined;
  return selectable.map((b, idx) => ({ key: String(idx + 1), action: b.id }));
}

async function resolveTerminalFallbackQuickChoice(
  session: AiRegistrationSession,
  rawText: string,
): Promise<string> {
  const trimmed = rawText.trim();
  if (!/^[1-9]$/.test(trimmed)) return trimmed;
  const previous = await db.query.aiRegistrationSessionsTable.findFirst({
    where: and(
      eq(aiRegistrationSessionsTable.channel, session.channel),
      eq(aiRegistrationSessionsTable.channelUserId, session.channelUserId),
      ne(aiRegistrationSessionsTable.id, session.id),
      inArray(aiRegistrationSessionsTable.status, ["approved", "rejected", "cancelled"]),
    ),
    orderBy: desc(aiRegistrationSessionsTable.createdAt),
  });
  const prevData = (previous?.collectedData as Record<string, unknown> | undefined) || {};
  const choices = Array.isArray(prevData.quickChoices) ? (prevData.quickChoices as QuickChoice[]) : [];
  const matched = choices.find((c) => typeof c?.key === "string" && c.key === trimmed);
  return matched?.action ?? trimmed;
}

async function persistQuickChoices(
  session: AiRegistrationSession,
  choices: QuickChoice[] | undefined,
  clearFeedback = false,
  displayedQuote?: string,
  sessionPatch?: Record<string, unknown>,
): Promise<AiRegistrationSession> {
  if (!["collecting", "pending_review", "approved", "rejected", "cancelled", "expired"].includes(session.status)) {
    return session;
  }
  const data = (session.collectedData as Record<string, unknown>) || {};
  // Do not store quickChoices when awaiting custom numeric group count
  const effectiveChoices = data.awaitingBulkCount ? undefined : choices;
  const existing = data.quickChoices as QuickChoice[] | undefined;
  const shouldClearFeedback = clearFeedback && "lastFeedback" in data;

  const nextData = { ...data };
  let changed = false;

  // Transient state computed while building the reply (e.g. pinned flightDateMenu, auto-opened
  // flight picker, or sole-flight auto-select) is persisted in this SAME write so a stale
  // in-memory session can never overwrite it.
  if (sessionPatch) {
    for (const [key, value] of Object.entries(sessionPatch)) {
      if (value === undefined) {
        if (key in nextData) {
          delete nextData[key];
          changed = true;
        }
      } else if (JSON.stringify(nextData[key]) !== JSON.stringify(value)) {
        nextData[key] = value;
        changed = true;
      }
    }
  }

  // /status and resumed sessions may show Final Check while a picker was open.
  // The next number must follow the displayed menu, never toggle a paid upgrade or flight.
  if (displayedQuote !== undefined && data.awaitingSpecialRequest) {
    delete nextData.awaitingSpecialRequest;
    delete nextData.upgradeMenu;
    changed = true;
  }
  if (displayedQuote !== undefined && data.awaitingFlightDate) {
    delete nextData.awaitingFlightDate;
    delete nextData.flightDatePage;
    delete nextData.flightDateMenu;
    changed = true;
  }
  if (displayedQuote !== undefined && data.displayedQuote !== displayedQuote) {
    nextData.displayedQuote = displayedQuote;
    changed = true;
  }
  if (shouldClearFeedback) {
    delete nextData.lastFeedback;
    changed = true;
  }

  if (!effectiveChoices?.length) {
    if (existing !== undefined) {
      delete nextData.quickChoices;
      changed = true;
    }
  } else if (JSON.stringify(existing) !== JSON.stringify(effectiveChoices)) {
    nextData.quickChoices = effectiveChoices;
    changed = true;
  }

  if (!changed) return session;
  const [updated] = await db
    .update(aiRegistrationSessionsTable)
    .set({ collectedData: nextData, updatedAt: new Date() })
    .where(eq(aiRegistrationSessionsTable.id, session.id))
    .returning();
  return updated ?? session;
}

function menuButtonsForRole(
  channel: AiChannel,
  actor: ResolvedChannelActor,
  includeAsk = true,
): Array<{ id: string; label: string }> {
  if (actor.actorRole === "staff") {
    if (channel === "whatsapp") {
      return [
        { id: "/single", label: "1 Pilgrim (Direct)" },
        { id: "/for_agent", label: "For Travel Agent" },
        { id: "/bulk", label: "Group (2–20)" },
      ];
    }
    return [
      { id: "/single", label: "👤 1 Pilgrim (Direct)" },
      { id: "/for_agent", label: "🏢 For Travel Agent" },
      { id: "/bulk", label: "👥 Group (2–20)" },
      ...(actor.canChargeApprovedWallet
        ? [{ id: "/approvals", label: "🏦 Wallet Approvals" }]
        : []),
      { id: "/my", label: "📋 My Recent Registrations" },
      { id: "/help", label: "ℹ️ Commands & Help" },
    ];
  }

  const isAgent = actor.actorRole === "agent";
  if (channel === "whatsapp") {
    const btns: Array<{ id: string; label: string }> = [
      { id: "/single", label: isAgent ? "1 Client (Single)" : "1 Pilgrim (Single)" },
      { id: "/bulk", label: "Group (2-20/Custom)" },
    ];
    if (actor.isLinked) {
      btns.push({ id: "/my", label: "My Recent" });
    } else if (includeAsk) {
      btns.push({ id: "/ask", label: "Ask about FlyRaudah" });
    }
    return btns;
  }
  const btns: Array<{ id: string; label: string }> = [
    { id: "/single", label: isAgent ? "👤 Register 1 Client (Single)" : "👤 1 Pilgrim (Single Registration)" },
    { id: "/bulk", label: isAgent ? "👥 Register Group (2–20 / Custom)" : "👥 Group / Family (2–20 or Custom)" },
  ];
  if (actor.isLinked) {
    if (isAgent) {
      btns.push({ id: "/approvals", label: "🏦 Wallet Approvals" });
    }
    btns.push({ id: "/my", label: "📋 My Recent Registrations" });
  }
  if (includeAsk) {
    btns.push({ id: "/ask", label: "💬 Ask about FlyRaudah" });
  }
  btns.push({ id: "/help", label: "ℹ️ How it works / Help" });
  return btns;
}

function roleGreetingTitle(actor: ResolvedChannelActor): string {
  if (actor.actorRole === "staff") {
    const depts = (actor.departments ?? [])
      .map((d) => STAFF_DEPT_LABELS[d])
      .filter(Boolean);
    const deptLine = depts.length ? `\nDepartments: ${depts.join(" · ")}` : "";
    const directTag = actor.canDirectBook ? " ⚡" : "";
    return `FlyRaudah Staff Desk · ${actor.profileName || "Staff"}${directTag}${deptLine}`;
  }
  if (actor.actorRole === "agent") {
    return `FlyRaudah Agent Desk — ${actor.agentName || actor.profileName}${actor.agentCode ? ` (${actor.agentCode})` : ""}`;
  }
  if (actor.isLinked && actor.profileName) {
    return `Welcome back, ${actor.profileName}! — FlyRaudah Pilgrim Registration`;
  }
  return "Welcome to FlyRaudah Pilgrim Registration!";
}

function buildLinkedGreetingReply(channel: AiChannel, actor: ResolvedChannelActor): OutboundReply {
  const buttons = menuButtonsForRole(channel, actor, false);
  if (actor.actorRole === "staff") {
    const modeLine = actor.canDirectBook
      ? "⚡ Direct Booking is active — you can confirm & create bookings immediately (with instant Paystack links) or send drafts to the review queue."
      : "Your registrations will be tagged with your Staff profile for review.";
    return {
      text: [
        `✅ Connected as Staff: ${actor.profileName}`,
        "",
        modeLine,
        "",
        "Send a pilgrim's passport photo right now, or choose an option below:",
      ].join("\n"),
      buttons,
    };
  }
  if (actor.actorRole === "agent") {
    return {
      text: [
        `✅ Connected as Travel Agent: ${actor.profileName}`,
        `Agency: ${actor.agentName || actor.profileName}${actor.agentCode ? ` (${actor.agentCode})` : ""}`,
        "",
        "Every client you register here is automatically attributed to your agency & commission.",
        "",
        "Send a client's passport photo right now, or choose an option below:",
      ].join("\n"),
      buttons,
    };
  }
  return {
    text: [
      `✅ Connected as ${actor.profileName}!`,
      "",
      "Send a clear photo of your passport data page right now, or choose an option below:",
    ].join("\n"),
    buttons,
  };
}

function buildHelpGuideText(actor: ResolvedChannelActor, channel: AiChannel): string {
  const lines = [
    "FlyRaudah Registration Guide",
    "",
    "How to register a pilgrim:",
    "1. Send a clear photo of the passport data page (we auto-read the name & passport details!) — or type their full name.",
    "2. Enter the contact phone number.",
    "3. Choose a package (or select 'Let staff choose').",
    actor.canDirectBook
      ? "4. Send the passport photo if prompted. Review the summary and choose 'Confirm & Book Now' (instant booking) or 'Submit for Review'."
      : "4. Send the passport photo if prompted. Review the summary and tap 'Yes, submit'.",
    "",
    "Quick commands:",
    "Try new, /new or @new. If you mistype a command, send the suggested spelling to use it.",
    "• /menu — Show the main menu anytime (keeps your active draft)",
    "• /new or /start — Start a new pilgrim registration (register as many as you need)",
    "• /bulk 3 — Register a group (2–20 pilgrims)",
    ...(channel === "whatsapp" ? ["• Try “Umrah for two, please” to choose a package before entering names."] : []),
    ...(actor.actorRole === "staff"
      ? [
          "• /for_agent [code or name] — Register on behalf of a Travel Agent",
          "• /direct — Switch back to Direct Pilgrim mode",
          "• /pay_link <REF> — Send full-amount Paystack link for a booking",
          ...(actor.canChargeApprovedWallet
            ? [
                "• /request_wallet <REF> — Request Agent Wallet approval for a booking",
                "• /approvals — View approved Agent Wallet bookings ready to charge",
                "• /pay_wallet <REF> — Charge an approved Agent Wallet booking",
              ]
            : []),
          "",
          "Cross-Department Booking Hub:",
          "• /booking <REF> (or type RDH-...) — Open live Booking Hub card",
          "• /find <query> — Search bookings by name, phone, passport, or ref",
          "• /visa <REF> <pending|submitted|approved|rejected> [visaNo] [notes] — Update Visa status",
          "• /passport <REF> <received|verified|submitted_embassy|issue_flagged|returned> [notes] — Update Passport status",
          "• /handoff <REF> <registration|passport|visa|finance|operations> [note] — Handoff booking to a department",
          "• /note <REF> <note> — Add a cross-department booking note",
        ]
      : []),
    ...(actor.actorRole === "agent"
      ? [
          "• /pay_link <REF> — Generate a full-amount Paystack link for your agency booking",
          "• /pay_my_wallet <REF> — Pay your agency booking instantly from your Agent Wallet",
          "• /approvals — View pending & active Agent Wallet approval requests",
          "• /approve_wallet <REF> [15m|1h|6h|24h] — Approve a wallet debit request",
          "• /decline_wallet <REF> — Decline a wallet approval request",
          "• /revoke_wallet <REF> — Revoke an unused wallet approval",
        ]
      : []),
    "• /my — View recent registrations and references",
    ...(process.env.CHANNEL_PAYMENT_CHECKS !== "false" ? ["• /verify — Check a payment by receipt photo, PDF or RDH reference"] : []),
    channel === "whatsapp" && actor.actorRole === "user"
      ? "• /track — Check payment, visa and ticket progress for your WhatsApp bookings"
      : "• /track — Show recent registration statuses and references",
    "• /ask — Ask any question about FlyRaudah packages, prices, office, or visas",
    "• /booking_help — Ask staff for help completing your booking",
    "• /payment_help — Request a staff payment check",
    "• /human — Pause bot & request live assistance from a FlyRaudah team member",
    "• /bot — Resume the automated assistant after human support",
    "• /status — See what details you've entered so far",
    "• /special — Add or edit optional special requests (room upgrade, speed train, notes)",
    "• /back — Go back to the previous step",
    "• /cancel — Cancel current draft and start over",
    "• /whoami — View your connected Staff/Agent/Pilgrim account",
    ...(actor.isLinked
      ? ["• /unlink — Disconnect your account from this chat"]
      : [
          "• /link LINK-… — Send the private code from your portal",
          ...(channel === "whatsapp" ? ["• /agent YOUR_CODE — Connect from your registered agent phone"] : []),
        ]),
    "• /help — Show this guide anytime",
    "",
    actor.actorRole === "staff"
      ? "Tip: Send 'name: ...', 'phone: ...', 'request: ...', 'edit package', 'special', or 'edit agent' anytime to update details."
      : "Tip: Send 'name: ...', 'phone: ...', 'request: ...', 'edit package', or 'special' anytime to update details.",
  ];
  return lines.join("\n");
}

function schedulePostCommitPaystackLink(
  booking: {
    id: string;
    reference: string | null;
    userId: string | null;
    email: string | null;
    fullName: string | null;
    totalPrice: string;
    amountPaid: string;
    packageId?: string | null;
  },
  session: { id: string; channel: AiChannel; channelUserId: string },
  packageName?: string | null,
) {
  const initialBalance = Math.round((Number(booking.totalPrice || 0) - Number(booking.amountPaid || 0)) * 100);
  if (!Number.isFinite(initialBalance) || initialBalance <= 0) return;

  const run = async () => {
    try {
      // Reload the balance after commit, outside the chat and booking locks.
      const committed = await rootDb.query.bookingsTable.findFirst({
        where: eq(bookingsTable.id, booking.id),
        columns: {
          id: true,
          reference: true,
          userId: true,
          email: true,
          fullName: true,
          totalPrice: true,
          amountPaid: true,
          packageId: true,
          packageDateId: true,
          roomPreference: true,
          capacityHoldExpiresAt: true,
          specialRequests: true,
          specialRequestAddons: true,
        },
      });
      if (!committed) return;

      const checkout = await createChannelPaystackCheckout(committed);
      if (!checkout) {
        logger.warn(
          { bookingId: committed.id, reference: committed.reference },
          "Post-commit Paystack checkout unavailable for instant booking",
        );
        return;
      }

      let resolvedPackageName = packageName ?? null;
      if (!resolvedPackageName && committed.packageId) {
        const pkgRow = await rootDb.query.packagesTable.findFirst({
          where: eq(packagesTable.id, committed.packageId),
          columns: { name: true },
        });
        resolvedPackageName = pkgRow?.name ?? null;
      }

      await enqueueChannelPaymentLink(
        session,
        {
          id: committed.id,
          reference: committed.reference,
          fullName: committed.fullName,
          packageId: committed.packageId,
          packageDateId: committed.packageDateId,
          roomPreference: committed.roomPreference,
          specialRequests: committed.specialRequests,
          specialRequestAddons: committed.specialRequestAddons,
          capacityHoldExpiresAt: committed.capacityHoldExpiresAt,
        },
        checkout,
        {
          dedupeKey: `paystack_link:${committed.id}`,
          packageName: resolvedPackageName,
        },
        rootDb,
      );
    } catch (err) {
      logger.warn(
        { err, bookingId: booking.id, sessionId: session.id },
        "Failed to enqueue post-commit Paystack link for instant booking",
      );
    }
  };
  afterRegistrationCommit(() => void run());
}

/**
 * Single entry point for both WhatsApp and Telegram adapters. Advances the
 * conversation by one turn: resolves multi-role identity, records the message,
 * folds in whatever data the message carried (text answer or passport image),
 * and — once confirmed — creates a review submission or (for verified Staff)
 * creates an instant booking.
 */
export async function handleInboundMessage(msg: InboundMessage): Promise<AgentTurnResult> {
  return registrationTransaction(() => processInboundTurn(msg));
}

async function processInboundTurn(msg: InboundMessage): Promise<AgentTurnResult> {
  const turn = await beginInboundTurn(msg.channel, msg.channelUserId, msg.channelMessageId);
  if (turn.deduped) return turn;
  let session = turn.session;
  let actor = await resolveChannelActor(msg.channel, msg.channelUserId);

  const rawText = msg.text?.trim() ?? "";
  let effectiveCmd =
    (msg.type === "text" || msg.type === "button") && rawText
      ? resolveQuickChoice(session, rawText)
      : rawText;

  // On a brand-new session right after a terminal /cancel or Staff instant_book menu,
  // allow replying "1".."4" to invoke the post-action menu shown on the previous turn.
  const sessionDataPre = (session.collectedData as Record<string, unknown>) || {};
  if (
    !session.lastMessageAt &&
    session.status === "collecting" &&
    !sessionDataPre.quickChoices &&
    (msg.type === "text" || msg.type === "button") &&
    effectiveCmd === rawText &&
    /^[1-9]$/.test(rawText)
  ) {
    effectiveCmd = await resolveTerminalFallbackQuickChoice(session, rawText);
  }

  // Resolve exact menu choices first. Suggestions never run a command or
  // replace pending quick choices, and never interpret uploaded media IDs.
  const typed = msg.type === "text" && effectiveCmd === rawText;
  const partySize = typed && msg.channel === "whatsapp" &&
    !sessionDataPre.awaitingDeptInput && !sessionDataPre.awaitingAgentSelect &&
    !sessionDataPre.awaitingSpecialRequest && !sessionDataPre.activeBookingAction
    ? umrahPartySize(rawText) : undefined;
  const botName = typed && msg.channel === "telegram" && /^[/@]\w+@/.test(rawText)
    ? getPublicTelegramUsername(await getRegistrationConfig()) : undefined;
  const parsedCommand = typed && partySize === undefined ? interpretCommand(rawText, {
    staff: isLinkedStaff(actor), hub: canUseBookingHub(actor),
    agent: actor.actorRole === "agent", wallet: actor.canChargeApprovedWallet,
    whatsapp: msg.channel === "whatsapp", botName, paused: session.humanTakeover,
    expired: session.status === "expired",
    freeText: sessionDataPre.awaitingDeptInput === "note" ||
      Boolean(sessionDataPre.awaitingSpecialRequest || sessionDataPre.awaitingAgentSelect),
  }) : undefined;
  if (parsedCommand?.hint && !session.humanTakeover) {
    const {created} = await recordMessage({
      sessionId: session.id, direction:"inbound", type:"text",
      channelMessageId: `${msg.channel}:${msg.channelMessageId}`, body: msg.text,
    });
    return { session, deduped: !created, reply: created ? {text: parsedCommand.hint} : undefined };
  }
  if (parsedCommand && !parsedCommand.hint) effectiveCmd = parsedCommand.command;
  // The reminder worker reads the canonical opt-in/out command from message history.
  const reminder = msg.type === "text" && /^(stop|\/stop_reminders|\/resume_reminders)$/i.test(effectiveCmd);

  const isBareStaffBookingRef =
    (msg.type === "text" || msg.type === "button") &&
    canUseBookingHub(actor) &&
    BARE_BOOKING_REF_RE.test(effectiveCmd) &&
    !(
      session.status === "collecting" &&
      hasStartedDraft(session) &&
      (session.currentStep === "awaiting_name" || session.currentStep === "awaiting_contact")
    );

  const isWalletOrPaymentCommand =
    (msg.type === "text" || msg.type === "button") &&
    (PAY_PAYSTACK_CB_RE.test(effectiveCmd) ||
      AGENT_PAY_PAYSTACK_CB_RE.test(effectiveCmd) ||
      AGENT_PAY_WALLET_CB_RE.test(effectiveCmd) ||
      PAY_MY_WALLET_CMD_RE.test(effectiveCmd) ||
      PAY_LINK_CMD_RE.test(effectiveCmd) ||
      REQ_WALLET_CB_RE.test(effectiveCmd) ||
      REQ_WALLET_CMD_RE.test(effectiveCmd) ||
      WA_APP_CB_RE.test(effectiveCmd) ||
      APPROVE_WALLET_CMD_RE.test(effectiveCmd) ||
      WA_DEC_CB_RE.test(effectiveCmd) ||
      DECLINE_WALLET_CMD_RE.test(effectiveCmd) ||
      REVOKE_WALLET_CMD_RE.test(effectiveCmd) ||
      PAY_WAL_CB_RE.test(effectiveCmd) ||
      PAY_WALLET_CMD_RE.test(effectiveCmd) ||
      APPROVALS_CMD_RE.test(effectiveCmd) ||
      BOOKING_CMD_RE.test(effectiveCmd) ||
      FIND_CMD_RE.test(effectiveCmd) ||
      VISA_CMD_RE.test(effectiveCmd) ||
      PASSPORT_CMD_RE.test(effectiveCmd) ||
      HANDOFF_CMD_RE.test(effectiveCmd) ||
      NOTE_CMD_RE.test(effectiveCmd) ||
      BK_OPEN_CB_RE.test(effectiveCmd) ||
      BK_VISA_CB_RE.test(effectiveCmd) ||
      BK_VISA_SET_CB_RE.test(effectiveCmd) ||
      BK_PASS_CB_RE.test(effectiveCmd) ||
      BK_PASS_SET_CB_RE.test(effectiveCmd) ||
      BK_HANDOFF_CB_RE.test(effectiveCmd) ||
      BK_HO_SET_CB_RE.test(effectiveCmd) ||
      BK_NOTE_CB_RE.test(effectiveCmd) ||
      isBareStaffBookingRef);

  const isAwaitingDeptNote = Boolean(
    (msg.type === "text" || msg.type === "button") &&
      canUseBookingHub(actor) &&
      sessionDataPre.awaitingDeptInput === "note" &&
      typeof sessionDataPre.activeBookingId === "string" &&
      sessionDataPre.activeBookingId &&
      (session.status !== "expired" ||
        !effectiveCmd.startsWith("/") ||
        /^\/?(cancel|back)$/i.test(effectiveCmd)),
  );

  // Classify before starting a fresh registration or saving anything as a passport.
  const mediaCheck = (msg.type === "image" || msg.type === "document") && msg.mediaBase64;
  const passportRetry = !session.humanTakeover && (msg.type === "text" || msg.type === "button") && effectiveCmd === "/passport_photo";
  const detected = session.humanTakeover || process.env.CHANNEL_PAYMENT_CHECKS === "false" ? null
    : mediaCheck ? await inspectMedia(Buffer.from(mediaCheck, "base64")).catch(() =>
        msg.mediaMimeType === "application/pdf" || mediaCheck.startsWith("JVBERi0") ? {help:true as const} : "unclear" as const)
    : !isBareStaffBookingRef && !isAwaitingDeptNote && msg.type === "text" ? textCheck(effectiveCmd) : null;
  const slip = detected === "unclear" && Number(sessionDataPre.passportRetryUntil) > Date.now() ? null : detected;
  const isIdentityOrMetaCommand = reminder || passportRetry || !!slip ||
    (msg.type === "text" || msg.type === "button") &&
    (LINK_CODE_RE.test(effectiveCmd) ||
      AGENT_CMD_RE.test(effectiveCmd) ||
      MENU_CMD_RE.test(effectiveCmd) ||
      HUMAN_HELP_CMD_RE.test(effectiveCmd) ||
      BOT_RESUME_CMD_RE.test(effectiveCmd) ||
      /^\/?(logout|unlink|whoami|my|recent|track|help)$/i.test(effectiveCmd) ||
      isWalletOrPaymentCommand);

  const wantsNewFromSubmitted =
    !session.humanTakeover &&
    session.status === "pending_review" &&
    !isIdentityOrMetaCommand &&
    !isAwaitingDeptNote &&
    (/^\/?(start|new|single|new registration|register (?:another|1)(?:\s+pilgrim)?)$/i.test(effectiveCmd) ||
      /^\/bulk(?:_custom|\s|$)/i.test(effectiveCmd) ||
      (actor.actorRole === "staff" && (FOR_AGENT_CMD_RE.test(effectiveCmd) || DIRECT_CMD_RE.test(effectiveCmd))) ||
      PKG_DEEPLINK_RE.test(effectiveCmd) ||
      (partySize !== undefined && partySize >= 1 && partySize <= 20) ||
      ((msg.type === "image" || msg.type === "document") && Boolean(msg.mediaBase64)));

  if (wantsNewFromSubmitted) {
    session = await getOrCreateSession(msg.channel, msg.channelUserId, true);
  }

  let resumed = false;
  const firstTurn = !session.lastMessageAt;
  if (!session.humanTakeover && session.status === "expired" && !isIdentityOrMetaCommand && !isAwaitingDeptNote) {
    const command = effectiveCmd.replace(/^\//, "").toLowerCase();
    if (command === "resume" || command === "1") {
      session = await transitionStatus(session.id, "collecting", "user");
      if (!session.passportImageR2Key) {
        session = await mergeCollectedData(session.id, {
          passportExtracted: false,
          manualReview: false,
          confirmed: false,
        });
      }
      resumed = true;
    } else if (command === "restart" || command === "2") {
      await transitionStatus(session.id, "cancelled", "user");
      session = await getOrCreateSession(msg.channel, msg.channelUserId);
      resumed = true;
    } else {
      const recorded = await recordMessage({
        sessionId: session.id,
        direction: "inbound",
        type: msg.type,
        channelMessageId: `${msg.channel}:${msg.channelMessageId}`,
        body: msg.type === "text" || msg.type === "button" ? msg.text : undefined,
      });
      if (recorded.created) {
        session = await persistQuickChoices(session, [
          { key: "1", action: "resume" },
          { key: "2", action: "restart" },
        ]);
      }
      return {
        session,
        deduped: !recorded.created,
        reply: {
          text: "Your registration expired. Resume your details or start again?",
          buttons: [
            { id: "resume", label: "Resume" },
            { id: "restart", label: "Start again" },
          ],
        },
      };
    }
  }

  if (!session.displayName && (msg.displayName || msg.telegramUsername || msg.phone)) {
    const [updated] = await db
      .update(aiRegistrationSessionsTable)
      .set({
        displayName: msg.displayName ?? session.displayName,
        telegramUsername: msg.telegramUsername ?? session.telegramUsername,
        phone: msg.phone ?? session.phone,
        updatedAt: new Date(),
      })
      .where(eq(aiRegistrationSessionsTable.id, session.id))
      .returning();
    session = updated;
  } else if (!session.phone && msg.phone) {
    const [updated] = await db
      .update(aiRegistrationSessionsTable)
      .set({ phone: msg.phone, updatedAt: new Date() })
      .where(eq(aiRegistrationSessionsTable.id, session.id))
      .returning();
    session = updated;
  }

  const { created } = await recordMessage({
    sessionId: session.id,
    direction: "inbound",
    type: msg.type,
    channelMessageId: `${msg.channel}:${msg.channelMessageId}`,
    body: reminder ? effectiveCmd : msg.type === "text" || msg.type === "button" ? msg.text : undefined,
  });
  if (!created) {
    return { session, deduped: true };
  }

  /* ── 0. Human Takeover Gate (keep bot silent while staff chats live) ─────── */

  if (session.humanTakeover) {
    if ((msg.type === "text" || msg.type === "button") && BOT_RESUME_CMD_RE.test(effectiveCmd)) {
      session = await clearSessionAssistance(session.id, { resumeBot: true });
      if (session.status === "expired") {
        await transitionStatus(session.id, "cancelled", "user");
        session = await getOrCreateSession(msg.channel, msg.channelUserId);
      } else if (["approved", "rejected", "cancelled"].includes(session.status)) {
        session = await getOrCreateSession(msg.channel, msg.channelUserId);
      }
      session = await syncActorToSession(session, actor);
      session = await patchTransientSessionData(session, CLEAR_MODAL_FLAGS_PATCH);
      const buttons = menuButtonsForRole(msg.channel, actor, true);
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      return {
        session,
        deduped: false,
        reply: {
          text: "🤖 Automated assistant resumed! How can I help you?",
          buttons,
        },
      };
    }
    if (msg.type === "image" || msg.type === "document") {
      let body = "[Image/media sent]";
      let mediaR2Key: string | undefined;
      let mediaMimeType: string | undefined = msg.mediaMimeType;

      if (msg.mediaBase64 && (await isR2Configured())) {
        try {
          const buffer = Buffer.from(msg.mediaBase64, "base64");
          const mime =
            msg.type === "document"
              ? msg.mediaMimeType || "application/octet-stream"
              : imageMime(buffer);
          const key = `support/ai/${session.channel}/${createHash("sha256").update(msg.channelMessageId).digest("hex")}.image`;
          await uploadToR2(key, buffer, mime);
          body = msg.type === "document" ? "[Document uploaded]" : "[Image uploaded]";
          mediaR2Key = key;
          mediaMimeType = mime;
        } catch (err) {
          logger.warn({ err, sessionId: session.id }, "Failed to upload media during human takeover");
        }
      }

      await db
        .update(aiRegistrationMessagesTable)
        .set({
          body,
          ...(mediaR2Key ? { mediaR2Key } : {}),
          mediaMimeType: mediaMimeType ?? null,
        })
        .where(
          and(
            eq(aiRegistrationMessagesTable.sessionId, session.id),
            eq(
              aiRegistrationMessagesTable.channelMessageId,
              `${msg.channel}:${msg.channelMessageId}`,
            ),
          ),
        );
    }
    const [touched] = await db
      .update(aiRegistrationSessionsTable)
      .set({
        needsAssistance: true,
        lastMessageAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(aiRegistrationSessionsTable.id, session.id))
      .returning();
    return { session: touched ?? session, deduped: false };
  }

  // Keep linked Staff/Agent metadata attached to active collecting sessions
  session = await syncActorToSession(session, actor);

  if (resumed) {
    const built = await buildReplyWithChoices(session, actor);
    session = await persistQuickChoices(session, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
    return { session, deduped: false, reply: built.reply };
  }

  if (reminder) {
    return { session, deduped: false, reply: { text: effectiveCmd.toLowerCase() === "/resume_reminders"
      ? "Payment reminders resumed for this chat."
      : effectiveCmd.toLowerCase() === "stop"
      ? "Broadcasts and booking reminders are paused. Send /resume_reminders to resume booking updates only."
      : "Booking reminders paused for this chat. Send /resume_reminders to turn them back on." } };
  }
  const trimmedCmd = effectiveCmd;

  if (passportRetry) {
    session = await patchTransientSessionData(session,{passportRetryUntil:Date.now()+300_000});
    return {session,deduped:false,reply:{text:"Please resend your passport photo within five minutes. Send /human if you need help."}};
  }
  if (mediaCheck && sessionDataPre.passportRetryUntil) {
    session = await patchTransientSessionData(session,{passportRetryUntil:undefined});
  }
  if (slip === "unclear") {
    return {session,deduped:false,reply:{text:"I couldn’t read that image. For a payment, send your booking or transaction reference. For a passport, send /passport_photo and upload it again. Send /human for staff help."}};
  }
  if (slip) {
    const text = await checkPayment(slip, actor, msg);
    return {session, deduped:false, reply:{text}};
  }

  /* ── 1. Identity & Deep-Link Commands (ALWAYS checked before step answers!) ── */

  if (msg.type === "text" || msg.type === "button") {
    // 1a0. Human handoff request (/human, /support, /help_human, "talk to human", "speak to staff", "need human help")
    if (HUMAN_HELP_CMD_RE.test(trimmedCmd)) {
      session = await patchTransientSessionData(session, CLEAR_MODAL_FLAGS_PATCH);
      const paymentReview = trimmedCmd.toLowerCase() === "/payment_help";
      const reason = paymentReview ? "payment_review" :
        trimmedCmd.toLowerCase() === "/booking_help" ? "booking_help" : "user_requested_human";
      session = await flagSessionAssistance(session.id, reason, {
        humanTakeover: true,
      });
      const displayLabel =
        actor.profileName ||
        session.displayName ||
        msg.displayName ||
        session.phone ||
        session.channelUserId;
      await notifyAssistanceStaff(session, displayLabel);
      if (paymentReview) return {session, deduped:false, reply:{
        text:"A staff member has been notified. Send your booking reference here for review. Please don’t pay again or share a PIN, password or card details. Send /bot to resume automated help. Your payment check will stay open.",
      }};
      return {
        session,
        deduped: false,
        reply: {
          text: "🙋 A FlyRaudah team member has been notified and will reply right here shortly.\n\nSend /bot anytime to return to the automated assistant.",
        },
      };
    }

    // 1a1. /bot or /resume_bot (when bot is already active)
    if (BOT_RESUME_CMD_RE.test(trimmedCmd)) {
      session = await clearSessionAssistance(session.id, { resumeBot: true });
      if (session.status === "expired") {
        await transitionStatus(session.id, "cancelled", "user");
        session = await getOrCreateSession(msg.channel, msg.channelUserId);
        session = await syncActorToSession(session, actor);
      } else if (["approved", "rejected", "cancelled"].includes(session.status)) {
        session = await getOrCreateSession(msg.channel, msg.channelUserId);
        session = await syncActorToSession(session, actor);
      }
      session = await patchTransientSessionData(session, CLEAR_MODAL_FLAGS_PATCH);
      const buttons = menuButtonsForRole(msg.channel, actor, true);
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      return {
        session,
        deduped: false,
        reply: {
          text: "🤖 Automated assistant resumed! How can I help you?",
          buttons,
        },
      };
    }

    // 1a2. /menu — clean role menu without discarding any active draft
    if (MENU_CMD_RE.test(trimmedCmd)) {
      session = await patchTransientSessionData(session, CLEAR_MODAL_FLAGS_PATCH);
      const buttons = menuButtonsForRole(msg.channel, actor, true);
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      const curData = (session.collectedData as Record<string, unknown>) || {};
      const draftHint = hasStartedDraft(session)
        ? `Active draft in progress${curData.fullName ? ` (${curData.fullName})` : ""}. Send /status to resume it or /cancel to start fresh.`
        : actor.actorRole === "staff"
          ? "Send a passport photo to register, /booking <REF> or /find <name> to open any booking, or pick an option below."
          : "Send a passport photo (or full name) to begin, or choose an option below.";
      return {
        session,
        deduped: false,
        reply: {
          text: [
            roleGreetingTitle(actor),
            "",
            draftHint,
            "",
            "Send /help for all commands or /human to talk to our team.",
          ].join("\n"),
          buttons,
        },
      };
    }

    // 1a. Portal Link Code (LINK-XXXXXX, /start LINK-XXXXXX, /link LINK-XXXXXX)
    const linkMatch = trimmedCmd.match(LINK_CODE_RE);
    if (linkMatch) {
      const code = linkMatch[1];
      const prevActor = actor;
      const displayLabel = msg.displayName || msg.telegramUsername || msg.phone || undefined;
      const redeemed = await redeemLinkCode(msg.channel, msg.channelUserId, code, displayLabel);
      if (!redeemed.ok) {
        session = await patchTransientSessionData(session, CLEAR_MODAL_FLAGS_PATCH);
        const buttons = menuButtonsForRole(msg.channel, actor, false);
        session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
        return {
          session,
          deduped: false,
          reply: { text: redeemed.error, buttons },
        };
      }
      actor = redeemed.actor;
      const identityChanged =
        prevActor.profileId !== actor.profileId ||
        prevActor.actorRole !== actor.actorRole ||
        prevActor.agentId !== actor.agentId;
      if (identityChanged || session.status === "expired") {
        session = await resetSessionsOnIdentitySwitch(
          session,
          msg.channel,
          msg.channelUserId,
          actor,
          "link",
        );
      } else {
        session = await syncActorToSession(session, actor);
        session = await patchTransientSessionData(session, CLEAR_MODAL_FLAGS_PATCH);
      }
      const reply = buildLinkedGreetingReply(msg.channel, actor);
      session = await persistQuickChoices(session, quickChoicesFromButtons(reply.buttons));
      return { session, deduped: false, reply };
    }

    // 1b. Agent Code linking (/agent or /agent CODE)
    const agentMatch = trimmedCmd.match(AGENT_CMD_RE);
    if (agentMatch) {
      const agentCode = agentMatch[1];
      if (!agentCode) {
        session = await patchTransientSessionData(session, CLEAR_MODAL_FLAGS_PATCH);
        session = await persistQuickChoices(session, undefined);
        return {
          session,
          deduped: false,
          reply: {
            text: [
              "Connect Your Travel Agent Account",
              "",
              "• On WhatsApp (from your registered agent phone): send /agent YOUR_CODE",
              "• On Telegram or any phone: open your Agent Portal and tap 'Connect WhatsApp / Telegram' to get a 1-tap Link Code.",
            ].join("\n"),
          },
        };
      }
      const prevActor = actor;
      const displayLabel = msg.displayName || msg.telegramUsername || msg.phone || undefined;
      const linked = await linkByAgentCode(
        msg.channel,
        msg.channelUserId,
        agentCode,
        msg.phone || session.phone || undefined,
        displayLabel,
      );
      if (!linked.ok) {
        session = await patchTransientSessionData(session, CLEAR_MODAL_FLAGS_PATCH);
        session = await persistQuickChoices(session, undefined);
        return {
          session,
          deduped: false,
          reply: { text: linked.error },
        };
      }
      actor = linked.actor;
      const identityChanged =
        prevActor.profileId !== actor.profileId ||
        prevActor.actorRole !== actor.actorRole ||
        prevActor.agentId !== actor.agentId;
      if (identityChanged || session.status === "expired") {
        session = await resetSessionsOnIdentitySwitch(
          session,
          msg.channel,
          msg.channelUserId,
          actor,
          "agent_link",
        );
      } else {
        session = await syncActorToSession(session, actor);
        session = await patchTransientSessionData(session, CLEAR_MODAL_FLAGS_PATCH);
      }
      const reply = buildLinkedGreetingReply(msg.channel, actor);
      session = await persistQuickChoices(session, quickChoicesFromButtons(reply.buttons));
      return { session, deduped: false, reply };
    }

    // 1c. /logout or /unlink
    if (/^\/?(logout|unlink)$/i.test(trimmedCmd)) {
      const prevActor = actor;
      const removed = await unlinkChannel(msg.channel, msg.channelUserId);
      actor = { isLinked: false, actorRole: "user", canDirectBook: false, canChargeApprovedWallet: false };
      if (
        removed ||
        prevActor.isLinked ||
        prevActor.profileId !== actor.profileId ||
        prevActor.actorRole !== actor.actorRole ||
        session.status === "collecting" ||
        session.status === "expired"
      ) {
        session = await resetSessionsOnIdentitySwitch(
          session,
          msg.channel,
          msg.channelUserId,
          actor,
          "unlink",
        );
      } else {
        session = await patchTransientSessionData(session, CLEAR_MODAL_FLAGS_PATCH);
        session = await syncActorToSession(session, actor);
      }
      const buttons = menuButtonsForRole(msg.channel, actor, false);
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      return {
        session,
        deduped: false,
        reply: {
          text: removed
            ? `Disconnected! Your ${msg.channel === "whatsapp" ? "WhatsApp" : "Telegram"} chat is back in normal Pilgrim mode.`
            : "This chat is not currently linked to a Staff or Agent account.",
          buttons,
        },
      };
    }

    // 1d. /whoami
    if (/^\/?whoami$/i.test(trimmedCmd)) {
      session = await patchTransientSessionData(session, CLEAR_MODAL_FLAGS_PATCH);
      session = await persistQuickChoices(session, undefined);
      const lines = !actor.isLinked
        ? [
            "Account Status: Normal Pilgrim Mode (not linked)",
            "",
            "Staff & Travel Agents can connect via their portal's 1-tap 'Connect WhatsApp / Telegram' button (or /agent YOUR_CODE on WhatsApp).",
          ]
        : actor.actorRole === "staff"
          ? [
              "Connected Account",
              `• Role: Staff (${actor.profileRole || "staff"})`,
              `• Name: ${actor.profileName || "—"}`,
              `• Direct Booking: ${actor.canDirectBook ? "Enabled ⚡" : "Review queue only"}`,
              `• Agent Wallet Approvals: ${actor.canChargeApprovedWallet ? "Enabled 🏦" : "Paystack links only"}`,
              "",
              "Send /unlink anytime to disconnect.",
            ]
          : actor.actorRole === "agent"
            ? [
                "Connected Account",
                "• Role: Travel Agent",
                `• Name: ${actor.profileName || "—"}`,
                `• Agency: ${actor.agentName || "—"}${actor.agentCode ? ` (${actor.agentCode})` : ""}`,
                "• Attribution: All clients you register link automatically to your agency & commission.",
                "",
                "Send /unlink anytime to disconnect.",
              ]
            : [
                "Connected Account",
                "• Role: Pilgrim",
                `• Name: ${actor.profileName || "—"}`,
                "",
                "Send /unlink anytime to disconnect.",
              ];
      return { session, deduped: false, reply: { text: lines.join("\n") } };
    }

    // 1e. /my or /recent
    if (/^\/?(my|recent|track)$/i.test(trimmedCmd)) {
      session = await patchTransientSessionData(session, {
        activeBookingAction: undefined,
        awaitingDeptInput: undefined,
        awaitingSpecialRequest: undefined,
        awaitingBulkCount: undefined,
        awaitingAgentSelect: undefined,
        awaitingFlightDate: undefined,
        flightDatePage: undefined,
        flightDateMenu: undefined,
      });
      const items = await getRecentActorSubmissions(actor, msg.channel, msg.channelUserId, 5);
      const buttons = menuButtonsForRole(msg.channel, actor, false);
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      if (!items.length) {
        return {
          session,
          deduped: false,
          reply: {
            text: "You don't have any submitted registrations yet. Send a passport photo or choose an option below to get started!",
            buttons,
          },
        };
      }
      const statusLabel = (item: (typeof items)[number]) => {
        if (item.status === "approved") {
          return item.bookingReference ? `Approved · ${item.bookingReference}` : "Approved";
        }
        if (item.status === "rejected") {
          return item.rejectionReason
            ? `Rejected (${item.rejectionReason.slice(0, 60)})`
            : "Rejected";
        }
        return "Pending Review";
      };
      const lines = [
        "Your Recent Registrations:",
        "",
        ...items.map((item, idx) => `${idx + 1}. ${item.fullName} — ${statusLabel(item)}${item.progress ? "\n" + item.progress + "\n" : ""}`),
      ];
      return {
        session,
        deduped: false,
        reply: { text: lines.join("\n"), buttons },
      };
    }

    // 1f. /help
    if (/^\/?help$/i.test(trimmedCmd)) {
      session = await patchTransientSessionData(session, {
        activeBookingAction: undefined,
        awaitingDeptInput: undefined,
        awaitingSpecialRequest: undefined,
        awaitingBulkCount: undefined,
        awaitingAgentSelect: undefined,
        awaitingFlightDate: undefined,
        flightDatePage: undefined,
        flightDateMenu: undefined,
      });
      const buttons =
        session.status === "pending_review"
          ? menuButtonsForRole(msg.channel, actor, true)
          : session.channel === "whatsapp"
            ? [
                { id: "/single", label: "1 Pilgrim (Single)" },
                { id: "/bulk", label: "Group (2-20/Custom)" },
                { id: "/status", label: "Check progress" },
              ]
            : [
                { id: "/single", label: "👤 1 Pilgrim (Single)" },
                { id: "/bulk", label: "👥 Register a Group (2–20 / Custom)" },
                { id: "/status", label: "Check my progress" },
                { id: "/ask", label: "💬 Ask about FlyRaudah" },
              ];
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      return {
        session,
        deduped: false,
        reply: { text: buildHelpGuideText(actor, msg.channel), buttons },
      };
    }

    // 1g. Package deep-link (/start pkg_<id> or register pkg_<id>)
    const pkgDeepLink = trimmedCmd.match(PKG_DEEPLINK_RE);
    if (pkgDeepLink && session.status === "collecting") {
      const requestedPkgId = pkgDeepLink[1];
      const pkg = (await availablePackages(requestedPlaces(sessionDataPre))).find((p) => p.id === requestedPkgId);
      if (!pkg) {
        const built = await buildReplyWithChoices(session, actor, true);
        session = await persistQuickChoices(session, built.quickChoices);
        return {
          session,
          deduped: false,
          reply: {
            text: `That package is no longer available or is currently full.\n\n${built.reply?.text || "Choose an option below to register:"}`,
            buttons: built.reply?.buttons,
            suppressButtonMenu: built.reply?.suppressButtonMenu,
          },
        };
      }
      const curData = (session.collectedData as Record<string, unknown>) || {};
      const prunedAddons = await pruneAddonsForPackage(curData.specialRequestAddonIds, pkg.id);
      const alreadyHasPhone = typeof curData.phone === "string" && Boolean(curData.phone.trim());
      const deepFlightPatch = alreadyHasPhone || curData.umrahPartySize ? (await resolvePackageDatePatch(pkg.id, requestedPlaces(curData))).patch : {
        packageDateId: undefined, departureCity: undefined, packageDateSkipped: undefined,
        awaitingFlightDate: undefined, flightDatePage: undefined, flightDateMenu: undefined,
      };
      session = await mergeCollectedData(session.id, {
        packageId: pkg.id,
        specialRequestAddonIds: prunedAddons,
        awaitingBulkCount: undefined,
        awaitingAgentSelect: undefined,
        awaitingSpecialRequest: undefined,
        agentSearchQuery: undefined,
        agentPage: undefined,
        packagePage: undefined,
        quickChoices: undefined,
        lastFeedback: undefined,
        ...deepFlightPatch,
      });
      const built = await buildReplyWithChoices(session, actor);
      session = await persistQuickChoices(session, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
      return {
        session,
        deduped: false,
        reply: {
          text: `Selected Package: ${pkg.name} (${formatNaira(pkg.price)})\n\n${built.reply?.text || "Send a clear photo of the passport data page or type the pilgrim's full name."}`,
          buttons: built.reply?.buttons,
          schedulePreview: built.reply?.schedulePreview,
          scheduleAirline: built.reply?.scheduleAirline,
          suppressButtonMenu: built.reply?.suppressButtonMenu,
        },
      };
    }

    // 1h. Staff or Linked Agent Paystack payment link action (pay_paystack:<bookingId>, agent_pay_paystack:<bookingId>, or /pay_link <REF>)
    const payPaystackMatch = trimmedCmd.match(PAY_PAYSTACK_CB_RE);
    const agentPayPaystackMatch = trimmedCmd.match(AGENT_PAY_PAYSTACK_CB_RE);
    const payLinkCmdMatch = trimmedCmd.match(PAY_LINK_CMD_RE);
    if (payPaystackMatch || agentPayPaystackMatch || payLinkCmdMatch) {
      return handleStaffPaystackAction(
        session,
        actor,
        payPaystackMatch?.[1] ?? agentPayPaystackMatch?.[1] ?? payLinkCmdMatch?.[1],
        msg.channelMessageId,
      );
    }

    // 1h2. Linked Agent direct self-wallet payment (agent_pay_wallet:<bookingId> or /pay_my_wallet <REF>)
    const agentPayWalletMatch = trimmedCmd.match(AGENT_PAY_WALLET_CB_RE);
    const payMyWalletCmdMatch = trimmedCmd.match(PAY_MY_WALLET_CMD_RE);
    if (agentPayWalletMatch || payMyWalletCmdMatch) {
      return handleAgentSelfWalletPaymentAction(
        session,
        actor,
        agentPayWalletMatch?.[1] ?? payMyWalletCmdMatch?.[1],
        msg.channelMessageId,
      );
    }

    // 1i. Staff Request Agent Wallet Approval (req_wallet:<bookingId> or /request_wallet <REF>)
    const reqWalletMatch = trimmedCmd.match(REQ_WALLET_CB_RE);
    const reqWalletCmdMatch = trimmedCmd.match(REQ_WALLET_CMD_RE);
    if (reqWalletMatch || reqWalletCmdMatch) {
      return handleStaffRequestWalletAction(
        session,
        actor,
        reqWalletMatch?.[1] ?? reqWalletCmdMatch?.[1],
      );
    }

    // 1j. Agent Approve Wallet Booking (wa_app:<bookingId>:<snap16> or /approve_wallet <REF> [15m|1h|6h|24h])
    const waAppMatch = trimmedCmd.match(WA_APP_CB_RE);
    const approveWalletMatch = trimmedCmd.match(APPROVE_WALLET_CMD_RE);
    if (waAppMatch || approveWalletMatch) {
      return handleAgentApproveWalletAction(
        session,
        actor,
        waAppMatch?.[1] ?? approveWalletMatch?.[1],
        approveWalletMatch?.[2],
        waAppMatch?.[2],
        Boolean(waAppMatch),
      );
    }

    // 1k. Agent Decline Wallet Booking (wa_dec:<bookingId> or /decline_wallet <REF>)
    const waDecMatch = trimmedCmd.match(WA_DEC_CB_RE);
    const declineWalletMatch = trimmedCmd.match(DECLINE_WALLET_CMD_RE);
    if (waDecMatch || declineWalletMatch) {
      return handleAgentDeclineWalletAction(
        session,
        actor,
        waDecMatch?.[1] ?? declineWalletMatch?.[1],
      );
    }

    // 1l. Agent Revoke Wallet Approval (/revoke_wallet <REF>)
    const revokeWalletMatch = trimmedCmd.match(REVOKE_WALLET_CMD_RE);
    if (revokeWalletMatch) {
      return handleAgentRevokeWalletAction(session, actor, revokeWalletMatch[1]);
    }

    // 1m. Staff Charge Approved Agent Wallet (pay_wal:<approvalId> or /pay_wallet <REF>)
    const payWalMatch = trimmedCmd.match(PAY_WAL_CB_RE);
    const payWalletCmdMatch = trimmedCmd.match(PAY_WALLET_CMD_RE);
    if (payWalMatch || payWalletCmdMatch) {
      return handleStaffChargeWalletAction(
        session,
        actor,
        payWalMatch ? payWalMatch[1] : payWalletCmdMatch?.[1],
        Boolean(payWalMatch),
      );
    }

    // 1n. List Wallet Approvals (/approvals — for BOTH linked Agents and authorized Staff)
    if (APPROVALS_CMD_RE.test(trimmedCmd)) {
      return handleListWalletApprovalsAction(session, actor);
    }

    // 1o. Staff Cross-Department Booking Hub: /booking <REF>, bare RDH-..., or bk_open:<bookingId>
    const bookingCmdMatch = trimmedCmd.match(BOOKING_CMD_RE);
    const bkOpenMatch = trimmedCmd.match(BK_OPEN_CB_RE);
    const bareBookingRefMatch = isBareStaffBookingRef ? trimmedCmd.match(BARE_BOOKING_REF_RE) : null;
    if (bookingCmdMatch || bkOpenMatch || bareBookingRefMatch) {
      return handleStaffOpenBookingAction(
        session,
        actor,
        bkOpenMatch?.[1] ?? bookingCmdMatch?.[1] ?? bareBookingRefMatch?.[1],
      );
    }

    // 1p. Staff Booking Search: /find <name|reference|REF>
    const findMatch = trimmedCmd.match(FIND_CMD_RE);
    if (findMatch) {
      return handleStaffFindBookingsAction(session, actor, findMatch[1]);
    }

    // 1q. Staff Visa Update: /visa <REF> <status> [visaNumber] [notes...] | bk_visa:<id> | bk_visa_set:<id>:<status>
    const bkVisaSetMatch = trimmedCmd.match(BK_VISA_SET_CB_RE);
    if (bkVisaSetMatch) {
      return handleStaffVisaSetAction(session, actor, bkVisaSetMatch[1], bkVisaSetMatch[2]);
    }
    const bkVisaMatch = trimmedCmd.match(BK_VISA_CB_RE);
    if (bkVisaMatch) {
      return handleStaffVisaPickerAction(session, actor, bkVisaMatch[1]);
    }
    const visaCmdMatch = trimmedCmd.match(VISA_CMD_RE);
    if (visaCmdMatch) {
      return handleStaffVisaCommandAction(session, actor, visaCmdMatch[1]);
    }

    // 1r. Staff Passport Update: /passport <REF> <status> [notes...] | bk_pass:<id> | bk_pass_set:<id>:<status>
    const bkPassSetMatch = trimmedCmd.match(BK_PASS_SET_CB_RE);
    if (bkPassSetMatch) {
      return handleStaffPassportSetAction(session, actor, bkPassSetMatch[1], bkPassSetMatch[2]);
    }
    const bkPassMatch = trimmedCmd.match(BK_PASS_CB_RE);
    if (bkPassMatch) {
      return handleStaffPassportPickerAction(session, actor, bkPassMatch[1]);
    }
    const passportCmdMatch = trimmedCmd.match(PASSPORT_CMD_RE);
    if (passportCmdMatch) {
      return handleStaffPassportCommandAction(session, actor, passportCmdMatch[1]);
    }

    // 1s. Staff Department Handoff: /handoff <REF> <dept> [note...] | bk_handoff:<id> | bk_ho_set:<id>:<dept>
    const bkHoSetMatch = trimmedCmd.match(BK_HO_SET_CB_RE);
    if (bkHoSetMatch) {
      return handleStaffHandoffSetAction(session, actor, bkHoSetMatch[1], bkHoSetMatch[2]);
    }
    const bkHandoffMatch = trimmedCmd.match(BK_HANDOFF_CB_RE);
    if (bkHandoffMatch) {
      return handleStaffHandoffPickerAction(session, actor, bkHandoffMatch[1]);
    }
    const handoffCmdMatch = trimmedCmd.match(HANDOFF_CMD_RE);
    if (handoffCmdMatch) {
      return handleStaffHandoffCommandAction(session, actor, handoffCmdMatch[1]);
    }

    // 1t. Staff Department Note: /note <REF> <note text> | bk_note:<id>
    const bkNoteMatch = trimmedCmd.match(BK_NOTE_CB_RE);
    if (bkNoteMatch) {
      return handleStaffNotePromptAction(session, actor, bkNoteMatch[1]);
    }
    const noteCmdMatch = trimmedCmd.match(NOTE_CMD_RE);
    if (noteCmdMatch) {
      return handleStaffNoteCommandAction(session, actor, noteCmdMatch[1]);
    }
  }

  /* ── 1u. Staff Awaiting Department Note Input Capture ─────────────────────── */

  if (
    (msg.type === "text" || msg.type === "button") &&
    trimmedCmd &&
    canUseBookingHub(actor)
  ) {
    const preNoteData = (session.collectedData as Record<string, unknown>) || {};
    if (
      preNoteData.awaitingDeptInput === "note" &&
      typeof preNoteData.activeBookingId === "string" &&
      preNoteData.activeBookingId
    ) {
      if (/^\/?(cancel|back)$/i.test(trimmedCmd)) {
        const cleared = await patchTransientSessionData(session, {
          activeBookingAction: undefined,
          awaitingDeptInput: undefined,
        });
        return {
          session: cleared,
          deduped: false,
          reply: {
            text: "Department note cancelled. Your registration session was not affected.",
          },
        };
      }
      if (!trimmedCmd.startsWith("/")) {
        return handleStaffNoteTextCapture(session, actor, preNoteData.activeBookingId, trimmedCmd);
      }
    }
  }

  /* ── 2. Status & Pending-Review Handling ─────────────────────────────────── */

  if (/^\/?status$/i.test(trimmedCmd)) {
    session = await patchTransientSessionData(session, {
      activeBookingId: undefined,
      activeBookingAction: undefined,
      awaitingDeptInput: undefined,
      awaitingSpecialRequest: undefined,
      awaitingBulkCount: undefined,
      awaitingAgentSelect: undefined,
    });
    const d = (session.collectedData as Record<string, any>) || {};
    const selectedPkg = d.packageId
      ? d.packageId === "staff_assign"
        ? "Let staff choose"
        : (await availablePackages()).find((p) => p.id === d.packageId)?.name || String(d.packageId)
      : "Not selected yet";
    const statusSpecial = await getEligibleSpecialAddons(typeof d.packageId === "string" ? d.packageId : null);
    const statusSelectedIds = sanitizeAddonIdsForPackage(d.specialRequestAddonIds, statusSpecial.addons);
    const statusResolved = resolveSelectedSpecialRequests(
      statusSpecial.addons,
      statusSelectedIds,
      statusSpecial.pkg?.name,
    );
    const statusSpecialNote = typeof d.specialRequests === "string" ? d.specialRequests.trim() : "";
    const statusLines = [
      "Current Registration Progress:",
      `• Status: ${session.status.replace(/_/g, " ")}`,
      `• Full Name: ${d.fullName || "Not set yet"}`,
      `• Phone: ${d.phone || "Not set yet"}`,
      `• Package: ${selectedPkg}`,
      ...(statusResolved.addons.length
        ? [`• Special Upgrades: ${statusResolved.addons.map((a) => formatAddonLabel(a)).join(", ")}`]
        : []),
      ...(statusSpecialNote ? [`• Special Note: ${statusSpecialNote}`] : []),
      ...(d.agentId
        ? [`• Agency: ${agentLabel(String(d.agentName || d.agentId), typeof d.agentCode === "string" ? d.agentCode : undefined)}`]
        : []),
      `• Passport Photo: ${session.passportImageR2Key ? "Uploaded" : "Not uploaded yet"}`,
      `• Passport No.: ${d.passportNumber ? maskedPassport(d.passportNumber) : "Pending OCR / review"}`,
    ];
    const built = await buildReplyWithChoices(session, actor);
    session = await persistQuickChoices(session, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
    return {
      session,
      deduped: false,
      reply: {
        text: `${statusLines.join("\n")}\n\nNext: ${built.reply?.text || "Continue below."}`,
        buttons: built.reply?.buttons,
        suppressButtonMenu: built.reply?.suppressButtonMenu,
      },
    };
  }

  if (session.status === "pending_review") {
    if (
      (msg.type === "text" || msg.type === "button") &&
      isCompanyQuestion(trimmedCmd, session.currentStep, session.status)
    ) {
      const answer = await answerCompanyQuestion(trimmedCmd);
      const buttons = [
        { id: "/new", label: "Register another pilgrim" },
        { id: "/bulk", label: "Register a group (2–20)" },
      ];
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      return {
        session,
        deduped: false,
        reply: { text: answer, buttons },
      };
    }
    const built = await buildReplyWithChoices(session, actor);
    session = await persistQuickChoices(session, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
    return { session, deduped: false, reply: built.reply };
  }

  const activeData = (session.collectedData as Record<string, any>) || {};
  const hasStartedCurrent = hasStartedDraft(session);

  if (partySize !== undefined && session.status === "collecting") {
    if (partySize < 1 || partySize > 20) {
      return { session, deduped: false, reply: { text: "Please choose 1–20 pilgrims, e.g. “Umrah for two”. For a larger group send /human." } };
    }
    const inProgress = hasStartedCurrent || activeData.packageId;
    if (!inProgress) {
      session = await mergeCollectedData(session.id, {
        ...CLEAR_MODAL_FLAGS_PATCH,
        umrahPartySize: partySize,
        ...(partySize > 1 ? { bulkId: randomUUID(), bulkSize: partySize, bulkIndex: 1 } : {}),
        packagePage: 0,
        quickChoices: undefined,
      });
    }
    const built = await buildReplyWithChoices(session, actor);
    session = await persistQuickChoices(session, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
    const notice = inProgress && activeData.umrahPartySize !== partySize
      ? "You already have a registration in progress. Continue below or send /cancel to start over.\n\n" : "";
    return { session, deduped: false, reply: { ...built.reply, text: notice + (built.reply?.text ?? "Send /status to continue.") } };
  }

  /* ── 3. Flow Control & Staff Agent Selection Commands ────────────────────── */

  if (msg.type === "text" || msg.type === "button") {
    // 3a. Staff /for_agent [code-or-name], "agent: <code-or-name>", "edit agent"
    const forAgentMatch = trimmedCmd.match(FOR_AGENT_CMD_RE);
    const editAgentMatch = trimmedCmd.match(EDIT_AGENT_CMD_RE);
    const inlineAgentMatch = trimmedCmd.match(INLINE_AGENT_CMD_RE);
    if (forAgentMatch || editAgentMatch || inlineAgentMatch) {
      if (actor.actorRole !== "staff" || !actor.profileId) {
        return {
          session,
          deduped: false,
          reply: {
            text: "Only linked Staff members can register on behalf of a Travel Agent. Travel Agents can link their account via Agent Portal → Connect WhatsApp / Telegram (or /agent YOUR_CODE on WhatsApp).",
          },
        };
      }
      if (!actor.canDirectBook) {
        return {
          session,
          deduped: false,
          reply: {
            text: "You need Register Pilgrim or AI Registrations permission to register on behalf of a Travel Agent.",
          },
        };
      }
      const queryArg = (forAgentMatch?.[1] ?? inlineAgentMatch?.[1] ?? "").trim();
      if (queryArg) {
        const found = await findActiveAgentByQuery(queryArg, actor.profileId);
        if (found.match) {
          return applySelectedAgent(session, actor, found.match);
        }
        if (found.matches.length > 1) {
          return renderAgentShortlist(session, actor, found.matches, queryArg);
        }
        return renderAgentNoMatch(session, queryArg);
      }
      return renderAgentPicker(session, actor, { page: 0 });
    }

    // 3b. Staff /direct — switch back to Direct Pilgrim mode
    if (DIRECT_CMD_RE.test(trimmedCmd)) {
      if (actor.actorRole !== "staff" || !actor.profileId || !actor.canDirectBook) {
        return {
          session,
          deduped: false,
          reply: {
            text: "Only linked Staff members with registration permissions can toggle between Travel Agent and Direct Pilgrim mode.",
          },
        };
      }
      return handleSwitchToDirect(session, actor);
    }

    // 3c. Staff Agent Selection callbacks (select_agent:<id>, agent_next, agent_prev)
    const selectAgentMatch = trimmedCmd.match(SELECT_AGENT_CB_RE);
    if (selectAgentMatch) {
      if (actor.actorRole !== "staff" || !actor.profileId || !actor.canDirectBook) {
        return {
          session,
          deduped: false,
          reply: {
            text: "You need Register Pilgrim or AI Registrations permission to select a Travel Agent.",
          },
        };
      }
      const requestedAgentId = selectAgentMatch[1];
      const [agentRow] = await db
        .select({
          id: agentsTable.id,
          userId: agentsTable.userId,
          businessName: agentsTable.businessName,
          companyName: agentsTable.companyName,
          agentCode: agentsTable.agentCode,
        })
        .from(agentsTable)
        .innerJoin(profilesTable, eq(agentsTable.userId, profilesTable.id))
        .where(
          and(
            eq(agentsTable.id, requestedAgentId),
            eq(agentsTable.status, "active"),
            eq(profilesTable.accountStatus, "active"),
            eq(profilesTable.role, "agent"),
            ne(agentsTable.userId, actor.profileId),
          ),
        )
        .limit(1);
      if (!agentRow) {
        return renderAgentPicker(session, actor, {
          page: Number(activeData.agentPage) || 0,
          query: typeof activeData.agentSearchQuery === "string" ? activeData.agentSearchQuery : undefined,
          notice: "That Travel Agent is no longer active. Please pick another from the list below:",
        });
      }
      return applySelectedAgent(session, actor, agentRow);
    }

    if (/^agent_next$/i.test(trimmedCmd) && actor.actorRole === "staff" && actor.canDirectBook && activeData.awaitingAgentSelect) {
      const curPage = Number.isInteger(Number(activeData.agentPage)) ? Number(activeData.agentPage) : 0;
      return renderAgentPicker(session, actor, {
        page: curPage + 1,
        query: typeof activeData.agentSearchQuery === "string" ? activeData.agentSearchQuery : undefined,
      });
    }

    if (/^agent_prev$/i.test(trimmedCmd) && actor.actorRole === "staff" && actor.canDirectBook && activeData.awaitingAgentSelect) {
      const curPage = Number.isInteger(Number(activeData.agentPage)) ? Number(activeData.agentPage) : 0;
      return renderAgentPicker(session, actor, {
        page: Math.max(0, curPage - 1),
        query: typeof activeData.agentSearchQuery === "string" ? activeData.agentSearchQuery : undefined,
      });
    }

    // 3d. Optional Special Requests & Upgrades (works anytime during collecting without adding a 5th step!)
    if (SPECIAL_REQ_OPEN_RE.test(trimmedCmd)) {
      return renderSpecialRequestPicker(session, actor);
    }
    // 3e. Flight Schedule Selection / Edit ("edit flight", "edit date", "/flight", "/date", or Telegram callbacks)
    if (FLIGHT_DATE_OPEN_RE.test(trimmedCmd)) {
      return renderFlightDatePicker(session, actor);
    }
    if (
      FD_PICK_CB_RE.test(trimmedCmd) ||
      /^fd_(?:next|prev|staff)$/i.test(trimmedCmd)
    ) {
      if (!activeData.awaitingFlightDate) {
        return {
          session,
          deduped: false,
          reply: { text: "That flight schedule list is closed. Send 'edit flight' to see current departures." },
        };
      }
      return handleFlightDateInput(session, trimmedCmd, actor);
    }
    if (
      SR_TOGGLE_CB_RE.test(trimmedCmd) ||
      /^sr_clear$/i.test(trimmedCmd) ||
      /^sr_done$/i.test(trimmedCmd)
    ) {
      if (!activeData.awaitingSpecialRequest) {
        return { session, deduped: false, reply: { text: "That menu is closed. Send /special to review the current options." } };
      }
      return handleSpecialRequestInput(session, trimmedCmd, actor);
    }
    const inlineSpecialMatch = trimmedCmd.match(INLINE_SPECIAL_NOTE_RE);
    if (inlineSpecialMatch) {
      const rawNote = inlineSpecialMatch[1].trim();
      const clearing = /^(?:none|clear|remove|no|n\/a|-)$/i.test(rawNote);
      if (!clearing && rawNote.length > 2000) {
        return {
          session,
          deduped: false,
          reply: {
            text: "Special request notes must be 2,000 characters or less. Please shorten your note and try again.",
          },
        };
      }
      const updated = await mergeCollectedData(session.id, {
        specialRequests: clearing ? undefined : rawNote,
        awaitingSpecialRequest: undefined,
        confirmed: false,
        quickChoices: undefined,
        lastFeedback: clearing
          ? "🧹 Cleared special request note."
          : `✅ Special request note saved: "${rawNote}"`,
      });
      const built = await buildReplyWithChoices(updated, actor);
      const saved = await persistQuickChoices(updated, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
      return { session: saved, deduped: false, reply: built.reply };
    }
  }

  if (/^\/?(single|1\s*pilgrim|1\s*client)$/i.test(trimmedCmd)) {
    if (activeData.bulkId && (activeData.fullName || session.passportImageR2Key || Number(activeData.bulkIndex) > 1)) {
      const buttons = [{ id: "/cancel", label: "Cancel & restart" }];
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      return {
        session,
        deduped: false,
        reply: {
          text: "You already have a group registration in progress. Finish this pilgrim or tap Cancel below to switch to single registration.",
          buttons,
        },
      };
    }
    if (!activeData.bulkId && hasStartedCurrent) {
      const built = await buildReplyWithChoices(session, actor);
      const existingButtons = built.reply?.buttons || [];
      const alreadyHasCancel = existingButtons.some((b) => b.id === "/cancel");
      const canAppendCancelButton =
        !alreadyHasCancel &&
        !built.reply?.suppressButtonMenu &&
        (session.channel !== "whatsapp" || existingButtons.length < 3);

      const buttons = canAppendCancelButton
        ? [
            ...existingButtons,
            { id: "/cancel", label: session.channel === "whatsapp" ? "Cancel" : "Cancel & start fresh" },
          ]
        : existingButtons.length
          ? existingButtons
          : undefined;
      const choices = canAppendCancelButton
        ? quickChoicesFromButtons(buttons)
        : built.quickChoices;
      const cancelHint =
        !alreadyHasCancel && !canAppendCancelButton ? "\n\n(Send /cancel anytime to start fresh.)" : "";
      session = await persistQuickChoices(session, choices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
      return {
        session,
        deduped: false,
        reply: {
          text: `You already have a registration in progress${activeData.fullName ? ` (${activeData.fullName})` : ""}.\n\n${built.reply?.text || "Continue below, or send /cancel to start a new one."}${cancelHint}`,
          buttons,
          suppressButtonMenu: built.reply?.suppressButtonMenu,
        },
      };
    }
    if (
      activeData.awaitingBulkCount ||
      activeData.awaitingAgentSelect ||
      activeData.awaitingSpecialRequest ||
      activeData.awaitingFlightDate ||
      activeData.bulkId ||
      activeData.quickChoices ||
      activeData.activeBookingId ||
      activeData.activeBookingAction ||
      activeData.awaitingDeptInput
    ) {
      session = await mergeCollectedData(session.id, {
        awaitingBulkCount: undefined,
        awaitingAgentSelect: undefined,
        awaitingSpecialRequest: undefined,
        awaitingFlightDate: undefined,
        flightDatePage: undefined,
        agentSearchQuery: undefined,
        agentPage: undefined,
        activeBookingId: undefined,
        activeBookingAction: undefined,
        awaitingDeptInput: undefined,
        bulkId: undefined,
        umrahPartySize: undefined,
        bulkSize: undefined,
        bulkIndex: undefined,
        quickChoices: undefined,
        lastFeedback: undefined,
      });
    }
    const baseLabel = actor.actorRole === "agent" ? "Single Client Registration" : "Single Pilgrim Registration";
    const agencyHeader =
      actor.actorRole === "staff" && activeData.agentId
        ? ` (For ${agentLabel(String(activeData.agentName || "Agency"), typeof activeData.agentCode === "string" ? activeData.agentCode : undefined)})`
        : "";
    return {
      session,
      deduped: false,
      reply: {
        text: [
          `${baseLabel}${agencyHeader} — Step 1 of 4`,
          "",
          "Send a clear photo of the passport data page right now (we'll read the name & details automatically!) — OR type the pilgrim's full name.",
        ].join("\n"),
      },
    };
  }

  if (/^\/?bulk_custom$/i.test(trimmedCmd)) {
    if (hasStartedCurrent) {
      const buttons = [{ id: "/cancel", label: "Cancel & start fresh" }];
      session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
      return {
        session,
        deduped: false,
        reply: {
          text: "Finish this pilgrim or send /cancel before starting a group registration.",
          buttons,
        },
      };
    }
    session = await mergeCollectedData(session.id, {
      awaitingBulkCount: true,
      awaitingAgentSelect: undefined,
      awaitingSpecialRequest: undefined,
      awaitingFlightDate: undefined,
      flightDatePage: undefined,
      flightDateMenu: undefined,
      agentSearchQuery: undefined,
      agentPage: undefined,
      quickChoices: undefined,
    });
    return {
      session,
      deduped: false,
      reply: {
        text: [
          "Custom Group Size",
          "",
          "How many pilgrims are in this group? Just reply with any number from 2 to 20 (for example: 4, 7, 12, or 18).",
        ].join("\n"),
        buttons: [
          { id: "/single", label: "👤 1 Pilgrim (Single instead)" },
          { id: "/cancel", label: "Cancel" },
        ],
        suppressButtonMenu: session.channel === "whatsapp" ? true : undefined,
      },
    };
  }

  if (/^\/bulk(?:\s|$)/i.test(trimmedCmd)) {
    if (hasStartedCurrent) {
      session = await persistQuickChoices(session, undefined);
      return {
        session,
        deduped: false,
        reply: { text: "Finish this pilgrim or send /cancel before starting a bulk registration." },
      };
    }
    const match = trimmedCmd.match(/^\/bulk\s+(\d+)$/i);
    const count = Number(match?.[1]);
    if (!Number.isInteger(count) || count < 2 || count > 20) {
      session = await mergeCollectedData(session.id, {
        awaitingBulkCount: true,
        awaitingAgentSelect: undefined,
        awaitingSpecialRequest: undefined,
        awaitingFlightDate: undefined,
        flightDatePage: undefined,
        flightDateMenu: undefined,
        agentSearchQuery: undefined,
        agentPage: undefined,
        quickChoices: undefined,
      });
      return {
        session,
        deduped: false,
        reply: {
          text:
            session.channel === "whatsapp"
              ? [
                  "How many pilgrims would you like to register?",
                  "",
                  "1. 1 Pilgrim (Single)",
                  "2–20. Reply with your group size (e.g. 2, 4, or 10)",
                ].join("\n")
              : [
                  "How many pilgrims would you like to register?",
                  "",
                  "Choose an option below, tap Custom Number, or simply type any number from 2 to 20 (e.g. 4 or 10).",
                ].join("\n"),
          buttons:
            session.channel === "whatsapp"
              ? [
                  { id: "/single", label: "1 Pilgrim (Single)" },
                  { id: "/bulk 2", label: "2 Pilgrims" },
                  { id: "/bulk_custom", label: "Custom (2-20)" },
                ]
              : [
                  { id: "/single", label: "👤 1 Pilgrim (Single)" },
                  { id: "/bulk 2", label: "2 Pilgrims" },
                  { id: "/bulk 3", label: "3 Pilgrims" },
                  { id: "/bulk 5", label: "5 Pilgrims" },
                  { id: "/bulk_custom", label: "✏️ Custom Number (2–20)" },
                ],
          suppressButtonMenu: session.channel === "whatsapp" ? true : undefined,
        },
      };
    }
    session = await mergeCollectedData(session.id, {
      awaitingBulkCount: undefined,
      awaitingAgentSelect: undefined,
      awaitingSpecialRequest: undefined,
      awaitingFlightDate: undefined,
      flightDatePage: undefined,
      flightDateMenu: undefined,
      agentSearchQuery: undefined,
      agentPage: undefined,
      quickChoices: undefined,
      lastFeedback: undefined,
      bulkId: randomUUID(),
      bulkSize: count,
      bulkIndex: 1,
    });
    const agencySuffix =
      actor.actorRole === "staff" && activeData.agentId
        ? ` for ${agentLabel(String(activeData.agentName || "Agency"), typeof activeData.agentCode === "string" ? activeData.agentCode : undefined)}`
        : "";
    return {
      session,
      deduped: false,
      reply: {
        text: `Group registration started for ${count} pilgrims${agencySuffix}.\nWe'll reuse the phone number and package, and each pilgrim will be reviewed separately.\n\nPilgrim 1 of ${count}: Send their passport photo or type their full name.`,
      },
    };
  }

  if (/^\/?back$/i.test(trimmedCmd)) {
    let stepped = session;
    if (activeData.activeBookingId || activeData.activeBookingAction || activeData.awaitingDeptInput) {
      stepped = await patchTransientSessionData(session, {
        activeBookingId: undefined,
        activeBookingAction: undefined,
        awaitingDeptInput: undefined,
        quickChoices: undefined,
        lastFeedback: undefined,
      });
    } else if (activeData.awaitingSpecialRequest) {
      stepped = await mergeCollectedData(session.id, {
        awaitingSpecialRequest: undefined,
        quickChoices: undefined,
        lastFeedback: undefined,
      });
    } else if (activeData.awaitingFlightDate) {
      stepped = await mergeCollectedData(session.id, {
        awaitingFlightDate: undefined,
        flightDatePage: undefined,
        packageDateId: undefined,
        packageDateSkipped: undefined,
        departureCity: undefined,
        packageId: undefined,
        confirmed: false,
        packagePage: 0,
        quickChoices: undefined,
        lastFeedback: undefined,
      });
    } else if (activeData.awaitingAgentSelect) {
      stepped = await mergeCollectedData(session.id, {
        awaitingAgentSelect: undefined,
        agentSearchQuery: undefined,
        agentPage: undefined,
        quickChoices: undefined,
        lastFeedback: undefined,
      });
    } else {
      switch (session.currentStep) {
        case "awaiting_confirmation":
        case "awaiting_passport_image":
          stepped = await mergeCollectedData(session.id, {
            packageId: undefined,
            packageDateId: undefined,
            packageDateSkipped: undefined,
            departureCity: undefined,
            awaitingFlightDate: undefined,
            flightDatePage: undefined,
            confirmed: false,
            packagePage: 0,
            quickChoices: undefined,
            lastFeedback: undefined,
          });
          break;
        case "awaiting_package":
          stepped = await mergeCollectedData(session.id, {
            ...(activeData.umrahPartySize
              ? activeData.fullName || activeData.phone || session.passportImageR2Key
                ? { umrahPartySize: undefined }
                : { umrahPartySize: undefined, bulkId: undefined, bulkSize: undefined, bulkIndex: undefined }
              : { phone: undefined }),
            packagePage: undefined,
            quickChoices: undefined,
            lastFeedback: undefined,
          });
          break;
        case "awaiting_contact":
          stepped = await mergeCollectedData(session.id, {
            fullName: undefined,
            quickChoices: undefined,
            lastFeedback: undefined,
          });
          break;
        default:
          break;
      }
    }
    const built = await buildReplyWithChoices(stepped, actor);
    stepped = await persistQuickChoices(stepped, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
    return { session: stepped, deduped: false, reply: built.reply };
  }

  if (
    (firstTurn || (!hasStartedCurrent && session.currentStep === "awaiting_name")) &&
    !activeData.awaitingBulkCount &&
    !activeData.awaitingAgentSelect &&
    !activeData.awaitingSpecialRequest &&
    !activeData.awaitingFlightDate
  ) {
    let isWelcomeTrigger = WELCOME_GREETING_RE.test(trimmedCmd);
    if (!isWelcomeTrigger && session.channel === "whatsapp" && trimmedCmd.length <= 240) {
      const cfg = await getRegistrationConfig().catch(() => null);
      const customStart = cfg?.whatsappStartMessage?.trim();
      if (customStart && trimmedCmd.toLowerCase() === customStart.toLowerCase()) {
        isWelcomeTrigger = true;
      }
    }
    if (isWelcomeTrigger) {
      const built = await buildReplyWithChoices(session, actor, true);
      session = await persistQuickChoices(session, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
      return { session, deduped: false, reply: built.reply };
    }
  }

  if (/^\/?(start|new|new registration|register (?:another|1)(?:\s+pilgrim)?)$/i.test(trimmedCmd)) {
    if (hasStartedCurrent) {
      const built = await buildReplyWithChoices(session, actor);
      const existingButtons = built.reply?.buttons || [];
      const alreadyHasCancel = existingButtons.some((b) => b.id === "/cancel");
      const canAppendCancelButton =
        !alreadyHasCancel &&
        !built.reply?.suppressButtonMenu &&
        (session.channel !== "whatsapp" || existingButtons.length < 3);

      const buttons = canAppendCancelButton
        ? [
            ...existingButtons,
            { id: "/cancel", label: session.channel === "whatsapp" ? "Cancel" : "Cancel & start fresh" },
          ]
        : existingButtons.length
          ? existingButtons
          : undefined;
      const choices = canAppendCancelButton
        ? quickChoicesFromButtons(buttons)
        : built.quickChoices;
      const cancelHint = !alreadyHasCancel && !canAppendCancelButton ? "\n\n(Send /cancel anytime to start fresh.)" : "";
      session = await persistQuickChoices(session, choices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
      return {
        session,
        deduped: false,
        reply: {
          text: `You already have a registration in progress${activeData.fullName ? ` (${activeData.fullName})` : ""}.\n\n${built.reply?.text || "Continue below, or send /cancel to start a new one."}${cancelHint}`,
          buttons,
          suppressButtonMenu: built.reply?.suppressButtonMenu,
        },
      };
    }
    if (activeData.awaitingBulkCount || activeData.awaitingAgentSelect || activeData.awaitingSpecialRequest || activeData.awaitingFlightDate) {
      session = await mergeCollectedData(session.id, {
        awaitingBulkCount: undefined,
        awaitingAgentSelect: undefined,
        awaitingSpecialRequest: undefined,
        awaitingFlightDate: undefined,
        flightDatePage: undefined,
        agentSearchQuery: undefined,
        agentPage: undefined,
      });
    }
    const built = await buildReplyWithChoices(session, actor, true);
    session = await persistQuickChoices(session, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
    return { session, deduped: false, reply: built.reply };
  }

  if (/^\/?cancel$/i.test(trimmedCmd)) {
    session = await transitionStatus(session.id, "cancelled", "user");
    const buttons = [
      { id: "/single", label: session.channel === "whatsapp" ? "Register 1 Pilgrim" : "👤 Register 1 Pilgrim" },
      { id: "/bulk", label: session.channel === "whatsapp" ? "Group (2-20)" : "👥 Register a Group (2–20)" },
    ];
    session = await persistQuickChoices(session, quickChoicesFromButtons(buttons));
    return {
      session,
      deduped: false,
      reply: {
        text: "Registration cancelled. Tap below or send /start whenever you're ready to begin again.",
        buttons,
      },
    };
  }

  /* ── 4. Data Collection Turn (Passport Image or Text/Button Answer) ──────── */

  let current = session;

  if ((msg.type === "image" || msg.type === "document") && msg.mediaBase64) {
    const curImgData = (current.collectedData as Record<string, any>) || {};
    if (
      curImgData.awaitingBulkCount ||
      curImgData.awaitingAgentSelect ||
      curImgData.awaitingSpecialRequest ||
      curImgData.activeBookingId ||
      curImgData.activeBookingAction ||
      curImgData.awaitingDeptInput
    ) {
      current = await mergeCollectedData(current.id, {
        awaitingBulkCount: undefined,
        awaitingAgentSelect: undefined,
        awaitingSpecialRequest: undefined,
        agentSearchQuery: undefined,
        agentPage: undefined,
        activeBookingId: undefined,
        activeBookingAction: undefined,
        awaitingDeptInput: undefined,
      });
    }
    current = await handlePassportImage(current, msg.mediaBase64, msg.mediaMimeType, msg.channelMessageId);
  } else if (trimmedCmd.toLowerCase() === "/manual_review" && session.passportImageR2Key &&
      session.currentStep === "awaiting_passport_image" &&
      (session.collectedData as Record<string,unknown>)?.scanNeedsHelp) {
    await flagSessionAssistance(session.id, "ocr_failed");
    current = await mergeCollectedData(session.id, {manualReview:true, confirmed:false, scanNeedsHelp:undefined});
  } else if ((msg.type === "text" || msg.type === "button") && trimmedCmd) {
    const curData = (current.collectedData as Record<string, any>) || {};
    if (curData.activeBookingId || curData.activeBookingAction || curData.awaitingDeptInput) {
      current = await patchTransientSessionData(current, {
        activeBookingId: undefined,
        activeBookingAction: undefined,
        awaitingDeptInput: undefined,
      });
    }

    // Handle active optional Special Request & Upgrades panel BEFORE Company Q&A so free-text notes
    // like "wheelchair needed" or "medical assistance" are captured rather than hijacked as Q&A.
    if (curData.awaitingSpecialRequest) {
      if (msg.type === "button" && !SR_DONE_RE.test(trimmedCmd) && !SR_CLEAR_RE.test(trimmedCmd)) {
        return renderSpecialRequestPicker(current, actor, "Finish your special requests before confirming the booking.");
      }
      const explicitQuestion = /^\/?ask(?:\s|$)/i.test(trimmedCmd) || trimmedCmd.endsWith("?");
      if (explicitQuestion) {
        const answer = await answerCompanyQuestion(trimmedCmd);
        const panel = await renderSpecialRequestPicker(current, actor);
        return {
          session: panel.session,
          deduped: false,
          reply: {
            text: panel.reply?.text ? `${answer}\n\n—\n${panel.reply.text}` : answer,
            buttons: panel.reply?.buttons,
            suppressButtonMenu: panel.reply?.suppressButtonMenu,
          },
        };
      }
      if (!trimmedCmd.startsWith("/") || SR_DONE_RE.test(trimmedCmd) || SR_CLEAR_RE.test(trimmedCmd)) {
        return handleSpecialRequestInput(current, trimmedCmd, actor);
      }
    }

    // Handle active Flight Schedule Picker BEFORE Company Q&A and step router
    if (curData.awaitingFlightDate) {
      if (
        msg.type === "button" &&
        !FD_PICK_CB_RE.test(trimmedCmd) &&
        !FD_NEXT_RE.test(trimmedCmd) &&
        !FD_PREV_RE.test(trimmedCmd) &&
        !FD_STAFF_RE.test(trimmedCmd)
      ) {
        return renderFlightDatePicker(current, actor, "Finish choosing a flight schedule before continuing.");
      }
      const explicitQuestion = /^\/?ask(?:\s|$)/i.test(trimmedCmd) || trimmedCmd.endsWith("?");
      if (explicitQuestion) {
        const answer = await answerCompanyQuestion(trimmedCmd);
        const panel = await renderFlightDatePicker(current, actor);
        return {
          session: panel.session,
          deduped: false,
          reply: {
            text: panel.reply?.text ? `${answer}\n\n—\n${panel.reply.text}` : answer,
            buttons: panel.reply?.buttons,
            suppressButtonMenu: panel.reply?.suppressButtonMenu,
          },
        };
      }
      if (!trimmedCmd.startsWith("/") || FD_NEXT_RE.test(trimmedCmd) || FD_PREV_RE.test(trimmedCmd) || FD_STAFF_RE.test(trimmedCmd)) {
        return handleFlightDateInput(current, trimmedCmd, actor);
      }
    }

    // Handle active Travel Agent selection BEFORE Company Q&A so agency names are never hijacked!
    if (curData.awaitingAgentSelect) {
      if (actor.actorRole !== "staff" || !actor.canDirectBook || !actor.profileId) {
        current = await mergeCollectedData(current.id, {
          awaitingAgentSelect: undefined,
          agentSearchQuery: undefined,
          agentPage: undefined,
        });
      } else if (!trimmedCmd.startsWith("/")) {
        if (trimmedCmd === "0") {
          return handleSwitchToDirect(current, actor);
        }
        if (/^n$/i.test(trimmedCmd)) {
          const curPage = Number.isInteger(Number(curData.agentPage)) ? Number(curData.agentPage) : 0;
          return renderAgentPicker(current, actor, {
            page: curPage + 1,
            query: typeof curData.agentSearchQuery === "string" ? curData.agentSearchQuery : undefined,
          });
        }
        if (/^p$/i.test(trimmedCmd)) {
          const curPage = Number.isInteger(Number(curData.agentPage)) ? Number(curData.agentPage) : 0;
          return renderAgentPicker(current, actor, {
            page: Math.max(0, curPage - 1),
            query: typeof curData.agentSearchQuery === "string" ? curData.agentSearchQuery : undefined,
          });
        }
        if (/^[1-9]\d*$/.test(trimmedCmd)) {
          return {
            session: current,
            deduped: false,
            reply: {
              text: "Please pick a number from the Travel Agent list above, reply 0 for Direct Pilgrim, or type an Agent Code / agency name to search.",
            },
          };
        }
        const found = await findActiveAgentByQuery(trimmedCmd, actor.profileId);
        if (found.match) {
          return applySelectedAgent(current, actor, found.match);
        }
        if (found.matches.length > 1) {
          return renderAgentShortlist(current, actor, found.matches, trimmedCmd);
        }
        return renderAgentNoMatch(current, trimmedCmd);
      }
    }

    // Handle numeric group size input when user opened Custom / Group count
    if (curData.awaitingBulkCount && !hasStartedCurrent) {
      const numMatch = trimmedCmd.match(/^(\d{1,3})(?:\s*pilgrims?)?$/i);
      if (numMatch) {
        const count = Number(numMatch[1]);
        if (count === 1) {
          current = await mergeCollectedData(current.id, { awaitingBulkCount: undefined, quickChoices: undefined });
          return {
            session: current,
            deduped: false,
            reply: {
              text: "Single Pilgrim Registration — Step 1 of 4\n\nSend a clear photo of the passport data page OR type the pilgrim's full name.",
            },
          };
        }
        if (count >= 2 && count <= 20) {
          current = await mergeCollectedData(current.id, {
            awaitingBulkCount: undefined,
            quickChoices: undefined,
            lastFeedback: undefined,
            bulkId: randomUUID(),
            bulkSize: count,
            bulkIndex: 1,
          });
          const agencySuffix =
            actor.actorRole === "staff" && curData.agentId
              ? ` for ${agentLabel(String(curData.agentName || "Agency"), typeof curData.agentCode === "string" ? curData.agentCode : undefined)}`
              : "";
          return {
            session: current,
            deduped: false,
            reply: {
              text: `Group registration started for ${count} pilgrims${agencySuffix}.\nWe'll reuse the phone number and package, and each pilgrim will be reviewed separately.\n\nPilgrim 1 of ${count}: Send their passport photo or type their full name.`,
            },
          };
        }
        return {
          session: current,
          deduped: false,
          reply: {
            text: "Please enter a number between 2 and 20 (or tap 1 Pilgrim for a single registration).",
            buttons: [
              { id: "/single", label: "👤 1 Pilgrim (Single)" },
              { id: "/cancel", label: "Cancel" },
            ],
            suppressButtonMenu: current.channel === "whatsapp" ? true : undefined,
          },
        };
      }
      if (!isCompanyQuestion(trimmedCmd, current.currentStep, current.status)) {
        current = await mergeCollectedData(current.id, { awaitingBulkCount: undefined });
      }
    }

    // Compare only the two published entries the sender actually saw. No profile,
    // passport or payment data goes to a model in this customer-facing action.
    const compare = current.currentStep === "awaiting_package"
      ? /^compare\s+([1-5])\s+(?:and\s+|vs\s+)?([1-5])$/i.exec(trimmedCmd) : null;
    if (compare && !(current.collectedData as Record<string,unknown>)?.awaitingFlightDate) {
      const ids = compare.slice(1).map(key => resolveQuickChoice(current, key));
      const available = await availablePackages(requestedPlaces(curData));
      const selected = ids.map(id => available.find(pkg => pkg.id === id));
      if (!selected[0] || !selected[1] || ids[0] === ids[1]) {
        const built = await buildReplyWithChoices(current, actor);
        current = await persistQuickChoices(current, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
        return {session:current,deduped:false,reply:{...built.reply,text:"Choose two different numbers from this list.\n\n"+(built.reply?.text||"")}};
      }
      const items = await db.query.packagesTable.findMany({
        where: and(inArray(packagesTable.id,ids),eq(packagesTable.isActive,true),eq(packagesTable.status,"active")),
        columns:{id:true,name:true,description:true,inclusions:true,durationDays:true},
      });
      if(items.length!==2) return {session:current,deduped:false,reply:{text:"A package has changed. Send edit package to refresh the list."}};
      const details = ids.map((id,index)=>{
        const item=items.find(p=>p.id===id)!;
        const other=items.find(p=>p.id!==id)!;
        const features=item.inclusions.filter(v=>!other.inclusions.some(x=>x.trim().toLowerCase()===v.trim().toLowerCase()));
        const intro=item.description.split(/\n(?:What’s included|Compared with )/)[0].trim();
        return [
          compare[index+1]+". "+item.name,
          item.durationDays+" days",
          intro.length>240?intro.slice(0,237)+"…":intro,
          features.length?"Distinct listed features: "+features.slice(0,4).join(", ").slice(0,240):"",
        ].filter(Boolean).join("\n");
      });
      return {session:current,deduped:false,reply:{text:["Package comparison",...details,"Reply with your preferred package number to continue."].join("\n\n")}};
    }

    // Company Q&A interception (never hijacks exact package choices or slash commands other than /ask)
    const isExactPackageChoice = current.currentStep === "awaiting_package" &&
      (Boolean(umrahTier(trimmedCmd)) || (await availablePackages(requestedPlaces(curData))).some(
        (pkg) => pkg.id === trimmedCmd || pkg.name.toLowerCase() === trimmedCmd.toLowerCase(),
      ));

    if (!isExactPackageChoice && isCompanyQuestion(trimmedCmd, current.currentStep, current.status)) {
      const answer = await answerCompanyQuestion(trimmedCmd);
      if (hasStartedDraft(current)) {
        const built = await buildReplyWithChoices(current, actor);
        current = await persistQuickChoices(current, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
        return {
          session: current,
          deduped: false,
          reply: {
            text: built.reply?.text ? `${answer}\n\n—\nTo continue your registration:\n${built.reply.text}` : answer,
            buttons: built.reply?.buttons,
            suppressButtonMenu: built.reply?.suppressButtonMenu,
          },
        };
      }
      const buttons =
        current.channel === "whatsapp"
          ? [
              { id: "/single", label: "1 Pilgrim (Single)" },
              { id: "/bulk", label: "Group (2-20/Custom)" },
            ]
          : [
              { id: "/single", label: "👤 Register 1 Pilgrim (Single)" },
              { id: "/bulk", label: "👥 Register a Group (2–20)" },
            ];
      current = await persistQuickChoices(current, quickChoicesFromButtons(buttons));
      return {
        session: current,
        deduped: false,
        reply: { text: answer, buttons },
      };
    }

    // Guard: never save an unrecognized /command as a pilgrim's name or field!
    if (trimmedCmd.startsWith("/")) {
      const buttons = [
        { id: "/help", label: "Show commands" },
        { id: "/status", label: "Check progress" },
      ];
      current = await persistQuickChoices(current, quickChoicesFromButtons(buttons), false, undefined, {
        awaitingSpecialRequest: undefined,
        awaitingBulkCount: undefined,
        awaitingAgentSelect: undefined,
        awaitingFlightDate: undefined,
        flightDatePage: undefined,
        flightDateMenu: undefined,
      });
      return {
        session: current,
        deduped: false,
        reply: {
          text: "I didn't recognize that command. Send /help to see available commands, or continue your registration.",
          buttons,
        },
      };
    }

    // Rebuild the same quote shown to the sender AND verify package + flight schedule are still open before committing.
    if (
      current.currentStep === "awaiting_confirmation" &&
      /^(yes|confirm|y|instant_book|agent_instant_book)$/i.test(trimmedCmd) &&
      typeof curData.packageId === "string" &&
      curData.packageId !== "staff_assign"
    ) {
      const openPackages = await availablePackages(requestedPlaces(curData));
      if (!openPackages.some((p) => p.id === curData.packageId)) {
        const cleared = await mergeCollectedData(current.id, {
          packageId: undefined,
          packageDateId: undefined,
          departureCity: undefined,
          packageDateSkipped: undefined,
          awaitingFlightDate: undefined,
          flightDatePage: undefined,
          flightDateMenu: undefined,
          specialRequestAddonIds: undefined,
          displayedQuote: undefined,
          confirmed: false,
          packagePage: 0,
          quickChoices: undefined,
          lastFeedback: "⚠️ That package is no longer available or is currently full. Please choose another package:",
        });
        const built = await buildReplyWithChoices(cleared, actor);
        const saved = await persistQuickChoices(cleared, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
        return { session: saved, deduped: false, reply: built.reply };
      }
      // A saved chat may have deferred the airline before it became mandatory.
      {
        const { pkg, dates, groupFull } = await getAvailableFlightDates(curData.packageId, requestedPlaces(curData));
        if (groupFull || (curData.umrahPartySize && curData.packageDateId && dates.length === 0)) {
          return reopenGroupPackages(current, actor);
        }
        if (!pkg) return reopenGroupPackages(current, actor);
        if ((pkg.flightRequired || curData.packageDateId) && !dates.some((d) => d.id === curData.packageDateId)) {
          const cleared = await mergeCollectedData(current.id, {
            packageDateId: undefined,
            departureCity: undefined,
            packageDateSkipped: undefined,
            awaitingFlightDate: dates.length > 0 ? true : undefined,
            flightDatePage: dates.length > 0 ? 0 : undefined,
            flightDateMenu: dates.length > 0 ? dates.slice(0, FLIGHT_DATE_PAGE_SIZE).map((d) => d.id) : undefined,
            confirmed: false,
            quickChoices: undefined,
            lastFeedback:
              dates.length > 0
                ? "⚠️ That flight schedule is no longer available. Please choose another departure:"
                : "⚠️ That flight schedule is no longer available. Please review the updated summary before confirming.",
          });
          const built = await buildReplyWithChoices(cleared, actor);
          const saved = await persistQuickChoices(cleared, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
          return { session: saved, deduped: false, reply: built.reply };
        }
      }
      const latest = await buildReplyWithChoices(current, actor);
      const selected = latest.availableSelections ?? [];
      if (
        typeof curData.displayedQuote !== "string" ||
        selected.length !== (curData.specialRequestAddonIds?.length ?? 0) ||
        curData.displayedQuote !== latest.displayedQuote
      ) {
        const refreshed = await mergeCollectedData(current.id, {
          specialRequestAddonIds: selected.length ? selected : undefined,
          confirmed: false,
          lastFeedback: "Package availability or pricing changed. Review the updated choices and total before confirming again.",
        });
        const built = await buildReplyWithChoices(refreshed, actor);
        const saved = await persistQuickChoices(refreshed, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
        return { session: saved, deduped: false, reply: built.reply };
      }
    }

    // An old interactive button can still be pressed after the user replaces a passport.
    if (current.currentStep === "awaiting_confirmation" &&
        (current.collectedData as Record<string,unknown>)?.manualReview &&
        /^(?:agent_)?instant_book$/i.test(trimmedCmd)) {
      return {session:current,deduped:false,reply:{text:"This passport needs a staff check. Send confirm to submit for review, or upload a clearer passport photo."}};
    }

    // Verified Staff Instant Direct Booking action at confirmation step
    if (
      current.currentStep === "awaiting_confirmation" &&
      /^instant_book$/i.test(trimmedCmd) &&
      actor.canDirectBook &&
      actor.profileId
    ) {
      return handleStaffInstantBook(current, actor, msg);
    }

    // Linked Travel Agent Instant Booking + Payment Choice action at confirmation step
    if (
      current.currentStep === "awaiting_confirmation" &&
      /^agent_instant_book$/i.test(trimmedCmd) &&
      actor.actorRole === "agent" &&
      actor.isLinked &&
      actor.agentId &&
      actor.profileId
    ) {
      return handleAgentInstantBook(current, actor, msg);
    }

    current = await handleTextAnswer(current, trimmedCmd, actor, msg);
  }

  /* ── 5. Submission Finalization & Bulk Chaining ──────────────────────────── */

  if (isReadyForSubmission(current)) {
    if (actor.actorRole === "user") {
      const cfg = await getRegistrationConfig();
      if (cfg.autoApproveCleanRegistrations) {
        return handleNormalUserSmartAutoApprove(current, actor, msg);
      }
    }
    current = await finalizeSubmission(current);
    const data = (current.collectedData as Record<string, any>) || {};
    if (data.bulkId && data.bulkIndex < data.bulkSize) {
      const next = await getOrCreateSession(msg.channel, msg.channelUserId, true);
      const nextSession = await mergeCollectedData(next.id, {
        ...(actor.isLinked ? actorMetadataPatch(actor) : {}),
        ...bulkCarryoverAgentPatch(data),
        ...bulkCarryoverFlightPatch(data),
        bulkId: data.bulkId,
        bulkSize: data.bulkSize,
        bulkIndex: data.bulkIndex + 1,
        phone: data.phone,
        packageId: data.packageId,
      });
      return {
        session: nextSession,
        deduped: false,
        reply: {
          text: `Pilgrim ${data.bulkIndex} submitted for review. Pilgrim ${data.bulkIndex + 1} of ${data.bulkSize}: what's their full name? Send a separate passport photo for this pilgrim.`,
        },
      };
    }
  }

  const built = await buildReplyWithChoices(current, actor);
  current = await persistQuickChoices(current, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
  return { session: current, deduped: false, reply: built.reply };
}

/* ── Staff Travel Agent Picker Helpers ────────────────────────────────────── */

async function applySelectedAgent(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  agent: ActiveAgentSummary,
): Promise<AgentTurnResult> {
  const displayName = agentDisplayName(agent);
  const label = agentLabel(displayName, agent.agentCode);
  const midDraft = hasStartedDraft(session);

  const updated = await mergeCollectedData(session.id, {
    agentId: agent.id,
    agentName: displayName,
    agentCode: agent.agentCode ?? undefined,
    awaitingAgentSelect: undefined,
    awaitingSpecialRequest: undefined,
    awaitingFlightDate: undefined,
    flightDatePage: undefined,
    flightDateMenu: undefined,
    agentSearchQuery: undefined,
    agentPage: undefined,
    quickChoices: undefined,
    lastFeedback: undefined,
    confirmed: false,
  });

  if (midDraft) {
    const built = await buildReplyWithChoices(updated, actor);
    const saved = await persistQuickChoices(updated, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
    return {
      session: saved,
      deduped: false,
      reply: {
        text: `✅ Agency Selected: ${label}\n\n${built.reply?.text || "Continue below."}`,
        buttons: built.reply?.buttons,
        suppressButtonMenu: built.reply?.suppressButtonMenu,
      },
    };
  }

  const buttons =
    session.channel === "whatsapp"
      ? [
          { id: "/single", label: "1 Pilgrim" },
          { id: "/bulk", label: "Group (2–20)" },
          { id: "/for_agent", label: "Change Agent" },
        ]
      : [
          { id: "/single", label: "👤 1 Pilgrim" },
          { id: "/bulk", label: "👥 Group (2–20)" },
          { id: "/for_agent", label: "🔄 Change Agent" },
        ];
  const saved = await persistQuickChoices(updated, quickChoicesFromButtons(buttons));
  return {
    session: saved,
    deduped: false,
    reply: {
      text: [
        `✅ Agency Selected: ${label}`,
        "",
        "Agency rates & attribution will apply to this registration.",
        "Send a pilgrim's passport photo (or type their full name) right now, or choose an option below:",
      ].join("\n"),
      buttons,
    },
  };
}

async function handleSwitchToDirect(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
): Promise<AgentTurnResult> {
  const midDraft = hasStartedDraft(session);
  const updated = await mergeCollectedData(session.id, {
    agentId: undefined,
    agentName: undefined,
    agentCode: undefined,
    awaitingAgentSelect: undefined,
    awaitingSpecialRequest: undefined,
    awaitingFlightDate: undefined,
    flightDatePage: undefined,
    flightDateMenu: undefined,
    agentSearchQuery: undefined,
    agentPage: undefined,
    quickChoices: undefined,
    lastFeedback: undefined,
    confirmed: false,
  });

  if (midDraft) {
    const built = await buildReplyWithChoices(updated, actor);
    const saved = await persistQuickChoices(updated, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
    return {
      session: saved,
      deduped: false,
      reply: {
        text: `✅ Switched to Direct Pilgrim mode (no Travel Agent).\n\n${built.reply?.text || "Continue below."}`,
        buttons: built.reply?.buttons,
        suppressButtonMenu: built.reply?.suppressButtonMenu,
      },
    };
  }

  const buttons = menuButtonsForRole(session.channel, actor, false);
  const saved = await persistQuickChoices(updated, quickChoicesFromButtons(buttons));
  return {
    session: saved,
    deduped: false,
    reply: {
      text: "✅ Switched to Direct Pilgrim mode (no Travel Agent attached).\n\nSend a pilgrim's passport photo or type their full name to begin, or choose an option below:",
      buttons,
    },
  };
}

async function renderAgentPicker(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  options: { page?: number; query?: string; notice?: string } = {},
): Promise<AgentTurnResult> {
  const result = await findActiveAgents({
    query: options.query,
    page: options.page ?? 0,
    pageSize: AGENT_PAGE_SIZE,
    excludeProfileId: actor.profileId,
  });

  if (result.total === 0) {
    const updated = await mergeCollectedData(session.id, {
      awaitingAgentSelect: undefined,
      awaitingSpecialRequest: undefined,
      awaitingFlightDate: undefined,
      flightDatePage: undefined,
      flightDateMenu: undefined,
      agentSearchQuery: undefined,
      agentPage: undefined,
    });
    const buttons = menuButtonsForRole(session.channel, actor, false);
    const saved = await persistQuickChoices(updated, quickChoicesFromButtons(buttons));
    return {
      session: saved,
      deduped: false,
      reply: {
        text: options.query
          ? `No active Travel Agents matched "${options.query}". Send /for_agent to view all active agencies or choose below:`
          : "There are no active Travel Agents available right now. You can continue in Direct Pilgrim mode.",
        buttons,
      },
    };
  }

  const updated = await mergeCollectedData(session.id, {
    awaitingAgentSelect: true,
    awaitingSpecialRequest: undefined,
    awaitingFlightDate: undefined,
    flightDatePage: undefined,
    flightDateMenu: undefined,
    agentPage: result.page,
    agentSearchQuery: options.query || undefined,
    awaitingBulkCount: undefined,
    lastFeedback: undefined,
  });

  const listLines = result.agents.map(
    (a, idx) => `${idx + 1}. ${agentLabel(agentDisplayName(a), a.agentCode)}`,
  );
  listLines.push("0. Switch to Direct Pilgrim");

  const quickChoices: QuickChoice[] = result.agents.map((a, idx) => ({
    key: String(idx + 1),
    action: `select_agent:${a.id}`,
  }));
  quickChoices.push({ key: "0", action: "/direct" });

  const navHints: string[] = [];
  const navButtons: Array<{ id: string; label: string }> = [];
  if (result.page > 0) {
    navHints.push("Reply P for previous");
    quickChoices.push({ key: "p", action: "agent_prev" });
    navButtons.push({ id: "agent_prev", label: "⬅️ Previous" });
  }
  if (result.page + 1 < result.totalPages) {
    navHints.push("Reply N for next");
    quickChoices.push({ key: "n", action: "agent_next" });
    navButtons.push({ id: "agent_next", label: "Next ➡️" });
  }

  const pageTag = result.totalPages > 1 ? ` (Page ${result.page + 1} of ${result.totalPages})` : "";
  const lines = [
    ...(options.notice ? [options.notice, ""] : []),
    `Select a Travel Agent${pageTag} — reply with a number, or type an Agent Code / agency name to search:`,
    "",
    ...listLines,
    ...(navHints.length ? ["", navHints.join(" · ")] : []),
  ];

  const buttons =
    session.channel === "telegram"
      ? [
          ...result.agents.map((a) => ({
            id: `select_agent:${a.id}`,
            label: agentLabel(agentDisplayName(a), a.agentCode).slice(0, 36),
          })),
          ...navButtons,
          { id: "/direct", label: "👤 Switch to Direct Pilgrim" },
        ]
      : undefined;

  const saved = await persistQuickChoices(updated, quickChoices);
  return {
    session: saved,
    deduped: false,
    reply: {
      text: lines.join("\n"),
      buttons,
      suppressButtonMenu: true,
    },
  };
}

async function renderAgentShortlist(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  matches: ActiveAgentSummary[],
  query: string,
): Promise<AgentTurnResult> {
  const updated = await mergeCollectedData(session.id, {
    awaitingAgentSelect: true,
    awaitingSpecialRequest: undefined,
    awaitingFlightDate: undefined,
    flightDatePage: undefined,
    flightDateMenu: undefined,
    agentPage: 0,
    agentSearchQuery: query,
    awaitingBulkCount: undefined,
    lastFeedback: undefined,
  });

  const listLines = matches.map(
    (a, idx) => `${idx + 1}. ${agentLabel(agentDisplayName(a), a.agentCode)}`,
  );
  listLines.push("0. Switch to Direct Pilgrim");

  const quickChoices: QuickChoice[] = matches.map((a, idx) => ({
    key: String(idx + 1),
    action: `select_agent:${a.id}`,
  }));
  quickChoices.push({ key: "0", action: "/direct" });

  const buttons =
    session.channel === "telegram"
      ? [
          ...matches.map((a) => ({
            id: `select_agent:${a.id}`,
            label: agentLabel(agentDisplayName(a), a.agentCode).slice(0, 36),
          })),
          { id: "/direct", label: "👤 Switch to Direct Pilgrim" },
        ]
      : undefined;

  const saved = await persistQuickChoices(updated, quickChoices);
  return {
    session: saved,
    deduped: false,
    reply: {
      text: [
        `Multiple Travel Agents matched "${query}". Pick one by number (or refine your search):`,
        "",
        ...listLines,
      ].join("\n"),
      buttons,
      suppressButtonMenu: true,
    },
  };
}

async function renderAgentNoMatch(
  session: AiRegistrationSession,
  query: string,
): Promise<AgentTurnResult> {
  const updated = await mergeCollectedData(session.id, {
    awaitingAgentSelect: true,
    awaitingSpecialRequest: undefined,
    awaitingFlightDate: undefined,
    flightDatePage: undefined,
    flightDateMenu: undefined,
    agentPage: 0,
    agentSearchQuery: undefined,
    awaitingBulkCount: undefined,
    lastFeedback: undefined,
  });
  const quickChoices: QuickChoice[] = [{ key: "0", action: "/direct" }];
  const saved = await persistQuickChoices(updated, quickChoices);
  return {
    session: saved,
    deduped: false,
    reply: {
      text: [
        `No active Travel Agent matched "${query}".`,
        "",
        "Reply with an Agent Code (e.g. AGT-001) or agency name to search again, send /for_agent to browse all active agents, or reply 0 for Direct Pilgrim.",
      ].join("\n"),
      buttons:
        session.channel === "telegram"
          ? [
              { id: "/for_agent", label: "📋 Browse All Agents" },
              { id: "/direct", label: "👤 Switch to Direct Pilgrim" },
            ]
          : undefined,
      suppressButtonMenu: true,
    },
  };
}

/* ── Section-1 Wallet & Payment Action Handlers ───────────────────────────── */

async function handleStaffPaystackAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  bookingRefOrId?: string,
  channelMessageId?: string,
): Promise<AgentTurnResult> {
  const isStaff = actor.actorRole === "staff" && Boolean(actor.profileId);
  const isLinkedAgent = actor.actorRole === "agent" && actor.isLinked && Boolean(actor.profileId) && Boolean(actor.agentId);
  if (!isStaff && !isLinkedAgent) {
    return {
      session,
      deduped: false,
      reply: { text: "Only linked Staff or Travel Agents can generate Paystack payment links via this command." },
    };
  }
  const target = bookingRefOrId?.trim();
  if (!target) {
    return {
      session,
      deduped: false,
      reply: { text: "Please specify a booking reference, e.g. /pay_link RDH-XXXX." },
    };
  }

  const booking = await findBookingByIdOrRef(target);
  if (!booking) {
    return {
      session,
      deduped: false,
      reply: { text: `Booking "${target}" was not found. Double-check the reference and try again.` },
    };
  }
  const isAdmin = !isLinkedAgent && (actor.profileRole === "admin" || actor.profileRole === "super_admin");
  let hasPaymentsGrant = isAdmin;
  let hasRegisterPilgrimGrant = isAdmin;
  if (!isLinkedAgent && actor.profileRole === "staff") {
    const liveGrants = await db
      .select({ permission: staffPermissionsTable.permission })
      .from(staffPermissionsTable)
      .where(
        and(
          eq(staffPermissionsTable.userId, actor.profileId!),
          inArray(staffPermissionsTable.permission, ["payments", "register_pilgrim"]),
        ),
      );
    const grantSet = new Set(liveGrants.map((g) => g.permission));
    hasPaymentsGrant = grantSet.has("payments");
    hasRegisterPilgrimGrant = grantSet.has("register_pilgrim");
  }

  let canSendPayLink = false;
  if (isLinkedAgent) {
    canSendPayLink = Boolean(booking.agentId && booking.agentId === actor.agentId);
  } else {
    canSendPayLink =
      isAdmin ||
      hasPaymentsGrant ||
      (hasRegisterPilgrimGrant && booking.registeredByStaffId === actor.profileId);
  }
  if (!canSendPayLink) {
    return {
      session,
      deduped: false,
      reply: { text: "You do not have permission to manage payment links for this booking." },
    };
  }

  const canRevokeWalletApproval = isAdmin || hasPaymentsGrant || isLinkedAgent;
  if (!canRevokeWalletApproval) {
    const openApproval = await rootDb.query.walletApprovalsTable.findFirst({
      where: and(
        eq(walletApprovalsTable.bookingId, booking.id),
        isNull(walletApprovalsTable.spentAt),
        isNull(walletApprovalsTable.revokedAt),
      ),
      columns: { id: true },
    });
    if (openApproval) {
      return {
        session,
        deduped: false,
        reply: {
          text: "This booking has an active Agent Wallet approval. Payments permission or Admin access is required to revoke it and switch to Paystack.",
        },
      };
    }
  }

  try {
    // Initialize Paystack checkout FIRST so any active Agent Wallet Approval stays intact if Paystack is disabled/fails
    const checkout = await runOutsideTransaction(() => createChannelPaystackPaymentLink(booking));

    // Only AFTER Paystack succeeds: lock bookings FOR UPDATE FIRST, clear walletRequested, then revoke open wallet_approvals (when authorized)
    if (canRevokeWalletApproval) {
      await runOutsideTransaction(async () => {
        await rootDb.transaction(async (tx) => {
          const [locked] = await tx
            .select()
            .from(bookingsTable)
            .where(eq(bookingsTable.id, booking.id))
            .for("update");
          if (!locked) return;
          const freshCustomData =
            locked.customData && typeof locked.customData === "object" && !Array.isArray(locked.customData)
              ? (locked.customData as Record<string, unknown>)
              : {};
          if (freshCustomData.walletRequested === true) {
            await tx
              .update(bookingsTable)
              .set({
                customData: { ...freshCustomData, walletRequested: false },
                updatedAt: new Date(),
              })
              .where(eq(bookingsTable.id, locked.id));
          }
          await tx
            .update(walletApprovalsTable)
            .set({ revokedAt: sql`clock_timestamp()` })
            .where(
              and(
                eq(walletApprovalsTable.bookingId, locked.id),
                isNull(walletApprovalsTable.spentAt),
                isNull(walletApprovalsTable.revokedAt),
              ),
            );
        });
      });
    }

    const [pkgRow, bookingSession] = await Promise.all([
      booking.packageId
        ? rootDb.query.packagesTable.findFirst({
            where: eq(packagesTable.id, booking.packageId),
            columns: { name: true },
          })
        : Promise.resolve(null),
      booking.aiSessionId
        ? rootDb.query.aiRegistrationSessionsTable.findFirst({
            where: eq(aiRegistrationSessionsTable.id, booking.aiSessionId),
            columns: { id: true, channel: true, channelUserId: true },
          })
        : Promise.resolve(null),
    ]);

    const packageName = pkgRow?.name ?? null;
    // Only enqueue to a DIFFERENT already-committed bookingSession chat (staff already receives the inline reply below)
    const isDifferentCommittedSession = Boolean(
      bookingSession &&
        (bookingSession.channel !== session.channel ||
          bookingSession.channelUserId !== session.channelUserId),
    );
    if (isDifferentCommittedSession && bookingSession) {
      try {
        const msgSuffix = channelMessageId
          ? createHash("sha256").update(channelMessageId).digest("hex").slice(0, 12)
          : session.id.slice(0, 12);
        await enqueueChannelPaymentLink(
          {
            id: bookingSession.id,
            channel: bookingSession.channel,
            channelUserId: bookingSession.channelUserId,
          },
          {
            id: booking.id,
            reference: booking.reference,
            fullName: booking.fullName,
            packageId: booking.packageId,
            packageDateId: booking.packageDateId,
            roomPreference: booking.roomPreference,
            specialRequests: booking.specialRequests,
            specialRequestAddons: booking.specialRequestAddons,
            capacityHoldExpiresAt: booking.capacityHoldExpiresAt,
          },
          checkout,
          {
            dedupeKey: `paystack_link:${booking.id}:${checkout.reference}:${msgSuffix}`,
            packageName,
          },
          rootDb,
        );
      } catch (err) {
        logger.warn({ err, bookingId: booking.id }, "Failed to enqueue Paystack channel payment link");
      }
    }

    await recordAudit(
      session.id,
      undefined,
      "payment_link_sent",
      `${isLinkedAgent ? "agent" : "staff"}:${actor.profileId}`,
      {
        bookingId: booking.id,
        reference: checkout.reference,
        amountNgn: checkout.amountNgn,
      },
    ).catch(() => {});

    const refLabel = booking.reference || booking.id.slice(0, 8);
    const formattedAmt = formatNaira(checkout.amountNgn);
    const payLinkSummary = await resolveBookingPackageSummary(
      {
        packageId: booking.packageId,
        packageDateId: booking.packageDateId,
        roomPreference: booking.roomPreference,
        specialRequestAddons: booking.specialRequestAddons,
      },
      rootDb,
    ).catch(() => null);
    const payLinkPkgLines = buildChatPackageInfoLines(payLinkSummary);
    const payLinkHoldLine =
      booking.capacityHoldExpiresAt &&
      !Number.isNaN(new Date(booking.capacityHoldExpiresAt).getTime())
        ? `• Payment Hold: Complete payment by ${new Date(booking.capacityHoldExpiresAt).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos" })} WAT to keep your slot.`
        : null;
    const payLinkAddons = parseBookingSpecialRequestSnapshots(booking.specialRequestAddons);
    const payLinkAddonLine = payLinkAddons.length
      ? `• Special Upgrades: ${payLinkAddons.map((a) => formatAddonLabel(a)).join(", ")}`
      : "";
    const payLinkNote = typeof booking.specialRequests === "string" ? booking.specialRequests.trim() : "";
    const isMidDraft = hasStartedDraft(session);
    const buttons: Array<{ id: string; label: string; url?: string }> | undefined =
      session.channel === "telegram"
        ? [
            { id: "paystack_checkout", label: `💳 Pay ${formattedAmt} (Full Payment)`, url: checkout.checkoutUrl },
            ...(!isMidDraft ? [{ id: "/new", label: "➕ Register Another" }] : []),
          ]
        : !isMidDraft
          ? [{ id: "/new", label: "Register Another" }]
          : undefined;

    const updatedSession = !isMidDraft
      ? await persistQuickChoices(session, quickChoicesFromButtons(buttons))
      : session;

    return {
      session: updatedSession,
      deduped: false,
      reply: {
        text: [
          "💳 Paystack Payment Link Ready!",
          "• Merchant: Raudah Travels & Tours (Official)",
          `• Booking Ref: ${refLabel}`,
          `• Pilgrim: ${booking.fullName || "Pilgrim"}`,
          ...(packageName ? [`• Package: ${packageName}`] : []),
          ...payLinkPkgLines,
          ...(payLinkAddonLine ? [payLinkAddonLine] : []),
          ...(payLinkNote ? [`• Special Request: ${payLinkNote}`] : []),
          `• Full Amount: ${formattedAmt}`,
          ...(payLinkHoldLine ? [payLinkHoldLine] : []),
          "",
          checkout.checkoutUrl,
        ].join("\n"),
        buttons,
      },
    };
  } catch (err) {
    if (err instanceof ChannelPaystackError) {
      return {
        session,
        deduped: false,
        reply: { text: `⚠️ ${err.message}` },
      };
    }
    logger.warn({ err, bookingId: booking.id }, "Staff/Agent Paystack link generation failed");
    return {
      session,
      deduped: false,
      reply: { text: "⚠️ Could not generate a Paystack link right now. Please try again shortly." },
    };
  }
}

async function handleAgentSelfWalletPaymentAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  bookingRefOrId?: string,
  checkoutId?: string,
): Promise<AgentTurnResult> {
  if (actor.actorRole !== "agent" || !actor.isLinked || !actor.profileId || !actor.agentId) {
    return {
      session,
      deduped: false,
      reply: { text: "Only linked Travel Agents can pay directly from their Agent Wallet." },
    };
  }
  const target = bookingRefOrId?.trim();
  if (!target) {
    return {
      session,
      deduped: false,
      reply: { text: "Please specify a booking reference, e.g. /pay_my_wallet RDH-XXXX." },
    };
  }

  const booking = await findBookingByIdOrRef(target);
  if (!booking) {
    return {
      session,
      deduped: false,
      reply: { text: `Booking "${target}" was not found. Double-check the reference and try again.` },
    };
  }
  if (!booking.agentId || booking.agentId !== actor.agentId) {
    return {
      session,
      deduped: false,
      reply: { text: "You can only pay from your wallet for your own agency bookings." },
    };
  }

  const isMidDraft = hasStartedDraft(session);
  try {
    const result = await runOutsideTransaction(() =>
      payBookingFromOwnAgentWallet({
        bookingId: booking.id,
        agentProfileId: actor.profileId!,
        checkoutId,
      }),
    );

    await recordAudit(session.id, undefined, "agent_self_wallet_paid", `agent:${actor.profileId}`, {
      bookingId: booking.id,
      paymentId: result.payment.id,
      amount: result.amount,
      replayed: result.replayed,
    }).catch(() => {});

    const refLabel = result.booking.reference || booking.id.slice(0, 8);
    const buttons = !isMidDraft ? menuButtonsForRole(session.channel, actor, false) : undefined;
    const saved = !isMidDraft
      ? await persistQuickChoices(session, quickChoicesFromButtons(buttons))
      : session;

    const lines = result.replayed
      ? [
          `✅ Booking ${refLabel} was already paid in full from your Agent Wallet.`,
          ...(result.walletBalanceAfter !== null
            ? [`• Current Wallet Balance: ${formatBookingAmount(result.walletBalanceAfter)}`]
            : []),
        ]
      : [
          "🎉 Agent Wallet Payment Successful!",
          `• Booking Ref: ${refLabel}`,
          `• Pilgrim: ${result.booking.fullName || "Pilgrim"}`,
          `• Amount Debited: ${formatBookingAmount(result.amount)}`,
          ...(result.walletBalanceAfter !== null
            ? [`• Remaining Wallet Balance: ${formatBookingAmount(result.walletBalanceAfter)}`]
            : []),
          "• Status: Confirmed & Paid in Full",
          "",
          "Your Official Payment Receipt is being delivered to this chat.",
        ];

    return {
      session: saved,
      deduped: false,
      reply: {
        text: lines.join("\n"),
        buttons,
      },
    };
  } catch (err) {
    if (err instanceof WalletApprovalError) {
      const alreadyPaid = err.status === 409 && /already paid in full/i.test(err.message);
      const fallbackButtons = !isMidDraft
        ? [
            ...(alreadyPaid
              ? []
              : [
                  {
                    id: `agent_pay_paystack:${booking.id}`,
                    label:
                      session.channel === "whatsapp"
                        ? "Pay via Paystack Link"
                        : "💳 Pay via Paystack Link",
                  },
                ]),
            {
              id: "/new",
              label: session.channel === "whatsapp" ? "Register Another" : "➕ Register Another",
            },
          ]
        : undefined;
      const saved = !isMidDraft
        ? await persistQuickChoices(session, quickChoicesFromButtons(fallbackButtons))
        : session;
      return {
        session: saved,
        deduped: false,
        reply: {
          text: `⚠️ ${err.message}`,
          buttons: fallbackButtons,
        },
      };
    }
    logger.warn({ err, bookingId: booking.id }, "Agent self-wallet payment failed");
    return {
      session,
      deduped: false,
      reply: { text: "⚠️ Could not complete your Agent Wallet payment right now. Please try again." },
    };
  }
}

async function handleStaffRequestWalletAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  bookingRefOrId?: string,
): Promise<AgentTurnResult> {
  if (actor.actorRole !== "staff" || !actor.profileId) {
    return {
      session,
      deduped: false,
      reply: { text: "Only linked Staff members can request Agent Wallet approval." },
    };
  }
  const target = bookingRefOrId?.trim();
  if (!target) {
    return {
      session,
      deduped: false,
      reply: { text: "Please specify a booking reference, e.g. /request_wallet RDH-XXXX." },
    };
  }

  const booking = await findBookingByIdOrRef(target);
  if (!actor.canChargeApprovedWallet) {
    const isMidDraft = hasStartedDraft(session);
    const buttons =
      booking && !isMidDraft
        ? [{ id: `pay_paystack:${booking.id}`, label: "Send Paystack Link" }]
        : undefined;
    const saved = !isMidDraft
      ? await persistQuickChoices(session, quickChoicesFromButtons(buttons))
      : session;
    return {
      session: saved,
      deduped: false,
      reply: {
        text: "You need both Register Pilgrim and Payments permissions to request Agent Wallet approval. Tap 1 for a Paystack link instead.",
        buttons,
      },
    };
  }

  if (!booking) {
    return {
      session,
      deduped: false,
      reply: { text: `Booking "${target}" was not found. Double-check the reference and try again.` },
    };
  }

  try {
    const result = await runOutsideTransaction(() =>
      requestBookingWalletApproval({
        bookingId: booking.id,
        staffProfileId: actor.profileId!,
        staffRole: actor.profileRole || "staff",
      }),
    );

    const agentRow = booking.agentId
      ? await rootDb.query.agentsTable.findFirst({
          where: eq(agentsTable.id, booking.agentId),
          columns: { businessName: true, companyName: true, agentCode: true },
        })
      : null;

    const agentName = agentRow ? agentDisplayName(agentRow) : "Travel Agent";
    const refLabel = result.booking.reference || booking.id.slice(0, 8);
    const amountNgn = Math.max(0, Number(result.booking.totalPrice || 0) - Number(result.booking.amountPaid || 0));
    const channels = result.notifiedChannels || [];
    const deliveryLine = channels.length
      ? `Notified in ${channels.map((c) => (c === "whatsapp" ? "WhatsApp" : c === "telegram" ? "Telegram" : c)).join(" & ")} + Agent Portal.`
      : "Waiting in Agent Portal → Wallet.";

    const isMidDraft = hasStartedDraft(session);
    const buttons = !isMidDraft
      ? [
          { id: `pay_paystack:${booking.id}`, label: session.channel === "whatsapp" ? "Switch to Paystack Link" : "💳 Switch to Paystack Link" },
          { id: "/approvals", label: session.channel === "whatsapp" ? "Wallet Approvals" : "🏦 Wallet Approvals" },
          { id: "/new", label: session.channel === "whatsapp" ? "Register Another" : "➕ Register Another" },
        ]
      : undefined;
    const saved = !isMidDraft
      ? await persistQuickChoices(session, quickChoicesFromButtons(buttons))
      : session;

    return {
      session: saved,
      deduped: false,
      reply: {
        text: [
          `🏦 Agent Wallet Approval Requested for ${agentName} (${refLabel} · ${formatNaira(amountNgn)}).`,
          deliveryLine,
          "We'll alert you right here the moment they approve!",
        ].join("\n"),
        buttons,
      },
    };
  } catch (err) {
    if (err instanceof WalletApprovalError) {
      const isMidDraft = hasStartedDraft(session);
      const buttons = !isMidDraft
        ? [{ id: `pay_paystack:${booking.id}`, label: "Send Paystack Link Instead" }]
        : undefined;
      const saved = !isMidDraft
        ? await persistQuickChoices(session, quickChoicesFromButtons(buttons))
        : session;
      return {
        session: saved,
        deduped: false,
        reply: { text: `⚠️ ${err.message}`, buttons },
      };
    }
    logger.warn({ err, bookingId: booking.id }, "Staff request wallet approval failed");
    return {
      session,
      deduped: false,
      reply: { text: "⚠️ Could not send the Agent Wallet approval request right now. Please try again." },
    };
  }
}

async function renderAgentWalletReviewPrompt(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  booking: typeof bookingsTable.$inferSelect,
  warningHeader?: string,
): Promise<AgentTurnResult> {
  const balanceNgn = Math.max(0, Math.round((Number(booking.totalPrice || 0) - Number(booking.amountPaid || 0)) * 100) / 100);
  if (!requestedWallet(booking) || balanceNgn <= 0) {
    return {
      session,
      deduped: false,
      reply: { text: "There is no active Agent Wallet approval request for this booking." },
    };
  }

  const liveSnapshot = approvalSnapshot(booking);
  const [pkgRow, staffRow, walletRow] = await Promise.all([
    booking.packageId
      ? rootDb.query.packagesTable.findFirst({
          where: eq(packagesTable.id, booking.packageId),
          columns: { name: true },
        })
      : Promise.resolve(null),
    booking.registeredByStaffId
      ? rootDb.query.profilesTable.findFirst({
          where: eq(profilesTable.id, booking.registeredByStaffId),
          columns: { fullName: true },
        })
      : Promise.resolve(null),
    booking.agentId
      ? rootDb.query.agentWalletsTable.findFirst({
          where: eq(agentWalletsTable.agentId, booking.agentId),
          columns: { balance: true },
        })
      : Promise.resolve(null),
  ]);

  await recordAudit(session.id, undefined, "wallet_approval_requested", `agent:${actor.profileId}`, {
    bookingId: booking.id,
    snapshot: liveSnapshot,
    staffId: booking.registeredByStaffId,
    agentId: booking.agentId,
    amount: balanceNgn,
    channel: session.channel,
    channelUserId: session.channelUserId,
  });

  const snap16 = liveSnapshot.slice(0, 16);
  const refLabel = booking.reference || booking.id.slice(0, 8);
  const walletBal = walletRow ? Number(walletRow.balance || 0) : 0;
  const lowBalNote =
    walletBal < balanceNgn
      ? `⚠️ Note: Your current wallet balance (${formatBookingAmount(walletBal)}) is below ${formatBookingAmount(balanceNgn)}. Please fund your wallet before staff charges.`
      : "";

  const isMidDraft = hasStartedDraft(session);
  const buttons =
    session.channel === "telegram"
      ? [
          { id: `wa_app:${booking.id}:${snap16}`, label: `✅ Approve ${formatNaira(balanceNgn)} (1 hr)` },
          { id: `wa_dec:${booking.id}`, label: "❌ Decline" },
        ]
      : !isMidDraft
        ? [
            { id: `wa_app:${booking.id}:${snap16}`, label: `Approve ${formatNaira(balanceNgn)} (1 hr)` },
            { id: `wa_dec:${booking.id}`, label: "Decline" },
          ]
        : undefined;

  const saved = !isMidDraft
    ? await persistQuickChoices(session, quickChoicesFromButtons(buttons))
    : session;

  const reviewAddons = parseBookingSpecialRequestSnapshots(booking.specialRequestAddons);
  const reviewAddonLine = reviewAddons.length
    ? `• Special Upgrades: ${reviewAddons.map((a) => formatAddonLabel(a)).join(", ")}`
    : "";
  const reviewSpecialNote = typeof booking.specialRequests === "string" ? booking.specialRequests.trim() : "";

  return {
    session: saved,
    deduped: false,
    reply: {
      text: [
        ...(warningHeader ? [warningHeader, ""] : []),
        "🏦 Review Agent Wallet Debit Request",
        `• Booking Ref: ${refLabel}`,
        `• Pilgrim: ${booking.fullName || "Pilgrim"}`,
        ...(booking.passportNumber ? [`• Passport No.: ${maskedPassport(booking.passportNumber)}`] : []),
        ...(pkgRow?.name ? [`• Package: ${pkgRow.name}`] : []),
        ...(reviewAddonLine ? [reviewAddonLine] : []),
        ...(reviewSpecialNote ? [`• Special Request: ${reviewSpecialNote}`] : []),
        ...(staffRow?.fullName ? [`• Registered by Staff: ${staffRow.fullName}`] : []),
        `• Full Amount to Debit: ${formatBookingAmount(balanceNgn)}`,
        `• Current Wallet Balance: ${formatBookingAmount(walletBal)}`,
        ...(lowBalNote ? ["", lowBalNote] : []),
        "",
        session.channel === "telegram"
          ? "Tap below to approve for 1 hour or decline."
          : `Reply /approve_wallet ${refLabel} to confirm approval for 1 hour, or /decline_wallet ${refLabel} to decline.`,
        `For a different duration, send /approve_wallet ${refLabel} 15m or replace 15m with 6h or 24h.`,
      ].join("\n"),
      buttons,
    },
  };
}

async function handleAgentApproveWalletAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  bookingRefOrId?: string,
  durationToken?: string,
  expectedSnapPrefix?: string,
  isButtonCallback = false,
): Promise<AgentTurnResult> {
  if (actor.actorRole !== "agent" || !actor.profileId) {
    return {
      session,
      deduped: false,
      reply: { text: "Only a linked Travel Agent account can approve wallet debit requests." },
    };
  }
  const target = bookingRefOrId?.trim();
  if (!target) {
    return {
      session,
      deduped: false,
      reply: { text: "Please include the booking reference, e.g. /approve_wallet RDH-XXXX (or send /approvals to list pending requests)." },
    };
  }

  const durationMap: Record<string, { minutes: number; label: string }> = {
    "15m": { minutes: 15, label: "15 min" },
    "1h": { minutes: 60, label: "1 hr" },
    "6h": { minutes: 360, label: "6 hrs" },
    "24h": { minutes: 1440, label: "24 hrs" },
  };
  const { minutes, label: durationLabel } = durationMap[(durationToken || "1h").toLowerCase()] ?? {
    minutes: 60,
    label: "1 hr",
  };

  const booking = await findBookingByIdOrRef(target);
  if (!booking) {
    return {
      session,
      deduped: false,
      reply: { text: `Booking "${target}" was not found. Send /approvals to see your pending wallet requests.` },
    };
  }
  if (!actor.agentId || booking.agentId !== actor.agentId) {
    return {
      session,
      deduped: false,
      reply: { text: "That booking is not linked to your Travel Agency." },
    };
  }

  // Look up the exact 64-char snapshot previously delivered to THIS chat (TOCTOU protection)
  const [auditRow] = await db
    .select()
    .from(aiRegistrationAuditTable)
    .where(
      and(
        eq(aiRegistrationAuditTable.event, "wallet_approval_requested"),
        sql`${aiRegistrationAuditTable.metadata}->>'bookingId' = ${booking.id}`,
        sql`${aiRegistrationAuditTable.metadata}->>'snapshot' IS NOT NULL`,
        sql`${aiRegistrationAuditTable.metadata}->>'channel' = ${session.channel}`,
        sql`${aiRegistrationAuditTable.metadata}->>'channelUserId' = ${session.channelUserId}`,
      ),
    )
    .orderBy(desc(aiRegistrationAuditTable.createdAt))
    .limit(1);

  const rawSnap = (auditRow?.metadata as Record<string, unknown> | null)?.snapshot;
  const capturedSnapshot =
    typeof rawSnap === "string" && /^[0-9a-f]{64}$/i.test(rawSnap) ? rawSnap : null;

  if (!capturedSnapshot) {
    return renderAgentWalletReviewPrompt(session, actor, booking);
  }

  // For callback buttons (`wa_app:<bookingId>:<snap16>`), require exact 16-hex snapshot prefix match
  if (isButtonCallback) {
    const cleanPrefix = expectedSnapPrefix?.trim().toLowerCase() ?? "";
    if (!cleanPrefix || !capturedSnapshot.toLowerCase().startsWith(cleanPrefix)) {
      return renderAgentWalletReviewPrompt(
        session,
        actor,
        booking,
        cleanPrefix
          ? "⚠️ This approval button is outdated because booking details changed. Please review the latest details below:"
          : undefined,
      );
    }
  }

  try {
    const approved = await runOutsideTransaction(() =>
      approveWalletBooking({
        bookingId: booking.id,
        actorProfileId: actor.profileId!,
        snapshot: capturedSnapshot,
        minutes,
      }),
    );
    const refLabel = approved.booking.reference || booking.id.slice(0, 8);
    const pilgrimLabel = approved.booking.fullName || booking.fullName || "Pilgrim";
    return {
      session,
      deduped: false,
      reply: {
        text: `✅ Approved ${formatNaira(approved.amount)} for ${pilgrimLabel} (${refLabel}) · Valid for ${durationLabel} · Send /revoke_wallet ${refLabel} anytime before staff charges.`,
      },
    };
  } catch (err) {
    if (err instanceof WalletApprovalError) {
      if (/changed/i.test(err.message)) {
        const fresh = await findBookingByIdOrRef(booking.id);
        if (fresh && requestedWallet(fresh) && Number(fresh.totalPrice) > Number(fresh.amountPaid)) {
          return renderAgentWalletReviewPrompt(
            session,
            actor,
            fresh,
            "⚠️ Booking details changed since the request was sent. Please review the latest details before approving:",
          );
        }
      }
      return {
        session,
        deduped: false,
        reply: { text: `⚠️ ${err.message}` },
      };
    }
    logger.warn({ err, bookingId: booking.id }, "Agent wallet approval failed");
    return {
      session,
      deduped: false,
      reply: { text: "⚠️ Could not complete the wallet approval right now. Please try again." },
    };
  }
}

async function handleAgentDeclineWalletAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  bookingRefOrId?: string,
): Promise<AgentTurnResult> {
  if (actor.actorRole !== "agent" || !actor.profileId) {
    return {
      session,
      deduped: false,
      reply: { text: "Only a linked Travel Agent account can decline wallet debit requests." },
    };
  }
  const target = bookingRefOrId?.trim();
  if (!target) {
    return {
      session,
      deduped: false,
      reply: { text: "Please specify a booking reference, e.g. /decline_wallet RDH-XXXX." },
    };
  }
  const booking = await findBookingByIdOrRef(target);
  if (!booking || !actor.agentId || booking.agentId !== actor.agentId) {
    return {
      session,
      deduped: false,
      reply: { text: "That booking was not found on your Travel Agency account." },
    };
  }
  try {
    await runOutsideTransaction(() =>
      declineWalletBooking({
        bookingId: booking.id,
        actorProfileId: actor.profileId!,
      }),
    );
    const refLabel = booking.reference || booking.id.slice(0, 8);
    return {
      session,
      deduped: false,
      reply: {
        text: `❌ Declined wallet approval for ${booking.fullName || "Pilgrim"} (${refLabel}). Staff has been notified and can send a Paystack link instead.`,
      },
    };
  } catch (err) {
    if (err instanceof WalletApprovalError) {
      return { session, deduped: false, reply: { text: `⚠️ ${err.message}` } };
    }
    logger.warn({ err, bookingId: booking.id }, "Agent decline wallet approval failed");
    return {
      session,
      deduped: false,
      reply: { text: "⚠️ Could not decline that wallet request right now. Please try again." },
    };
  }
}

async function handleAgentRevokeWalletAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  bookingRefOrId?: string,
): Promise<AgentTurnResult> {
  if (actor.actorRole !== "agent" || !actor.profileId) {
    return {
      session,
      deduped: false,
      reply: { text: "Only a linked Travel Agent account can revoke wallet approvals." },
    };
  }
  const target = bookingRefOrId?.trim();
  if (!target) {
    return {
      session,
      deduped: false,
      reply: { text: "Please specify a booking reference, e.g. /revoke_wallet RDH-XXXX." },
    };
  }
  const booking = await findBookingByIdOrRef(target);
  if (!booking || !actor.agentId || booking.agentId !== actor.agentId) {
    return {
      session,
      deduped: false,
      reply: { text: "That booking was not found on your Travel Agency account." },
    };
  }
  try {
    await runOutsideTransaction(() =>
      revokeWalletBooking({
        bookingId: booking.id,
        actorProfileId: actor.profileId!,
      }),
    );
    const refLabel = booking.reference || booking.id.slice(0, 8);
    return {
      session,
      deduped: false,
      reply: {
        text: `↩️ Wallet approval revoked for ${booking.fullName || "Pilgrim"} (${refLabel}). Staff can no longer charge your wallet for this booking.`,
      },
    };
  } catch (err) {
    if (err instanceof WalletApprovalError) {
      return { session, deduped: false, reply: { text: `⚠️ ${err.message}` } };
    }
    logger.warn({ err, bookingId: booking.id }, "Agent revoke wallet approval failed");
    return {
      session,
      deduped: false,
      reply: { text: "⚠️ Could not revoke that wallet approval right now. Please try again." },
    };
  }
}

async function handleStaffChargeWalletAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  approvalIdOrRef?: string,
  isApprovalId = false,
): Promise<AgentTurnResult> {
  if (actor.actorRole !== "staff" || !actor.profileId) {
    return {
      session,
      deduped: false,
      reply: { text: "Only linked Staff members can charge approved Agent wallets." },
    };
  }
  if (!actor.canChargeApprovedWallet) {
    return {
      session,
      deduped: false,
      reply: { text: "You need both Register Pilgrim and Payments permissions to charge an approved Agent Wallet." },
    };
  }
  const target = approvalIdOrRef?.trim();
  if (!target) {
    return {
      session,
      deduped: false,
      reply: { text: "Please specify a booking reference, e.g. /pay_wallet RDH-XXXX (or send /approvals to view ready bookings)." },
    };
  }

  let bookingId: string | undefined;
  let approvalId: string | undefined;

  if (isApprovalId) {
    const [row] = await rootDb
      .select({ id: walletApprovalsTable.id, bookingId: walletApprovalsTable.bookingId })
      .from(walletApprovalsTable)
      .where(eq(walletApprovalsTable.id, target))
      .limit(1);
    if (!row) {
      return {
        session,
        deduped: false,
        reply: { text: "⚠️ That wallet approval was not found or has expired. Send /approvals to check active approvals." },
      };
    }
    bookingId = row.bookingId;
    approvalId = row.id;
  } else {
    const items = await runOutsideTransaction(() =>
      listWalletApprovalsForActor({ id: actor.profileId!, role: actor.profileRole || "staff" }),
    );
    const matched = items.find(
      (item) =>
        item.approvalId &&
        ((item.reference && item.reference.toUpperCase() === target.toUpperCase()) ||
          item.bookingId === target),
    );
    if (!matched || !matched.approvalId) {
      return {
        session,
        deduped: false,
        reply: {
          text: `⚠️ No active Agent wallet approval found for ${target}. Ask the agent to approve first, or send /approvals to view ready bookings.`,
        },
      };
    }
    bookingId = matched.bookingId;
    approvalId = matched.approvalId;
  }

  try {
    const charged = await runOutsideTransaction(() =>
      chargeApprovedWalletBooking({
        bookingId: bookingId!,
        staffProfileId: actor.profileId!,
        staffRole: actor.profileRole || "staff",
        approvalId: approvalId!,
      }),
    );

    const amountPaid = Number(charged.payment.amount || 0);
    const refLabel = charged.booking.reference || bookingId!.slice(0, 8);
    const statusWord = charged.booking.status === "confirmed" ? "CONFIRMED" : String(charged.booking.status || "CONFIRMED").toUpperCase();

    const isMidDraft = hasStartedDraft(session);
    const buttons = !isMidDraft ? menuButtonsForRole(session.channel, actor, false) : undefined;
    const saved = !isMidDraft
      ? await persistQuickChoices(session, quickChoicesFromButtons(buttons))
      : session;

    return {
      session: saved,
      deduped: false,
      reply: {
        text: [
          `✅ Wallet Charged! ${formatNaira(amountPaid)} deducted from ${charged.agentName}'s wallet. Booking ${refLabel} is now ${statusWord}. ${charged.replayed ? "(Already processed — no duplicate debit.)" : "Receipts sent!"}`,
          ...(charged.booking.fullName ? [`• Pilgrim: ${charged.booking.fullName}`] : []),
        ].join("\n"),
        buttons,
      },
    };
  } catch (err) {
    if (err instanceof WalletApprovalError) {
      return {
        session,
        deduped: false,
        reply: { text: `⚠️ ${err.message}` },
      };
    }
    logger.warn({ err, bookingId, approvalId }, "Staff charge approved wallet failed");
    return {
      session,
      deduped: false,
      reply: { text: "⚠️ Could not charge the Agent wallet right now. Please try again." },
    };
  }
}

async function handleListWalletApprovalsAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
): Promise<AgentTurnResult> {
  session = await patchTransientSessionData(session, CLEAR_MODAL_FLAGS_PATCH);
  if (!actor.isLinked || !actor.profileId) {
    return {
      session,
      deduped: false,
      reply: { text: "Wallet approvals are available for linked Travel Agents and authorized Staff accounts." },
    };
  }
  if (actor.actorRole === "staff" && !actor.canChargeApprovedWallet) {
    return {
      session,
      deduped: false,
      reply: { text: "You need both Register Pilgrim and Payments permissions to manage Agent Wallet approvals." },
    };
  }
  if (actor.actorRole !== "agent" && actor.actorRole !== "staff") {
    return {
      session,
      deduped: false,
      reply: { text: "Wallet approvals are available for linked Travel Agents and authorized Staff accounts." },
    };
  }

  const items = await runOutsideTransaction(() =>
    listWalletApprovalsForActor({ id: actor.profileId!, role: actor.profileRole! }),
  );
  const isMidDraft = hasStartedDraft(session);

  if (actor.actorRole === "agent") {
    if (!items.length) {
      const buttons = !isMidDraft ? menuButtonsForRole(session.channel, actor, false) : undefined;
      const saved = !isMidDraft
        ? await persistQuickChoices(session, quickChoicesFromButtons(buttons))
        : session;
      return {
        session: saved,
        deduped: false,
        reply: {
          text: "You have no pending or active Agent Wallet approval requests right now.",
          buttons,
        },
      };
    }

    const shown = items.slice(0, 10);
    const lines = [
      "🏦 Your Agent Wallet Approval Requests:",
      "",
      ...shown.map((item, idx) => {
        const ref = item.reference || item.bookingId.slice(0, 8);
        const statusLine = item.approvalId
          ? `✅ Approved (expires ${formatExpiryTime(item.expiresAt)}) — /revoke_wallet ${ref}`
          : `⏳ Pending — /approve_wallet ${ref} · /decline_wallet ${ref}`;
        return `${idx + 1}. ${item.name || "Pilgrim"} (${ref}) · ${item.packageName} · ${formatNaira(item.amount)} · Staff: ${item.staff}\n   ${statusLine}`;
      }),
    ];

    const pendingItems = shown.filter((i) => !i.approvalId).slice(0, 3);
    const buttons =
      session.channel === "telegram" && pendingItems.length
        ? pendingItems.map((item) => ({
            id: `wa_app:${item.bookingId}:${item.snapshot.slice(0, 16)}`,
            label: `✅ Approve ${item.reference || item.bookingId.slice(0, 8)} (${formatNaira(item.amount)})`,
          }))
        : undefined;

    return {
      session,
      deduped: false,
      reply: {
        text: lines.join("\n"),
        buttons,
      },
    };
  }

  // Staff view: Agent-approved bookings ready to charge
  const ready = items.filter((i) => Boolean(i.approvalId));
  if (!ready.length) {
    const buttons = !isMidDraft ? menuButtonsForRole(session.channel, actor, false) : undefined;
    const saved = !isMidDraft
      ? await persistQuickChoices(session, quickChoicesFromButtons(buttons))
      : session;
    return {
      session: saved,
      deduped: false,
      reply: {
        text: "No Agent-approved wallet bookings are ready to charge right now.",
        buttons,
      },
    };
  }

  const shown = ready.slice(0, 5);
  const lines = [
    "🏦 Agent-Approved Wallet Bookings Ready to Charge:",
    "",
    ...shown.map((item, idx) => {
      const ref = item.reference || item.bookingId.slice(0, 8);
      return `${idx + 1}. ${item.name || "Pilgrim"} (${ref}) · ${item.business} · ${item.packageName} · ${formatNaira(item.amount)} — /pay_wallet ${ref}`;
    }),
    "",
    session.channel === "telegram"
      ? "Tap a booking below to charge the Agent's wallet now."
      : !isMidDraft
        ? "Reply with a number (e.g. 1) or send /pay_wallet <REF> to charge now."
        : "Send /pay_wallet <REF> to charge now.",
  ];

  const tgButtons =
    session.channel === "telegram"
      ? shown.map((item) => ({
          id: `pay_wal:${item.approvalId}`,
          label: `💳 Charge ${item.reference || item.bookingId.slice(0, 8)} (${formatNaira(item.amount)})`,
        }))
      : undefined;

  const waChoices: QuickChoice[] | undefined =
    session.channel === "whatsapp" && !isMidDraft
      ? shown.map((item, idx) => ({
          key: String(idx + 1),
          action: `pay_wal:${item.approvalId}`,
        }))
      : undefined;

  const saved = !isMidDraft ? await persistQuickChoices(session, waChoices) : session;
  return {
    session: saved,
    deduped: false,
    reply: {
      text: lines.join("\n"),
      buttons: tgButtons,
      suppressButtonMenu: session.channel === "whatsapp" ? true : undefined,
    },
  };
}

/* ── Cross-Department Booking Collaboration Hub (Linked Staff / Admin) ─────── */

const STAFF_ONLY_COLLAB_MSG =
  "Booking Hub commands are available to linked FlyRaudah Staff accounts. Connect your Staff account via Admin Portal → WhatsApp & Telegram Desk.";

const STAFF_NO_DEPT_COLLAB_MSG =
  "⚠️ Your Staff account does not have operational department permissions to access the Booking Hub. Ask an Admin to grant a department permission.";

/* ── Optional Special Requests & Upgrades Helpers ─────────────────────────── */

interface EligibleSpecialAddonsResult {
  pkg: { id: string; name: string; price: string | number; type?: string | null; pricingOverrides?: unknown } | null;
  addons: SpecialRequestAddonConfig[];
  includesRoom: boolean;
}

async function getEligibleSpecialAddons(
  packageId?: string | null,
): Promise<EligibleSpecialAddonsResult> {
  if (!packageId || packageId === "staff_assign") {
    return { pkg: null, addons: [], includesRoom: false };
  }
  const pkg = (await availablePackages()).find((p) => p.id === packageId);
  if (!pkg) {
    return { pkg: null, addons: [], includesRoom: false };
  }
  const includesRoom = packageIncludesRoom(pkg.type ?? "");
  const catalog = await getSpecialRequestAddons(db);
  const addons = packageAddons(catalog, pkg.name).filter(
    (item) => item.enabled && (includesRoom || item.id !== roomUpgrade.id),
  );
  return { pkg, addons, includesRoom };
}

function sanitizeAddonIdsForPackage(
  rawIds: unknown,
  eligibleAddons: SpecialRequestAddonConfig[],
): string[] {
  if (!Array.isArray(rawIds) || rawIds.length === 0 || eligibleAddons.length === 0) {
    return [];
  }
  const allowed = new Set(eligibleAddons.map((a) => a.id));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawIds) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (id && allowed.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

async function pruneAddonsForPackage(
  rawIds: unknown,
  nextPackageId?: string | null,
): Promise<string[] | undefined> {
  if (!Array.isArray(rawIds) || rawIds.length === 0) return undefined;
  if (!nextPackageId || nextPackageId === "staff_assign") return undefined;
  const { addons } = await getEligibleSpecialAddons(nextPackageId);
  const kept = sanitizeAddonIdsForPackage(rawIds, addons);
  return kept.length > 0 ? kept : undefined;
}

function addonMenuKey(addons: SpecialRequestAddonConfig[]) {
  return createHash("sha256").update(JSON.stringify(addons.map(a => [a.id, a.name, a.price]))).digest("hex");
}

function addonAction(id: string) {
  const action = "sr_toggle:" + id;
  return Buffer.byteLength(action) <= 64 ? action : "sr_long:" + createHash("sha256").update(id).digest("hex").slice(0, 32);
}

async function renderSpecialRequestPicker(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  feedback?: string,
): Promise<AgentTurnResult> {
  const rawData = (session.collectedData as Record<string, unknown>) || {};
  const packageId = typeof rawData.packageId === "string" ? rawData.packageId : null;
  const { pkg, addons, includesRoom } = await getEligibleSpecialAddons(packageId);
  const selectedIds = sanitizeAddonIdsForPackage(rawData.specialRequestAddonIds, addons);
  const selectedSet = new Set(selectedIds);
  const resolved = resolveSelectedSpecialRequests(addons, selectedIds, pkg?.name);
  const currentNote = typeof rawData.specialRequests === "string" ? rawData.specialRequests.trim() : "";

  const updated = await mergeCollectedData(session.id, {
    awaitingSpecialRequest: true,
    awaitingFlightDate: undefined,
    flightDatePage: undefined,
    upgradeMenu: addonMenuKey(addons),
    displayedQuote: undefined,
    awaitingAgentSelect: undefined,
    awaitingBulkCount: undefined,
    confirmed: false,
    quickChoices: undefined,
    lastFeedback: undefined,
    specialRequestAddonIds: selectedIds.length > 0 ? selectedIds : undefined,
  });

  const isTg = session.channel === "telegram";
  const hasAnything = selectedIds.length > 0 || Boolean(currentNote);

  const lines: string[] = [
    ...(feedback ? [feedback, ""] : []),
    `✨ Optional Special Requests & Upgrades${pkg ? ` · ${pkg.name}` : ""}`,
  ];

  if (addons.length > 0) {
    lines.push("", "Available Upgrades (per pilgrim):");
    addons.forEach((addon, idx) => {
      const checked = selectedSet.has(addon.id) ? "☑️" : "☐";
      const priceTag = addon.price > 0 ? `+${formatNaira(addon.price)}` : "Included";
      const desc = addon.description ? ` — ${addon.description}` : "";
      lines.push(`${idx + 1}. ${checked} ${addon.name} (${priceTag})${desc}`);
    });
    if (includesRoom) {
      lines.push("(Standard 4-person shared room is already included at ₦0.)");
    }
    if (resolved.perPilgrimTotalNgn > 0) {
      lines.push(`Selected Upgrades Total: +${formatNaira(resolved.perPilgrimTotalNgn)}`);
    }
  } else {
    lines.push(
      "",
      pkg
        ? "No paid upgrades are currently configured for this package — you can still add a note below."
        : "Paid upgrades (like 2-Person Room or Speed Train) appear after you pick a package — you can still add a note below.",
    );
  }

  lines.push("", `Special Note: ${currentNote || "None"}`);

  if (isTg) {
    lines.push(
      "",
      addons.length > 0
        ? "Tap any upgrade below to add/remove it, type any note (e.g. wheelchair access, dietary/medical need), or tap Done when ready."
        : "Type any note (e.g. wheelchair access, dietary/medical need), or tap Done when ready.",
    );
  } else {
    lines.push(
      "",
      ...(addons.length > 0
        ? ["• Reply a number (e.g. 1 or 1,2) to add/remove an upgrade"]
        : []),
      "• Or type any note (e.g. Wheelchair access, diabetic meal, medical need)",
      `• Reply 0 (Done) to return to summary${hasAnything ? " · Reply 'clear' to remove all" : ""}`,
    );
  }

  const buttons = isTg
    ? [
        ...addons.map((addon) => ({
          id: addonAction(addon.id),
          label: `${selectedSet.has(addon.id) ? "☑️" : "☐"} ${formatAddonLabel(addon)}`,
        })),
        ...(hasAnything ? [{ id: "sr_clear", label: "🧹 Clear All Special Requests" }] : []),
        { id: "sr_done", label: "✅ Done — Back to Summary" },
      ]
    : undefined;

  return {
    session: updated,
    deduped: false,
    reply: {
      text: lines.join("\n"),
      buttons,
      suppressButtonMenu: !isTg ? true : undefined,
    },
  };
}

async function handleSpecialRequestInput(
  session: AiRegistrationSession,
  rawInput: string,
  actor: ResolvedChannelActor,
): Promise<AgentTurnResult> {
  const trimmed = rawInput.trim();
  const data = (session.collectedData as Record<string, unknown>) || {};
  const packageId = typeof data.packageId === "string" ? data.packageId : null;
  const { addons } = await getEligibleSpecialAddons(packageId);
  const currentIds = sanitizeAddonIdsForPackage(data.specialRequestAddonIds, addons);

  // 1. Done / Exit panel -> return cleanly to Final Check (or current registration step)
  if (SR_DONE_RE.test(trimmed)) {
    const updated = await mergeCollectedData(session.id, {
      awaitingSpecialRequest: undefined,
      quickChoices: undefined,
      lastFeedback: undefined,
    });
    const built = await buildReplyWithChoices(updated, actor);
    const saved = await persistQuickChoices(updated, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
    return { session: saved, deduped: false, reply: built.reply };
  }

  // 2. Clear all upgrades + free-text note
  if (SR_CLEAR_RE.test(trimmed)) {
    const updated = await mergeCollectedData(session.id, {
      specialRequestAddonIds: undefined,
      specialRequests: undefined,
      confirmed: false,
    });
    return renderSpecialRequestPicker(updated, actor, "🧹 Cleared all special requests.");
  }

  if (data.upgradeMenu !== addonMenuKey(addons) && (SR_TOGGLE_CB_RE.test(trimmed) || /^\d/.test(trimmed))) {
    return renderSpecialRequestPicker(session, actor, "Upgrade options changed. Please choose again from this updated list.");
  }

  // 3. Telegram inline toggle button callback (sr_toggle:<addonId>)
  const cbMatch = trimmed.match(SR_TOGGLE_CB_RE);
  if (cbMatch) {
    const matchedAddon = addons.find((a) => addonAction(a.id) === trimmed);
    if (!matchedAddon) {
      return renderSpecialRequestPicker(
        session,
        actor,
        "That upgrade is not available for the selected package.",
      );
    }
    const exists = currentIds.includes(matchedAddon.id);
    if (!exists && currentIds.length >= 20)
      return renderSpecialRequestPicker(session, actor, "Select up to 20 upgrades. Remove one before adding another.");
    const nextIds = exists
      ? currentIds.filter((id) => id !== matchedAddon.id)
      : [...currentIds, matchedAddon.id];
    const updated = await mergeCollectedData(session.id, {
      specialRequestAddonIds: nextIds.length > 0 ? nextIds : undefined,
      confirmed: false,
    });
    return renderSpecialRequestPicker(
      updated,
      actor,
      exists ? `☐ Removed ${matchedAddon.name}.` : `☑️ Added ${formatAddonLabel(matchedAddon)}.`,
    );
  }

  // 4. WhatsApp numbered single or multi-select ("1", "1.", "2)", "1,2", "1 2", "1 & 2", "1 and 2")
  if (/^\d+[.)]?(?:[\s,&+]+(?:and[\s]+)?\d+[.)]?)*$/i.test(trimmed)) {
    if (addons.length === 0) {
      return renderSpecialRequestPicker(
        session,
        actor,
        "There are no numbered upgrades to toggle here — type a special note or reply 0 (Done).",
      );
    }
    const nums = Array.from(new Set((trimmed.match(/\d+/g) ?? []).map(Number)));
    const invalid = nums.filter((n) => !Number.isInteger(n) || n < 1 || n > addons.length);
    if (invalid.length > 0) {
      return renderSpecialRequestPicker(
        session,
        actor,
        `Please pick a number between 1 and ${addons.length}, type a note, or reply 0 (Done).`,
      );
    }
    const nextSet = new Set(currentIds);
    const changes: string[] = [];
    for (const num of nums) {
      const addon = addons[num - 1];
      if (!addon) continue;
      if (nextSet.has(addon.id)) {
        nextSet.delete(addon.id);
        changes.push(`Removed ${addon.name}`);
      } else {
        nextSet.add(addon.id);
        changes.push(`Added ${addon.name}`);
      }
    }
    if (nextSet.size > 20)
      return renderSpecialRequestPicker(session, actor, "Select up to 20 upgrades. Remove one before adding another.");
    const nextIds = addons.filter((a) => nextSet.has(a.id)).map((a) => a.id);
    const updated = await mergeCollectedData(session.id, {
      specialRequestAddonIds: nextIds.length > 0 ? nextIds : undefined,
      confirmed: false,
    });
    return renderSpecialRequestPicker(updated, actor, `✅ Updated: ${changes.join(" · ")}`);
  }

  // 5. Free-text special note (strip optional "request:" / "special:" prefix if user typed it)
  const noteMatch = trimmed.match(INLINE_SPECIAL_NOTE_RE);
  const noteText = (noteMatch ? noteMatch[1] : trimmed).trim();
  if (!noteText) {
    return renderSpecialRequestPicker(session, actor);
  }
  if (noteText.length > 2000) {
    return renderSpecialRequestPicker(
      session,
      actor,
      "Please keep your special request note under 2,000 characters.",
    );
  }
  const updated = await mergeCollectedData(session.id, {
    specialRequests: noteText,
    confirmed: false,
  });
  return renderSpecialRequestPicker(
    updated,
    actor,
    `✅ Special note saved: "${noteText}"`,
  );
}

/* ── Flight Schedule Selection (package_dates) ─────────────────────────────── */

interface OpenFlightDateRow {
  placesLeft?: number;
  placesScope?: string;
  flightNumber?: string | null;
  id: string;
  outbound: string;
  returnDate: string;
  outboundRoute: string | null;
  returnRoute: string | null;
  airline: string | null;
  islamicDate: string | null;
  islamicReturnDate: string | null;
}

const LAGOS_CALENDAR = new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Lagos" });

function lagosTodayIso(): string {
  return LAGOS_CALENDAR.format(new Date());
}

function titleCaseCity(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\b([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function formatFlightRoute(route: string | null | undefined): string | null {
  if (!route || !route.trim()) return null;
  const parts = route
    .split(/\s*[-–→>]+\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  return parts.map(titleCaseCity).join(" → ");
}

function extractDepartureCity(route: string | null | undefined): string | undefined {
  if (!route || !route.trim()) return undefined;
  const origin = route.split(/\s*[-–→>]+\s*/)[0]?.trim();
  return origin ? titleCaseCity(origin) : undefined;
}

function formatFlightScheduleLine(d: OpenFlightDateRow): string {
  const windowLabel =
    formatTravelWindow(d.outbound, d.returnDate) ||
    `${d.outbound} – ${d.returnDate}`;
  const route = formatFlightRoute(d.outboundRoute);
  const airline = [d.airline?.trim(), d.flightNumber].filter(Boolean).join(" ");
  const places = d.placesLeft == null ? null :
    `${d.placesLeft} ${d.placesScope} ${d.placesLeft === 1 ? "place" : "places"} left`;
  return [windowLabel, route, airline, places].filter(Boolean).join(" · ");
}

const FLIGHT_SELECTED = "✈️ Flight schedule selected:";

function selectedItinerary(d: OpenFlightDateRow) {
  const route = formatFlightRoute(d.returnRoute);
  const photo = aircraft(d.airline);
  const credit = photo === "aircraft" ? "" : "\nPhoto credits: https://flyraudah.com.ng/schedules/credits.html#" + photo;
  return formatFlightScheduleLine(d) + (route ? "\nReturn: " + route : "") + credit;
}

function flightDateAction(dateId: string): string {
  const direct = `fd_pick:${dateId}`;
  if (Buffer.byteLength(direct, "utf8") <= 64 && /^[A-Za-z0-9_-]+$/.test(dateId)) {
    return direct;
  }
  return `fd_long:${createHash("sha256").update(dateId).digest("hex").slice(0, 32)}`;
}

function formatFlightButtonLabel(d: OpenFlightDateRow): string {
  const dep = formatShortTravelDate(d.outbound)?.replace(/\s+\d{4}$/, "") || d.outbound;
  const ret = formatShortTravelDate(d.returnDate)?.replace(/\s+\d{4}$/, "") || d.returnDate;
  const route = formatFlightRoute(d.outboundRoute);
  if (d.airline && d.flightNumber) return `${d.flightNumber} · ${d.airline} · ${route || dep}`.slice(0, 44);
  if (d.airline) return `${dep} · ${d.airline} · ${route || ret}`.slice(0,44);
  const base = route ? `✈️ ${dep}–${ret} · ${route}` : `✈️ ${dep}–${ret}`;
  return base.length > 44 ? `${base.slice(0, 41)}...` : base;
}

async function getAvailableFlightDates(packageId: string | null | undefined, minPlaces = 1): Promise<{
  pkg: { id: string; name: string; type: string; price: string; departureDate: string; returnDate: string; inclusions: string[]; flightRequired: boolean } | null;
  dates: OpenFlightDateRow[];
  groupFull?: boolean;
}> {
  if (!packageId || packageId === "staff_assign") {
    return { pkg: null, dates: [] };
  }
  const pkg = await db.query.packagesTable.findFirst({
    where: eq(packagesTable.id, packageId),
    columns: { id: true, name: true, type: true, price: true, capacity: true, currentBookings: true, isActive: true, status: true,
      countdownEnabled: true, countdownExpiry: true, departureDate: true, returnDate: true, inclusions: true, flightScheduleIds: true, flightRequired: true },
  });
  if (!pkg || !isPublishedPackage(pkg) || isRegistrationClosed(pkg)) return { pkg: null, dates: [] };

  const today = lagosTodayIso();
  const rows = await db
    .select({
      id: packageDatesTable.id,
      capacity: packageDatesTable.capacity,
      outbound: packageDatesTable.outbound,
      returnDate: packageDatesTable.returnDate,
      outboundRoute: packageDatesTable.outboundRoute,
      returnRoute: packageDatesTable.returnRoute,
      airline: packageDatesTable.airline,
      flightNumber: packageDatesTable.flightNumber,
      islamicDate: packageDatesTable.islamicDate,
      islamicReturnDate: packageDatesTable.islamicReturnDate,
    })
    .from(packageDatesTable)
    .where(
      and(
        eq(packageDatesTable.status, "open"),
        sql`${packageDatesTable.outbound} >= ${today}`,
        sql`${packageDatesTable.returnDate} >= ${packageDatesTable.outbound}`,
        packageFlightScope(pkg),
      ),
    )
    .orderBy(
      asc(packageDatesTable.outbound),
      asc(packageDatesTable.returnDate),
      asc(packageDatesTable.createdAt),
    );

  const withPlaces = await scheduleAvailability(db, rows);
  const dates = rows.map(row => withPlaces(pkg, row)).filter(d => !("placesLeft" in d) || Number(d.placesLeft) >= minPlaces);
  return { pkg, dates, groupFull: (pkg.flightRequired || rows.length > 0) && !dates.length };
}

const GROUP_FULL_PATCH = {
  packageId: undefined, packageDateId: undefined, packageDateSkipped: undefined, departureCity: undefined,
  awaitingFlightDate: undefined, flightDatePage: undefined, flightDateMenu: undefined,
  specialRequestAddonIds: undefined, displayedQuote: undefined, confirmed: false,
  packagePage: 0, quickChoices: undefined,
  lastFeedback: "No listed departure has enough places for this booking. Choose another package or send /human for help.",
};

async function reopenGroupPackages(session: AiRegistrationSession, actor: ResolvedChannelActor): Promise<AgentTurnResult> {
  const updated = await mergeCollectedData(session.id, GROUP_FULL_PATCH);
  const built = await buildReplyWithChoices(updated, actor);
  const saved = await persistQuickChoices(updated, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
  return { session: saved, deduped: false, reply: built.reply };
}

async function resolvePackageDatePatch(packageId: string, minPlaces = 1): Promise<{
  patch: Record<string, unknown>;
}> {
  const { dates, groupFull } = await getAvailableFlightDates(packageId, minPlaces);
  if (groupFull) return { patch: GROUP_FULL_PATCH };
  if (dates.length === 0) {
    return {
      patch: {
        packageDateId: undefined,
        departureCity: undefined,
        packageDateSkipped: undefined,
        awaitingFlightDate: undefined,
        flightDatePage: undefined,
        flightDateMenu: undefined,
      },
    };
  }
  return {
    patch: {
      packageDateId: undefined,
      departureCity: undefined,
      packageDateSkipped: undefined,
      awaitingFlightDate: true,
      flightDatePage: 0,
      flightDateMenu: dates.slice(0, FLIGHT_DATE_PAGE_SIZE).map((d) => d.id),
    },
  };
}

function buildFlightDatePickerPayload(params: {
  session: AiRegistrationSession;
  pkgName: string;
  dates: OpenFlightDateRow[];
  required: boolean;
  page: number;
  selectedDateId?: string;
  bulkTag: string;
  feedbackPrefix: string;
  hadFeedback: boolean;
}): { reply: OutboundReply; quickChoices?: QuickChoice[]; flightDateMenu: string[]; hadFeedback: boolean } {
  const { session, pkgName, dates, selectedDateId, bulkTag, feedbackPrefix, hadFeedback } = params;
  const totalPages = Math.max(1, Math.ceil(dates.length / FLIGHT_DATE_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(totalPages - 1, params.page));
  const pageDates = dates.slice(safePage * FLIGHT_DATE_PAGE_SIZE, (safePage + 1) * FLIGHT_DATE_PAGE_SIZE);
  const pageTag = totalPages > 1 ? ` (Page ${safePage + 1} of ${totalPages})` : "";

  const listLines = pageDates.map((d, idx) => {
    const marker = selectedDateId && d.id === selectedDateId ? " ✓" : "";
    return `${idx + 1}. ${formatFlightScheduleLine(d)}${marker}`;
  });
  if (!params.required) listLines.push("0. Let staff assign flight date");

  const navHints: string[] = [];
  const navButtons: Array<{ id: string; label: string }> = [];
  if (safePage > 0) {
    navHints.push("Reply P for previous dates");
    navButtons.push({ id: "fd_prev", label: "⬅️ Previous dates" });
  }
  if (safePage + 1 < totalPages) {
    navHints.push("Reply N for more dates");
    navButtons.push({ id: "fd_next", label: "More dates ➡️" });
  }

  const lines = [
    `${feedbackPrefix}✈️ Choose a Flight Schedule${bulkTag}${pageTag} · ${pkgName}:`,
    "",
    ...listLines,
    "",
    ...(session.channel === "whatsapp" ? ["You can also type a departure date shown above."] : []),
    ...(navHints.length ? [`${navHints.join(" · ")} · Send /back to change package`] : ["Reply with a number above (e.g. 1), or send /back to change package."]),
  ];

  const buttons =
    session.channel === "telegram"
      ? [
          ...pageDates.map((d) => ({
            id: flightDateAction(d.id),
            label: formatFlightButtonLabel(d),
          })),
          ...navButtons,
          ...(params.required ? [] : [{ id: "fd_staff", label: "Let staff assign flight date" }]),
        ]
      : undefined;

  return {
    reply: {
      text: lines.join("\n"),
      buttons,
      suppressButtonMenu: true,
    },
    flightDateMenu: pageDates.map((d) => d.id),
    hadFeedback,
  };
}

async function renderFlightDatePicker(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  feedback?: string,
  pageOverride?: number,
): Promise<AgentTurnResult> {
  const rawData = (session.collectedData as Record<string, unknown>) || {};
  const packageId = typeof rawData.packageId === "string" ? rawData.packageId : null;
  if (!packageId || packageId === "staff_assign") {
    return {
      session,
      deduped: false,
      reply: {
        text: "Please select a package first before choosing a flight schedule (or send 'edit package').",
      },
    };
  }
  const { pkg, dates, groupFull } = await getAvailableFlightDates(packageId, requestedPlaces(rawData));
  if (groupFull) return reopenGroupPackages(session, actor);
  if (!pkg || dates.length === 0) {
    const cleared = await mergeCollectedData(session.id, {
      awaitingFlightDate: undefined,
      flightDatePage: undefined,
      flightDateMenu: undefined,
      lastFeedback: "This package uses fixed travel dates — no separate flight schedules to choose from.",
    });
    const built = await buildReplyWithChoices(cleared, actor);
    const saved = await persistQuickChoices(cleared, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
    return { session: saved, deduped: false, reply: built.reply };
  }

  const requestedPage =
    pageOverride !== undefined
      ? pageOverride
      : Number.isInteger(Number(rawData.flightDatePage))
        ? Number(rawData.flightDatePage)
        : 0;
  const totalPages = Math.max(1, Math.ceil(dates.length / FLIGHT_DATE_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(totalPages - 1, requestedPage));
  const pageDates = dates.slice(safePage * FLIGHT_DATE_PAGE_SIZE, (safePage + 1) * FLIGHT_DATE_PAGE_SIZE);

  const updated = await mergeCollectedData(session.id, {
    awaitingFlightDate: true,
    flightDatePage: safePage,
    flightDateMenu: pageDates.map((d) => d.id),
    awaitingSpecialRequest: undefined,
    awaitingAgentSelect: undefined,
    awaitingBulkCount: undefined,
    confirmed: false,
    quickChoices: undefined,
    lastFeedback: undefined,
  });

  const bulkTag = rawData.bulkId ? ` (Pilgrim ${rawData.bulkIndex} of ${rawData.bulkSize})` : "";
  const feedbackPrefix = feedback ? `${feedback.trim()}\n\n` : "";
  const built = buildFlightDatePickerPayload({
    session: updated,
    pkgName: pkg.name,
    required: pkg.flightRequired,
    dates,
    page: safePage,
    selectedDateId: typeof rawData.packageDateId === "string" ? rawData.packageDateId : undefined,
    bulkTag,
    feedbackPrefix,
    hadFeedback: Boolean(feedback),
  });
  return { session: updated, deduped: false, reply: built.reply };
}

async function handleFlightDateInput(
  session: AiRegistrationSession,
  rawInput: string,
  actor: ResolvedChannelActor,
): Promise<AgentTurnResult> {
  const trimmed = rawInput.trim();
  const data = (session.collectedData as Record<string, unknown>) || {};
  const packageId = typeof data.packageId === "string" ? data.packageId : null;

  // Allow switching packages directly while inside the Flight Schedule Picker
  if (/^(?:edit|change)\s+package$/i.test(trimmed)) {
    const resetPkg = await mergeCollectedData(session.id, {
      packageId: undefined,
      packageDateId: undefined,
      packageDateSkipped: undefined,
      departureCity: undefined,
      awaitingFlightDate: undefined,
      flightDatePage: undefined,
      flightDateMenu: undefined,
      confirmed: false,
      packagePage: 0,
      quickChoices: undefined,
      lastFeedback: undefined,
    });
    const built = await buildReplyWithChoices(resetPkg, actor);
    const saved = await persistQuickChoices(resetPkg, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
    return { session: saved, deduped: false, reply: built.reply };
  }

  const { pkg, dates, groupFull } = await getAvailableFlightDates(packageId, requestedPlaces(data));
  if (groupFull || (data.umrahPartySize && dates.length === 0)) return reopenGroupPackages(session, actor);

  if (!pkg || dates.length === 0) {
    const cleared = await mergeCollectedData(session.id, {
      awaitingFlightDate: undefined,
      flightDatePage: undefined,
      flightDateMenu: undefined,
      packageDateId: undefined,
      departureCity: undefined,
      lastFeedback: undefined,
    });
    const built = await buildReplyWithChoices(cleared, actor);
    const saved = await persistQuickChoices(cleared, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
    return { session: saved, deduped: false, reply: built.reply };
  }

  const totalPages = Math.max(1, Math.ceil(dates.length / FLIGHT_DATE_PAGE_SIZE));
  const curPage = Math.max(
    0,
    Math.min(totalPages - 1, Number.isInteger(Number(data.flightDatePage)) ? Number(data.flightDatePage) : 0),
  );

  if (FD_NEXT_RE.test(trimmed)) {
    return renderFlightDatePicker(session, actor, undefined, Math.min(totalPages - 1, curPage + 1));
  }
  if (FD_PREV_RE.test(trimmed)) {
    return renderFlightDatePicker(session, actor, undefined, Math.max(0, curPage - 1));
  }
  if (FD_STAFF_RE.test(trimmed) && !pkg.flightRequired) {
    const updated = await mergeCollectedData(session.id, {
      packageDateId: undefined,
      departureCity: undefined,
      packageDateSkipped: true,
      awaitingFlightDate: undefined,
      flightDatePage: undefined,
      flightDateMenu: undefined,
      awaitingAgentSelect: undefined,
      agentSearchQuery: undefined,
      agentPage: undefined,
      confirmed: false,
      quickChoices: undefined,
      lastFeedback: "✈️ Flight schedule will be assigned by our staff.",
    });
    const built = await buildReplyWithChoices(updated, actor);
    const saved = await persistQuickChoices(updated, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
    return { session: saved, deduped: false, reply: built.reply };
  }

  let chosen: OpenFlightDateRow | undefined;
  const departure = session.channel === "whatsapp" ? typedDeparture(trimmed) : undefined;
  const displayedIds = Array.isArray(data.flightDateMenu)
    ? (data.flightDateMenu as unknown[]).filter((v): v is string => typeof v === "string" && v.length > 0)
    : [];
  if (departure) {
    const matches = dates.filter(d => d.outbound.slice(0, 10).endsWith(departure));
    if (matches.length !== 1 || !displayedIds.includes(matches[0].id)) {
      return renderFlightDatePicker(session, actor, matches.length
        ? "Several flights leave on that date. Reply with the number for your preferred city and airline."
        : "That departure isn't on this page. Please choose one of the dates below.", curPage);
    }
    chosen = matches[0];
  } else if (FD_PICK_CB_RE.test(trimmed)) {
    chosen = dates.find((d) => flightDateAction(d.id) === trimmed);
    if (!chosen) {
      return renderFlightDatePicker(
        session,
        actor,
        "⚠️ That flight schedule is no longer available. Please choose another departure:",
        0,
      );
    }
  } else {
    const numToken = trimmed.replace(/[.)]+$/, "");
    if (/^[1-9]\d?$/.test(numToken)) {
      const idx = Number(numToken) - 1;
      // Pin numbered picks to the exact IDs rendered on screen so closing an earlier
      // departure never silently books the next flight!
      if (displayedIds.length > 0) {
        if (idx >= 0 && idx < displayedIds.length) {
          const targetId = displayedIds[idx];
          chosen = dates.find((d) => d.id === targetId);
          if (!chosen) {
            return renderFlightDatePicker(
              session,
              actor,
              "⚠️ That flight schedule is no longer available. Please choose from the updated list:",
              0,
            );
          }
        }
      }
    }
  }

  if (!chosen) {
    return renderFlightDatePicker(
      session,
      actor,
      pkg.flightRequired ? "Choose your airline by number before continuing." : "Please reply with a flight schedule number from the list (e.g. 1), or 0 to let staff assign.",
      curPage,
    );
  }

  const places = requestedPlaces(data);
  const groupSummary = places && places > 1 && actor.actorRole === "user" && Number(pkg.price) > 0
    ? `\n\n${pkg.name} · ${places} pilgrims · ${formatNaira(Number(pkg.price) * places)} before extras. Each pilgrim pays separately.`
    : "";
  const updated = await mergeCollectedData(session.id, {
    packageDateId: chosen.id,
    departureCity: extractDepartureCity(chosen.outboundRoute),
    packageDateSkipped: undefined,
    awaitingFlightDate: undefined,
    flightDatePage: undefined,
    flightDateMenu: undefined,
    awaitingAgentSelect: undefined,
    agentSearchQuery: undefined,
    agentPage: undefined,
    confirmed: false,
    quickChoices: undefined,
    scheduleAirline: chosen.airline ?? null,
    lastFeedback: `${FLIGHT_SELECTED} ${selectedItinerary(chosen)}${groupSummary}`,
  });
  const built = await buildReplyWithChoices(updated, actor);
  const saved = await persistQuickChoices(updated, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
  return { session: saved, deduped: false, reply: built.reply };
}

function checkBookingHubAccess(actor: ResolvedChannelActor): string | null {
  if (!isLinkedStaff(actor)) return STAFF_ONLY_COLLAB_MSG;
  if (!canUseBookingHub(actor)) return STAFF_NO_DEPT_COLLAB_MSG;
  return null;
}

async function renderStaffBookingHubCard(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  card: StaffBookingHubCard,
  notice?: string,
): Promise<AgentTurnResult> {
  const isTg = session.channel === "telegram";
  const isMidDraft = hasStartedDraft(session);
  const canVisa = staffHasDepartment(actor, "visa");
  const canPassport = canUpdatePassportStatus(actor);
  const canFinance = staffHasDepartment(actor, "finance");

  const payLabel =
    card.totalPrice <= 0
      ? "No Payment Due (₦0)"
      : card.balanceNgn <= 0
        ? `Paid in Full ✅ (${formatBookingAmount(card.amountPaid)})`
        : card.amountPaid > 0
          ? `Partial (${formatBookingAmount(card.amountPaid)} paid · Bal: ${formatBookingAmount(card.balanceNgn)})`
          : `Unpaid (Bal: ${formatBookingAmount(card.balanceNgn)})`;

  const actions: Array<{ id: string; label: string }> = [];
  if (!card.isArchived) {
    if (canVisa) {
      actions.push({
        id: `bk_visa:${card.bookingId}`,
        label: isTg ? "🛂 Update Visa Status" : "Update Visa Status",
      });
    }
    if (canPassport) {
      actions.push({
        id: `bk_pass:${card.bookingId}`,
        label: isTg ? "📘 Update Passport Status" : "Update Passport Status",
      });
    }
    if (canFinance && card.balanceNgn > 0 && card.bookingStatus !== "cancelled") {
      actions.push({
        id: `pay_paystack:${card.bookingId}`,
        label: isTg ? "💳 Send Paystack Link" : "Send Paystack Link",
      });
      if (
        card.agentId &&
        actor.canChargeApprovedWallet &&
        card.registeredByStaffId === actor.profileId
      ) {
        actions.push({
          id: `req_wallet:${card.bookingId}`,
          label: isTg ? "🏦 Request Wallet" : "Request Wallet",
        });
      }
    }
    actions.push({
      id: `bk_handoff:${card.bookingId}`,
      label: isTg ? "🔁 Handoff to Dept" : "Handoff to Dept",
    });
    actions.push({
      id: `bk_note:${card.bookingId}`,
      label: isTg ? "📝 Add Dept Note" : "Add Dept Note",
    });
  }

  const shouldSetChoices = !isTg && !isMidDraft && actions.length > 0;
  const choices = shouldSetChoices ? quickChoicesFromButtons(actions) : undefined;
  const updated = await patchTransientSessionData(session, {
    activeBookingId: card.bookingId,
    activeBookingAction: undefined,
    awaitingDeptInput: undefined,
    ...(shouldSetChoices
      ? {
          quickChoices: choices,
          awaitingBulkCount: undefined,
          awaitingSpecialRequest: undefined,
          awaitingFlightDate: undefined,
          flightDatePage: undefined,
          flightDateMenu: undefined,
        }
      : {}),
    lastFeedback: undefined,
  });

  const midDraftWaHints =
    !isTg && isMidDraft && !card.isArchived
      ? [
          "",
          "Quick commands:",
    "Try new, /new or @new. If you mistype a command, send the suggested spelling to use it.",
          ...(canVisa ? [`• /visa ${card.reference} approved`] : []),
          ...(canPassport ? [`• /passport ${card.reference} verified`] : []),
          `• /handoff ${card.reference} visa`,
          `• /note ${card.reference} <text>`,
        ]
      : [];

  const hubAddonSummary = card.specialRequestAddons?.length
    ? card.specialRequestAddons.map((a) => a.name).join(", ")
    : "";
  const hubSpecialNote = card.specialRequests?.trim() || "";

  const lines = [
    ...(notice ? [notice, ""] : []),
    `📋 Booking Hub · ${card.reference}${card.isArchived ? " [ARCHIVED — read-only]" : ""}`,
    `• Pilgrim: ${card.fullName}`,
    ...(canPassport && card.passportNumber ? [`• Passport ending: ${maskedPassport(card.passportNumber)}`] : []),
    `• Package: ${card.packageName || "Not assigned"}`,
    ...(card.roomPreference ? [`• Room: ${card.roomPreference === "Double" ? "2-Person Room (Double)" : card.roomPreference}`] : []),
    ...(hubAddonSummary ? [`• Special Upgrades: ${hubAddonSummary}`] : []),
    ...(hubSpecialNote ? [`• Special Request: ${hubSpecialNote}`] : []),
    ...(card.agentName ? [`• Agency: ${agentLabel(card.agentName, card.agentCode)}`] : []),
    `• Booking Status: ${formatBookingStatusLabel(card.bookingStatus)}`,
    ...(canFinance ? [`• Payment: ${payLabel}`] : []),
    ...(canPassport ? [`• Passport Status: ${formatPassportStatusLabel(card.passportStatus)}`] : []),
    ...(canVisa ? [`• Visa Status: ${formatVisaStatusLabel(card.visaStatus)}`] : []),
    ...(card.activeDepartment
      ? [`• Active Dept: ${STAFF_DEPT_LABELS[card.activeDepartment] || card.activeDepartment}`]
      : []),
    ...midDraftWaHints,
    ...(hasStartedDraft(updated)
      ? ["", "(Your active registration draft is preserved — send /status to resume it.)"]
      : []),
  ];

  const showButtons = actions.length > 0 && (isTg || !isMidDraft);
  return {
    session: updated,
    deduped: false,
    reply: {
      text: lines.join("\n"),
      buttons: showButtons ? actions : undefined,
      suppressButtonMenu: !isTg && (isMidDraft || card.isArchived) ? true : undefined,
    },
  };
}

async function handleStaffOpenBookingAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  refOrId?: string,
): Promise<AgentTurnResult> {
  const denied = checkBookingHubAccess(actor);
  if (denied) {
    return { session, deduped: false, reply: { text: denied } };
  }
  const data = (session.collectedData as Record<string, unknown>) || {};
  const target =
    refOrId?.trim() ||
    (typeof data.activeBookingId === "string" ? data.activeBookingId.trim() : "");
  if (!target) {
    return {
      session,
      deduped: false,
      reply: {
        text: "Please specify a booking reference, e.g. /booking RDH-123456 — or send /find <name|reference> to search.",
      },
    };
  }
  const card = await lookupBookingForStaff(target);
  if (!card || card.isArchived) {
    return {
      session,
      deduped: false,
      reply: {
        text: `Booking was not found. Try /find <name or reference> to search.`,
      },
    };
  }
  return renderStaffBookingHubCard(session, actor, card);
}

async function handleStaffFindBookingsAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  rawQuery?: string,
): Promise<AgentTurnResult> {
  const denied = checkBookingHubAccess(actor);
  if (denied) {
    return { session, deduped: false, reply: { text: denied } };
  }
  const query = rawQuery?.trim() ?? "";
  if (!query) {
    return {
      session,
      deduped: false,
      reply: {
        text: "Usage: /find <name or booking ref>\nExample: /find Musa Kano",
      },
    };
  }
  const matches = await searchBookingsForStaff(query, 5);
  if (!matches.length) {
    return {
      session,
      deduped: false,
      reply: {
        text: `No bookings matched. Try a name or booking reference with at least three characters.`,
      },
    };
  }
  if (matches.length === 1) {
    return renderStaffBookingHubCard(session, actor, matches[0]);
  }

  const isTg = session.channel === "telegram";
  const isMidDraft = hasStartedDraft(session);
  const shouldSetChoices = !isTg && !isMidDraft;
  const choices: QuickChoice[] = matches.map((c, idx) => ({
    key: String(idx + 1),
    action: `bk_open:${c.bookingId}`,
  }));
  const updated = await patchTransientSessionData(session, {
    ...(shouldSetChoices
      ? {
          quickChoices: choices,
          awaitingBulkCount: undefined,
          awaitingSpecialRequest: undefined,
          awaitingFlightDate: undefined,
          flightDatePage: undefined,
          flightDateMenu: undefined,
        }
      : {}),
    activeBookingAction: undefined,
    awaitingDeptInput: undefined,
    lastFeedback: undefined,
  });

  const lines = [
    `🔎 Found ${matches.length} matching bookings:`,
    "",
    ...matches.map(
      (c, idx) =>
        `${idx + 1}. ${c.reference} · ${c.fullName}${c.packageName ? ` · ${c.packageName}` : ""}`,
    ),
    "",
    isTg
      ? "Tap a booking below to open its Booking Hub."
      : isMidDraft
        ? "Send /booking <REF> to open its Booking Hub, or /status to resume your draft."
        : `Reply with a number (1–${matches.length}) to open its Booking Hub.`,
  ];

  const buttons = isTg
    ? matches.map((c, idx) => ({
        id: `bk_open:${c.bookingId}`,
        label: `${idx + 1}. ${c.reference} — ${c.fullName.slice(0, 22)}`,
      }))
    : undefined;

  return {
    session: updated,
    deduped: false,
    reply: {
      text: lines.join("\n"),
      buttons,
      suppressButtonMenu: !isTg ? true : undefined,
    },
  };
}

async function handleStaffVisaPickerAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  refOrId: string,
): Promise<AgentTurnResult> {
  const denied = checkBookingHubAccess(actor);
  if (denied) {
    return { session, deduped: false, reply: { text: denied } };
  }
  if (!staffHasDepartment(actor, "visa")) {
    return {
      session,
      deduped: false,
      reply: { text: "⚠️ You need Visa Management permission to update visa status." },
    };
  }
  const card = await lookupBookingForStaff(refOrId);
  if (!card) {
    return { session, deduped: false, reply: { text: `Booking "${refOrId}" was not found.` } };
  }
  const isTg = session.channel === "telegram";
  const isMidDraft = hasStartedDraft(session);
  const shouldSetChoices = !isTg && !isMidDraft;
  const buttons: Array<{ id: string; label: string }> = [
    { id: `bk_visa_set:${card.bookingId}:pending`, label: isTg ? "⏳ Pending" : "Pending" },
    { id: `bk_visa_set:${card.bookingId}:submitted`, label: isTg ? "📤 Submitted" : "Submitted" },
    { id: `bk_visa_set:${card.bookingId}:approved`, label: isTg ? "✅ Approved" : "Approved" },
    { id: `bk_visa_set:${card.bookingId}:rejected`, label: isTg ? "❌ Rejected" : "Rejected" },
    { id: `bk_open:${card.bookingId}`, label: isTg ? "⬅️ Back to Booking Hub" : "Back to Booking Hub" },
  ];
  const updated = await patchTransientSessionData(session, {
    activeBookingId: card.bookingId,
    activeBookingAction: "visa",
    awaitingDeptInput: undefined,
    ...(shouldSetChoices ? { quickChoices: quickChoicesFromButtons(buttons) } : {}),
  });
  return {
    session: updated,
    deduped: false,
    reply: {
      text: [
        `🛂 Update Visa Status · ${card.reference} (${card.fullName})`,
        `Current Visa Status: ${formatVisaStatusLabel(card.visaStatus)}${card.visaNumber ? ` · #${card.visaNumber}` : ""}`,
        "",
        !isTg && isMidDraft
          ? `Send:\n/visa ${card.reference} approved [VISA_NO] [notes]\n(Or /status to resume your draft.)`
          : `Pick a new status below, or send:\n/visa ${card.reference} approved <VISA_NO> [notes]`,
      ].join("\n"),
      buttons: isTg || !isMidDraft ? buttons : undefined,
      suppressButtonMenu: !isTg && isMidDraft ? true : undefined,
    },
  };
}

async function handleStaffVisaSetAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  refOrId: string,
  rawStatus: string,
  visaNumber?: string,
  notes?: string,
): Promise<AgentTurnResult> {
  const denied = checkBookingHubAccess(actor);
  if (denied) {
    return { session, deduped: false, reply: { text: denied } };
  }
  const status = normalizeVisaStatusToken(rawStatus);
  if (!status) {
    return {
      session,
      deduped: false,
      reply: {
        text: "Invalid visa status. Use one of: pending, submitted, approved, rejected.",
      },
    };
  }
  const card = await lookupBookingForStaff(refOrId);
  if (!card) {
    return { session, deduped: false, reply: { text: `Booking "${refOrId}" was not found.` } };
  }
  try {
    const updatedCard = await updateVisaFromChannel({
      bookingId: card.bookingId,
      staffProfileId: actor.profileId!,
      staffRole: actor.profileRole || "staff",
      staffName: actor.profileName || "Staff",
      status,
      visaNumber: visaNumber?.trim() || undefined,
      notes: notes?.trim() || undefined,
      rejectionReason: status === "rejected" ? notes?.trim() || undefined : undefined,
      notifyPilgrim: true,
    });
    return renderStaffBookingHubCard(
      session,
      actor,
      updatedCard,
      `✅ Visa updated to ${formatVisaStatusLabel(status)}${visaNumber ? ` (#${visaNumber})` : ""} — synced live to website!`,
    );
  } catch (err) {
    if (err instanceof DepartmentActionError) {
      return { session, deduped: false, reply: { text: `⚠️ ${err.message}` } };
    }
    logger.warn({ err, bookingId: card.bookingId }, "Channel visa update failed");
    return {
      session,
      deduped: false,
      reply: { text: "⚠️ Could not update visa status right now. Please try again." },
    };
  }
}

async function handleStaffVisaCommandAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  rawArgs?: string,
): Promise<AgentTurnResult> {
  const denied = checkBookingHubAccess(actor);
  if (denied) {
    return { session, deduped: false, reply: { text: denied } };
  }
  const args = rawArgs?.trim() ?? "";
  if (!args) {
    return {
      session,
      deduped: false,
      reply: {
        text: "Usage: /visa <REF> <pending|submitted|approved|rejected> [visaNumber] [notes...]\nExample: /visa RDH-123456 approved VSA-998811 Issued",
      },
    };
  }
  const parts = args.split(/\s+/);
  const refOrId = parts[0];
  if (parts.length === 1) {
    return handleStaffVisaPickerAction(session, actor, refOrId);
  }
  const status = normalizeVisaStatusToken(parts[1]);
  if (!status) {
    return {
      session,
      deduped: false,
      reply: {
        text: `Invalid visa status "${parts[1]}". Valid statuses: pending, submitted, approved, rejected.`,
      },
    };
  }
  let visaNumber: string | undefined;
  let notes: string | undefined;
  if (parts.length >= 3) {
    const candidate = parts[2];
    const looksLikeVisaNo =
      /^[A-Za-z0-9][A-Za-z0-9/-]{3,30}$/.test(candidate) && /\d/.test(candidate);
    if (looksLikeVisaNo) {
      visaNumber = candidate;
      notes = parts.slice(3).join(" ").trim() || undefined;
    } else {
      notes = parts.slice(2).join(" ").trim() || undefined;
    }
  }
  return handleStaffVisaSetAction(session, actor, refOrId, status, visaNumber, notes);
}

async function handleStaffPassportPickerAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  refOrId: string,
): Promise<AgentTurnResult> {
  const denied = checkBookingHubAccess(actor);
  if (denied) {
    return { session, deduped: false, reply: { text: denied } };
  }
  if (!canUpdatePassportStatus(actor)) {
    return {
      session,
      deduped: false,
      reply: { text: "⚠️ You need Passports or Bookings permission to update passport status." },
    };
  }
  const card = await lookupBookingForStaff(refOrId);
  if (!card) {
    return { session, deduped: false, reply: { text: `Booking "${refOrId}" was not found.` } };
  }
  const isTg = session.channel === "telegram";
  const isMidDraft = hasStartedDraft(session);
  const shouldSetChoices = !isTg && !isMidDraft;
  const buttons: Array<{ id: string; label: string }> = [
    { id: `bk_pass_set:${card.bookingId}:received`, label: isTg ? "📥 Received" : "Received" },
    { id: `bk_pass_set:${card.bookingId}:verified`, label: isTg ? "✅ Verified" : "Verified" },
    { id: `bk_pass_set:${card.bookingId}:embassy`, label: isTg ? "🏛️ Submitted to Embassy" : "Submitted to Embassy" },
    { id: `bk_pass_set:${card.bookingId}:issue`, label: isTg ? "⚠️ Issue Flagged" : "Issue Flagged" },
    { id: `bk_pass_set:${card.bookingId}:returned`, label: isTg ? "↩️ Returned" : "Returned" },
    { id: `bk_open:${card.bookingId}`, label: isTg ? "⬅️ Back to Booking Hub" : "Back to Booking Hub" },
  ];
  const updated = await patchTransientSessionData(session, {
    activeBookingId: card.bookingId,
    activeBookingAction: "passport",
    awaitingDeptInput: undefined,
    ...(shouldSetChoices ? { quickChoices: quickChoicesFromButtons(buttons) } : {}),
  });
  return {
    session: updated,
    deduped: false,
    reply: {
      text: [
        `📘 Update Passport Status · ${card.reference} (${card.fullName})`,
        `Current Passport Status: ${formatPassportStatusLabel(card.passportStatus)}${card.passportStatusNotes ? ` — ${card.passportStatusNotes}` : ""}`,
        "",
        !isTg && isMidDraft
          ? `Send:\n/passport ${card.reference} verified [notes]\n(Or /status to resume your draft.)`
          : `Pick a new status below, or send:\n/passport ${card.reference} verified [notes]`,
      ].join("\n"),
      buttons: isTg || !isMidDraft ? buttons : undefined,
      suppressButtonMenu: !isTg && isMidDraft ? true : undefined,
    },
  };
}

async function handleStaffPassportSetAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  refOrId: string,
  rawStatus: string,
  notes?: string,
): Promise<AgentTurnResult> {
  const denied = checkBookingHubAccess(actor);
  if (denied) {
    return { session, deduped: false, reply: { text: denied } };
  }
  const passportStatus = normalizePassportStatusToken(rawStatus);
  if (!passportStatus) {
    return {
      session,
      deduped: false,
      reply: {
        text: "Invalid passport status. Use one of: received, verified, submitted_embassy, issue_flagged, returned.",
      },
    };
  }
  const card = await lookupBookingForStaff(refOrId);
  if (!card) {
    return { session, deduped: false, reply: { text: `Booking "${refOrId}" was not found.` } };
  }
  try {
    const updatedCard = await updatePassportFromChannel({
      bookingId: card.bookingId,
      staffProfileId: actor.profileId!,
      staffRole: actor.profileRole || "staff",
      staffName: actor.profileName || "Staff",
      passportStatus,
      notes: notes?.trim() || undefined,
    });
    return renderStaffBookingHubCard(
      session,
      actor,
      updatedCard,
      `✅ Passport updated to ${formatPassportStatusLabel(passportStatus)} — synced live to website!`,
    );
  } catch (err) {
    if (err instanceof DepartmentActionError) {
      return { session, deduped: false, reply: { text: `⚠️ ${err.message}` } };
    }
    logger.warn({ err, bookingId: card.bookingId }, "Channel passport update failed");
    return {
      session,
      deduped: false,
      reply: { text: "⚠️ Could not update passport status right now. Please try again." },
    };
  }
}

async function handleStaffPassportCommandAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  rawArgs?: string,
): Promise<AgentTurnResult> {
  const denied = checkBookingHubAccess(actor);
  if (denied) {
    return { session, deduped: false, reply: { text: denied } };
  }
  const args = rawArgs?.trim() ?? "";
  if (!args) {
    return {
      session,
      deduped: false,
      reply: {
        text: "Usage: /passport <REF> <received|verified|submitted_embassy|issue_flagged|returned> [notes...]\nExample: /passport RDH-123456 verified Bio page matches",
      },
    };
  }
  const parts = args.split(/\s+/);
  const refOrId = parts[0];
  if (parts.length === 1) {
    return handleStaffPassportPickerAction(session, actor, refOrId);
  }
  const status = normalizePassportStatusToken(parts[1]);
  if (!status) {
    return {
      session,
      deduped: false,
      reply: {
        text: `Invalid passport status "${parts[1]}". Valid statuses: received, verified, submitted_embassy, issue_flagged, returned.`,
      },
    };
  }
  const notes = parts.slice(2).join(" ").trim() || undefined;
  return handleStaffPassportSetAction(session, actor, refOrId, status, notes);
}

async function handleStaffHandoffPickerAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  refOrId: string,
): Promise<AgentTurnResult> {
  const denied = checkBookingHubAccess(actor);
  if (denied) {
    return { session, deduped: false, reply: { text: denied } };
  }
  const card = await lookupBookingForStaff(refOrId);
  if (!card) {
    return { session, deduped: false, reply: { text: `Booking "${refOrId}" was not found.` } };
  }
  const isTg = session.channel === "telegram";
  const isMidDraft = hasStartedDraft(session);
  const shouldSetChoices = !isTg && !isMidDraft;
  const buttons: Array<{ id: string; label: string }> = [
    { id: `bk_ho_set:${card.bookingId}:passport`, label: isTg ? "📘 Passport Dept" : "Passport Dept" },
    { id: `bk_ho_set:${card.bookingId}:visa`, label: isTg ? "🛂 Visa Dept" : "Visa Dept" },
    { id: `bk_ho_set:${card.bookingId}:finance`, label: isTg ? "💳 Finance Dept" : "Finance Dept" },
    { id: `bk_ho_set:${card.bookingId}:operations`, label: isTg ? "🧭 Operations / Ground" : "Operations Dept" },
    { id: `bk_ho_set:${card.bookingId}:registration`, label: isTg ? "📋 Registration Desk" : "Registration Desk" },
    { id: `bk_open:${card.bookingId}`, label: isTg ? "⬅️ Back to Booking Hub" : "Back to Booking Hub" },
  ];
  const updated = await patchTransientSessionData(session, {
    activeBookingId: card.bookingId,
    activeBookingAction: "handoff",
    awaitingDeptInput: undefined,
    ...(shouldSetChoices ? { quickChoices: quickChoicesFromButtons(buttons) } : {}),
  });
  return {
    session: updated,
    deduped: false,
    reply: {
      text: [
        `🔁 Handoff Booking · ${card.reference} (${card.fullName})`,
        "",
        !isTg && isMidDraft
          ? `Send:\n/handoff ${card.reference} visa [optional note]\n(Or /status to resume your draft.)`
          : `Choose the department to notify, or send:\n/handoff ${card.reference} visa [optional note]`,
      ].join("\n"),
      buttons: isTg || !isMidDraft ? buttons : undefined,
      suppressButtonMenu: !isTg && isMidDraft ? true : undefined,
    },
  };
}

async function handleStaffHandoffSetAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  refOrId: string,
  rawDept: string,
  note?: string,
): Promise<AgentTurnResult> {
  const denied = checkBookingHubAccess(actor);
  if (denied) {
    return { session, deduped: false, reply: { text: denied } };
  }
  const targetDepartment = normalizeDepartmentToken(rawDept);
  if (!targetDepartment) {
    return {
      session,
      deduped: false,
      reply: {
        text: "Invalid department. Use one of: registration, passport, visa, finance, operations.",
      },
    };
  }
  const card = await lookupBookingForStaff(refOrId);
  if (!card) {
    return { session, deduped: false, reply: { text: `Booking "${refOrId}" was not found.` } };
  }
  try {
    const result = await handoffBookingToDepartment({
      bookingId: card.bookingId,
      staffProfileId: actor.profileId!,
      staffRole: actor.profileRole || "staff",
      staffName: actor.profileName || "Staff",
      targetDepartment,
      note: note?.trim() || undefined,
    });
    const deptLabel = STAFF_DEPT_LABELS[targetDepartment];
    return renderStaffBookingHubCard(
      session,
      actor,
      result.card,
      `🔁 Handed off to ${deptLabel} Dept (notified ${result.notifiedStaffCount} staff · ${result.notifiedChannels} chat alerts).`,
    );
  } catch (err) {
    if (err instanceof DepartmentActionError) {
      return { session, deduped: false, reply: { text: `⚠️ ${err.message}` } };
    }
    logger.warn({ err, bookingId: card.bookingId }, "Channel department handoff failed");
    return {
      session,
      deduped: false,
      reply: { text: "⚠️ Could not hand off this booking right now. Please try again." },
    };
  }
}

async function handleStaffHandoffCommandAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  rawArgs?: string,
): Promise<AgentTurnResult> {
  const denied = checkBookingHubAccess(actor);
  if (denied) {
    return { session, deduped: false, reply: { text: denied } };
  }
  const args = rawArgs?.trim() ?? "";
  if (!args) {
    return {
      session,
      deduped: false,
      reply: {
        text: "Usage: /handoff <REF> <registration|passport|visa|finance|operations> [note...]\nExample: /handoff RDH-123456 visa Passport verified, ready for embassy",
      },
    };
  }
  const parts = args.split(/\s+/);
  const refOrId = parts[0];
  if (parts.length === 1) {
    return handleStaffHandoffPickerAction(session, actor, refOrId);
  }
  const dept = normalizeDepartmentToken(parts[1]);
  if (!dept) {
    return {
      session,
      deduped: false,
      reply: {
        text: `Invalid department "${parts[1]}". Valid departments: registration, passport, visa, finance, operations.`,
      },
    };
  }
  const note = parts.slice(2).join(" ").trim() || undefined;
  return handleStaffHandoffSetAction(session, actor, refOrId, dept, note);
}

async function handleStaffNotePromptAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  refOrId: string,
): Promise<AgentTurnResult> {
  const denied = checkBookingHubAccess(actor);
  if (denied) {
    return { session, deduped: false, reply: { text: denied } };
  }
  const card = await lookupBookingForStaff(refOrId);
  if (!card) {
    return { session, deduped: false, reply: { text: `Booking "${refOrId}" was not found.` } };
  }
  const updated = await patchTransientSessionData(session, {
    activeBookingId: card.bookingId,
    activeBookingAction: "note",
    awaitingDeptInput: "note",
    quickChoices: undefined,
  });
  return {
    session: updated,
    deduped: false,
    reply: {
      text: [
        `📝 Add Department Note · ${card.reference} (${card.fullName})`,
        "",
        "Send your note now — it will be saved directly to this booking's department log.",
        `(Send /booking ${card.reference} or /menu to cancel.)`,
      ].join("\n"),
    },
  };
}

async function handleStaffNoteTextCapture(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  bookingId: string,
  noteText: string,
): Promise<AgentTurnResult> {
  const cleared = await patchTransientSessionData(session, {
    activeBookingAction: undefined,
    awaitingDeptInput: undefined,
  });
  try {
    const updatedCard = await addDepartmentNoteFromChannel({
      bookingId,
      staffProfileId: actor.profileId!,
      staffRole: actor.profileRole || "staff",
      staffName: actor.profileName || "Staff",
      note: noteText.trim(),
    });
    return renderStaffBookingHubCard(
      cleared,
      actor,
      updatedCard,
      "✅ Department note saved & synced to website!",
    );
  } catch (err) {
    if (err instanceof DepartmentActionError) {
      return { session: cleared, deduped: false, reply: { text: `⚠️ ${err.message}` } };
    }
    logger.warn({ err, bookingId }, "Channel department note failed");
    return {
      session: cleared,
      deduped: false,
      reply: { text: "⚠️ Could not save the department note right now. Please try again." },
    };
  }
}

async function handleStaffNoteCommandAction(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  rawArgs?: string,
): Promise<AgentTurnResult> {
  const denied = checkBookingHubAccess(actor);
  if (denied) {
    return { session, deduped: false, reply: { text: denied } };
  }
  const args = rawArgs?.trim() ?? "";
  if (!args) {
    return {
      session,
      deduped: false,
      reply: {
        text: "Usage: /note <REF> <note text>\nExample: /note RDH-123456 Yellow card received at Kano desk",
      },
    };
  }
  const firstSpace = args.indexOf(" ");
  if (firstSpace === -1) {
    return handleStaffNotePromptAction(session, actor, args);
  }
  const refOrId = args.slice(0, firstSpace).trim();
  const noteText = args.slice(firstSpace + 1).trim();
  if (!noteText) {
    return handleStaffNotePromptAction(session, actor, refOrId);
  }
  const card = await lookupBookingForStaff(refOrId);
  if (!card) {
    return { session, deduped: false, reply: { text: `Booking "${refOrId}" was not found.` } };
  }
  return handleStaffNoteTextCapture(session, actor, card.bookingId, noteText);
}

/* ── Verified Staff Instant Direct Booking ────────────────────────────────── */

async function handleStaffInstantBook(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  msg: InboundMessage,
): Promise<AgentTurnResult> {
  const data = (session.collectedData as Record<string, unknown>) || {};

  const fallbackToReview = async (reason: string): Promise<AgentTurnResult> => {
    const confirmedSession = await mergeCollectedData(session.id, {
      confirmed: true,
      quickChoices: undefined,
      lastFeedback: undefined,
    });
    const submitted = await finalizeSubmission(confirmedSession);
    const sData = (submitted.collectedData as Record<string, any>) || {};
    if (sData.bulkId && sData.bulkIndex < sData.bulkSize) {
      const next = await getOrCreateSession(msg.channel, msg.channelUserId, true);
      const nextSession = await mergeCollectedData(next.id, {
        ...(actor.isLinked ? actorMetadataPatch(actor) : {}),
        ...bulkCarryoverAgentPatch(sData),
        ...bulkCarryoverFlightPatch(sData),
        bulkId: sData.bulkId,
        bulkSize: sData.bulkSize,
        bulkIndex: sData.bulkIndex + 1,
        phone: sData.phone,
        packageId: sData.packageId,
      });
      return {
        session: nextSession,
        deduped: false,
        reply: {
          text: `⚠️ Pilgrim ${sData.bulkIndex} could not be instant-booked (${reason}), so it was sent to WhatsApp & Telegram Desk for review.\n\nPilgrim ${sData.bulkIndex + 1} of ${sData.bulkSize}: Send their passport photo or type their full name.`,
        },
      };
    }
    const buttons = menuButtonsForRole(msg.channel, actor, false);
    const withChoices = await persistQuickChoices(submitted, quickChoicesFromButtons(buttons));
    return {
      session: withChoices,
      deduped: false,
      reply: {
        text: `⚠️ Could not instant-book (${reason}).\n\nI've submitted this draft to the WhatsApp & Telegram Desk review queue instead so you can complete or override it there.`,
        buttons,
      },
    };
  };

  if (data.packageId === "staff_assign") {
    return fallbackToReview("package is set to 'Let staff choose'");
  }
  if (data.packageDateSkipped === true) {
    return fallbackToReview("flight schedule is set to 'Let staff assign'");
  }
  if (
    !data.packageDateId &&
    typeof data.packageId === "string" &&
    (await getAvailableFlightDates(data.packageId)).dates.length > 0
  ) {
    return fallbackToReview("flight schedule requires staff assignment");
  }

  const cleanedForParse = Object.fromEntries(
    Object.entries(data).filter(
      ([k, v]) => k in reviewFieldsSchema.shape && v !== null && v !== undefined,
    ),
  );
  const parsed = reviewFieldsSchema.safeParse(cleanedForParse);
  if (!parsed.success) {
    return fallbackToReview("some pilgrim details need manual verification");
  }
  const fields = parsed.data;
  const missingReq: string[] = [];
  if (!fields.packageId) missingReq.push("package");
  if (!fields.fullName) missingReq.push("full name");
  if (!fields.phone) missingReq.push("phone");
  if (!fields.passportNumber) missingReq.push("passport number");
  if (!fields.dateOfBirth) missingReq.push("date of birth");
  if (!fields.passportExpiry) missingReq.push("passport expiry");
  if (missingReq.length > 0) {
    return fallbackToReview(`missing ${missingReq.join(", ")}`);
  }

  const today = lagosTodayIso();
  const problem = await checkChatPassport(fields);
  if (problem) return fallbackToReview(problem.message);
  if (fields.dateOfBirth! > today) {
    return fallbackToReview("date of birth is in the future");
  }
  const staffExtraction = (session.extractionResult as Record<string, unknown> | null) || null;
  const staffExtractedDoc =
    typeof staffExtraction?.documentNumber === "string"
      ? normalizePassport(staffExtraction.documentNumber)
      : "";
  const staffFieldDoc = normalizePassport(fields.passportNumber);
  if (data.manualReview === true || !staffExtractedDoc || !staffFieldDoc || staffFieldDoc !== staffExtractedDoc) {
    return fallbackToReview("passport number does not match scanned passport document");
  }

  // Serialize duplicate checks identically to POST /admin/ai-registrations/:id/approve
  await db.execute(sql`SELECT pg_advisory_xact_lock(746281009)`);
  const duplicate = await detectDuplicate({
    ...fields,
    passportImageHash: session.passportImageHash,
    excludeSessionId: session.id,
    excludeBatchId: typeof data.bulkId === "string" ? data.bulkId : undefined,
  });
  if (duplicate.status === "duplicate_confirmed") {
    return fallbackToReview("a confirmed duplicate was detected and requires manual override");
  }

  const selectedAgentId =
    typeof data.agentId === "string" && data.agentId.trim() ? data.agentId.trim() : undefined;
  let resolvedAgentLabel: string | undefined;
  if (selectedAgentId) {
    const [agentRow] = await db
      .select({
        id: agentsTable.id,
        userId: agentsTable.userId,
        businessName: agentsTable.businessName,
        companyName: agentsTable.companyName,
        agentCode: agentsTable.agentCode,
        status: agentsTable.status,
        ownerAccountStatus: profilesTable.accountStatus,
        ownerRole: profilesTable.role,
      })
      .from(agentsTable)
      .innerJoin(profilesTable, eq(agentsTable.userId, profilesTable.id))
      .where(eq(agentsTable.id, selectedAgentId))
      .limit(1);
    if (
      !agentRow ||
      agentRow.status !== "active" ||
      agentRow.ownerAccountStatus !== "active" ||
      agentRow.ownerRole !== "agent"
    ) {
      return fallbackToReview("the selected travel agency is no longer active");
    }
    if (agentRow.userId === actor.profileId) {
      return fallbackToReview("staff cannot book on behalf of their own agency account");
    }
    resolvedAgentLabel = agentLabel(agentDisplayName(agentRow), agentRow.agentCode);
  }

  const staffSpecial = await getEligibleSpecialAddons(fields.packageId);
  const staffAddonIds = sanitizeAddonIdsForPackage(fields.specialRequestAddonIds, staffSpecial.addons);
  if (staffAddonIds.length !== (fields.specialRequestAddonIds?.length ?? 0)) {
    return fallbackToReview("a selected special request upgrade requires staff confirmation");
  }
  const staffResolvedAddons = resolveSelectedSpecialRequests(
    staffSpecial.addons,
    staffAddonIds,
    staffSpecial.pkg?.name,
  );

  const submissionId = randomUUID();
  const pilgrimType = detectPilgrimTypeFromDob(fields.dateOfBirth);
  let booking: any;
  try {
    const created = await createBooking({
      ...fields,
      pilgrimType,
      packageId: fields.packageId!,
      packageDateId: fields.packageDateId || undefined,
      departureCity: fields.departureCity || undefined,
      specialRequestAddonIds: staffAddonIds.length > 0 ? staffAddonIds : undefined,
      expectedChannelQuote: typeof data.displayedQuote === "string" ? data.displayedQuote : undefined,
      agentId: selectedAgentId,
      batchId: typeof data.bulkId === "string" ? data.bulkId : undefined,
      registeredByStaffId: actor.profileId,
      reviewedById: actor.profileId,
      source: session.channel === "whatsapp" ? "whatsapp_ai" : "telegram_ai",
      aiSessionId: session.id,
      duplicateStatus: duplicate.status,
      duplicateMatches: duplicate.matches,
      passportCopyUrl: session.passportImageR2Key
        ? `/api/admin/ai-registrations/${submissionId}/passport-image`
        : undefined,
      profilePhotoUrl: fields.profilePhotoUrl || undefined,
    });
    booking = created.booking;
  } catch (err) {
    if (err instanceof RegistrationError) {
      return fallbackToReview(err.message);
    }
    throw err;
  }

  await transitionStatus(session.id, "ready_for_review", `staff:${actor.profileId}`);

  await db
    .update(aiRegistrationSessionsTable)
    .set({
      duplicateStatus: duplicate.status,
      duplicateMatches: duplicate.matches as any,
      duplicateCheckedAt: new Date(),
      bookingId: booking.id,
      updatedAt: new Date(),
    })
    .where(eq(aiRegistrationSessionsTable.id, session.id));

  await db.insert(aiRegistrationSubmissionsTable).values({
    id: submissionId,
    sessionId: session.id,
    snapshot: {
      ...cleanSnapshotData(data),
      packageId: fields.packageId,
      ...(staffAddonIds.length > 0 ? { specialRequestAddonIds: staffAddonIds } : {}),
      extractionResult: session.extractionResult,
    },
    reviewData: {
      ...fields,
      ...(staffAddonIds.length > 0 ? { specialRequestAddonIds: staffAddonIds } : { specialRequestAddonIds: undefined }),
    },
    passportImageR2Key: session.passportImageR2Key,
    passportImageHash: session.passportImageHash,
    extractionProvider: session.extractionProvider,
    duplicateStatus: duplicate.status,
    duplicateMatches: duplicate.matches as any,
    status: "approved",
    reviewedById: actor.profileId,
    reviewedAt: new Date(),
    bookingId: booking.id,
  });

  const approvedSession = await transitionStatus(session.id, "approved", `staff:${actor.profileId}`);

  await db.insert(aiRegistrationAuditTable).values({
    id: randomUUID(),
    sessionId: session.id,
    submissionId,
    event: "instant_booking_created",
    actor: `staff:${actor.profileId}`,
    metadata: {
      bookingId: booking.id,
      reference: booking.reference,
      duplicateStatus: duplicate.status,
      ...(selectedAgentId ? { agentId: selectedAgentId } : {}),
    },
  });
  await db.insert(userActivityTable).values({
    id: randomUUID(),
    userId: actor.profileId!,
    eventType: "ai_registration_approved",
    bookingId: booking.id,
  });

  const pkg = staffSpecial.pkg ?? (await availablePackages()).find((p) => p.id === fields.packageId);
  const staffPkgSummary = await resolveBookingPackageSummary(booking, db).catch(() => null);
  const staffPkgInfoLines = buildChatPackageInfoLines(staffPkgSummary, { includeInclusions: true });
  const staffSpecialLines = [
    ...staffPkgInfoLines,
    ...(staffResolvedAddons.addons.length
      ? [`• Special Upgrades: ${staffResolvedAddons.addons.map((a) => formatAddonLabel(a)).join(", ")}`]
      : []),
    ...(fields.specialRequests ? [`• Special Request: ${fields.specialRequests}`] : []),
  ];
  const dupNote =
    duplicate.status === "possible_duplicate"
      ? "\nℹ️ Note: A possible duplicate match was logged on the booking for staff awareness."
      : "";

  const bulkData = data as Record<string, any>;

  // Direct Pilgrim: auto-send Paystack checkout link post-commit (100% backward compatible!)
  if (!selectedAgentId) {
    const staffBalanceNgn = Math.max(
      0,
      Math.round((Number(booking.totalPrice || 0) - Number(booking.amountPaid || 0)) * 100) / 100,
    );
    if (staffBalanceNgn > 0) {
      schedulePostCommitPaystackLink(booking, approvedSession, pkg?.name ?? null);
    }

    if (bulkData.bulkId && bulkData.bulkIndex < bulkData.bulkSize) {
      const next = await getOrCreateSession(msg.channel, msg.channelUserId, true);
      const nextSession = await mergeCollectedData(next.id, {
        ...(actor.isLinked ? actorMetadataPatch(actor) : {}),
        ...bulkCarryoverFlightPatch(bulkData),
        bulkId: bulkData.bulkId,
        bulkSize: bulkData.bulkSize,
        bulkIndex: bulkData.bulkIndex + 1,
        phone: bulkData.phone,
        packageId: bulkData.packageId,
      });
      return {
        session: nextSession,
        deduped: false,
        reply: {
          text: [
            `⚡ Pilgrim ${bulkData.bulkIndex} Booked!`,
            `• Pilgrim: ${booking.fullName || fields.fullName}`,
            `• Booking Ref: ${booking.reference}`,
            ...(pkg ? [`• Package: ${pkg.name} (${formatBookingAmount(booking.totalPrice)})`] : []),
            ...staffSpecialLines,
            dupNote,
            "",
            `Pilgrim ${bulkData.bulkIndex + 1} of ${bulkData.bulkSize}: Send their passport photo or type their full name.`,
          ]
            .filter((l) => l !== undefined)
            .join("\n"),
        },
      };
    }

    const buttons =
      msg.channel === "whatsapp"
        ? [
            { id: `bk_open:${booking.id}`, label: "Open Booking Hub" },
            { id: `bk_handoff:${booking.id}`, label: "Handoff to Dept" },
            { id: "/new", label: "Register Another" },
          ]
        : [
            { id: `bk_open:${booking.id}`, label: "📋 Open Booking Hub" },
            { id: `bk_handoff:${booking.id}`, label: "🔁 Handoff to Dept" },
            { id: "/new", label: "➕ Register Another" },
          ];
    const approvedWithMenu = await persistQuickChoices(approvedSession, quickChoicesFromButtons(buttons));
    return {
      session: approvedWithMenu,
      deduped: false,
      reply: {
        text: [
          "⚡ Booking Created Immediately!",
          `• Pilgrim: ${booking.fullName || fields.fullName}`,
          `• Booking Ref: ${booking.reference}`,
          ...(pkg ? [`• Package: ${pkg.name} (${formatBookingAmount(booking.totalPrice)})`] : []),
          ...staffSpecialLines,
          ...(dupNote ? [dupNote] : []),
          ...holdNotice(booking.capacityHoldExpiresAt),
          "",
          staffBalanceNgn > 0
            ? "If online payment is enabled, a Paystack checkout link will follow right here."
            : "No payment is due for this booking.",
        ].join("\n"),
        buttons,
      },
    };
  }

  // Staff-for-Agent: Do NOT auto-init Paystack (prevents 409 collision with Agent Wallet Approval)
  const netAmountNgn = Math.max(
    0,
    Math.round((Number(booking.totalPrice || 0) - Number(booking.amountPaid || 0)) * 100) / 100,
  );
  const formattedNet = formatBookingAmount(netAmountNgn);
  const agencyDisplay =
    resolvedAgentLabel ||
    agentLabel(
      typeof data.agentName === "string" && data.agentName ? data.agentName : selectedAgentId,
      typeof data.agentCode === "string" ? data.agentCode : undefined,
    );

  if (bulkData.bulkId && bulkData.bulkIndex < bulkData.bulkSize) {
    const next = await getOrCreateSession(msg.channel, msg.channelUserId, true);
    const nextSession = await mergeCollectedData(next.id, {
      ...(actor.isLinked ? actorMetadataPatch(actor) : {}),
      ...bulkCarryoverAgentPatch(bulkData),
      ...bulkCarryoverFlightPatch(bulkData),
      bulkId: bulkData.bulkId,
      bulkSize: bulkData.bulkSize,
      bulkIndex: bulkData.bulkIndex + 1,
      phone: bulkData.phone,
      packageId: bulkData.packageId,
    });
    return {
      session: nextSession,
      deduped: false,
      reply: {
        text: [
          `⚡ Pilgrim ${bulkData.bulkIndex} Booked!`,
          `• Pilgrim: ${booking.fullName || fields.fullName}`,
          `• Booking Ref: ${booking.reference}`,
          `• Agency: ${agencyDisplay}`,
          ...(pkg ? [`• Package: ${pkg.name}`] : []),
          ...staffSpecialLines,
          `• Net Amount Due: ${formattedNet}`,
          ...(dupNote ? [dupNote] : []),
          "",
          `Pilgrim ${bulkData.bulkIndex + 1} of ${bulkData.bulkSize}: Send their passport photo or type their full name.`,
        ].join("\n"),
      },
    };
  }

  // Single pilgrim or final pilgrim N of N in a Staff-for-Agent bulk batch
  let batchSummaryLines: string[] = [];
  if (typeof bulkData.bulkId === "string" && bulkData.bulkId) {
    const batchBookings = await db
      .select({
        reference: bookingsTable.reference,
        fullName: bookingsTable.fullName,
        totalPrice: bookingsTable.totalPrice,
        amountPaid: bookingsTable.amountPaid,
      })
      .from(bookingsTable)
      .where(eq(bookingsTable.batchId, bulkData.bulkId))
      .orderBy(asc(bookingsTable.createdAt));

    if (batchBookings.length > 1) {
      batchSummaryLines = [
        "",
        `All ${batchBookings.length} Booked Pilgrims in Group:`,
        ...batchBookings.map((b, idx) => {
          const bal = Math.max(0, Number(b.totalPrice || 0) - Number(b.amountPaid || 0));
          return `${idx + 1}. ${b.fullName || "Pilgrim"} — ${b.reference} (${formatBookingAmount(bal)})`;
        }),
        actor.canChargeApprovedWallet
          ? "Pay any ref anytime with /pay_link <REF> or /request_wallet <REF>."
          : "Send a Paystack link for any ref anytime with /pay_link <REF>.",
      ];
    }
  }

  const paymentButtons: Array<{ id: string; label: string }> = [];
  if (netAmountNgn > 0) {
    paymentButtons.push({
      id: `pay_paystack:${booking.id}`,
      label:
        session.channel === "whatsapp"
          ? `Send Paystack Link (Full ${formattedNet})`
          : `💳 Send Paystack Link (Full ${formattedNet})`,
    });
    if (actor.canChargeApprovedWallet) {
      paymentButtons.push({
        id: `req_wallet:${booking.id}`,
        label:
          session.channel === "whatsapp"
            ? `Request Agent Wallet Approval (${formattedNet})`
            : `🏦 Request Agent Wallet Approval (${formattedNet})`,
      });
    }
  }
  paymentButtons.push({
    id: "/new",
    label: session.channel === "whatsapp" ? "Register Another" : "➕ Register Another",
  });

  const approvedWithPaymentChoices = await persistQuickChoices(
    approvedSession,
    quickChoicesFromButtons(paymentButtons),
  );

  return {
    session: approvedWithPaymentChoices,
    deduped: false,
    reply: {
      text: [
        "⚡ Agency Booking Created!",
        `• Booking Ref: ${booking.reference}`,
        `• Pilgrim: ${booking.fullName || fields.fullName}`,
        ...(pkg ? [`• Package: ${pkg.name}`] : []),
        ...staffSpecialLines,
        `• Agency: ${agencyDisplay}`,
        `• Net Amount Due: ${formattedNet}`,
        ...(dupNote ? [dupNote] : []),
        ...batchSummaryLines,
        "",
        netAmountNgn > 0 ? "How would you like to collect payment?" : "No payment is due for this booking.",
      ].join("\n"),
      buttons: paymentButtons,
    },
  };
}

/* ── Linked Travel Agent Instant Booking + Payment Choice ─────────────────── */

async function handleAgentInstantBook(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  msg: InboundMessage,
): Promise<AgentTurnResult> {
  const data = (session.collectedData as Record<string, unknown>) || {};

  const fallbackToReview = async (reason: string): Promise<AgentTurnResult> => {
    const confirmedSession = await mergeCollectedData(session.id, {
      confirmed: true,
      quickChoices: undefined,
      lastFeedback: undefined,
    });
    const submitted = await finalizeSubmission(confirmedSession, reason);
    const sData = (submitted.collectedData as Record<string, any>) || {};
    if (sData.bulkId && sData.bulkIndex < sData.bulkSize) {
      const next = await getOrCreateSession(msg.channel, msg.channelUserId, true);
      const nextSession = await mergeCollectedData(next.id, {
        ...(actor.isLinked ? actorMetadataPatch(actor) : {}),
        ...bulkCarryoverFlightPatch(sData),
        bulkId: sData.bulkId,
        bulkSize: sData.bulkSize,
        bulkIndex: sData.bulkIndex + 1,
        phone: sData.phone,
        packageId: sData.packageId,
      });
      return {
        session: nextSession,
        deduped: false,
        reply: {
          text: `⚠️ Pilgrim ${sData.bulkIndex} could not be instant-booked (${reason}), so it was sent to FlyRaudah staff for review.\n\nPilgrim ${sData.bulkIndex + 1} of ${sData.bulkSize}: Send their passport photo or type their full name.`,
        },
      };
    }
    const buttons = menuButtonsForRole(msg.channel, actor, false);
    const withChoices = await persistQuickChoices(submitted, quickChoicesFromButtons(buttons));
    return {
      session: withChoices,
      deduped: false,
      reply: {
        text: `⚠️ Could not instant-book (${reason}).\n\nI've submitted this registration to FlyRaudah staff for quick review instead — linked to your agency for commission attribution.`,
        buttons,
      },
    };
  };

  const cfg = await getRegistrationConfig();
  if (!cfg.agentInstantPaymentChoice) {
    return fallbackToReview("agent instant booking is currently turned off by admin");
  }
  if (!actor.agentId || !actor.profileId) {
    return fallbackToReview("agent account is not linked");
  }
  if (data.packageId === "staff_assign") {
    return fallbackToReview("package is set to 'Let staff choose'");
  }
  if (data.packageDateSkipped === true) {
    return fallbackToReview("flight schedule is set to 'Let staff assign'");
  }
  if (
    !data.packageDateId &&
    typeof data.packageId === "string" &&
    (await getAvailableFlightDates(data.packageId)).dates.length > 0
  ) {
    return fallbackToReview("flight schedule requires staff assignment");
  }

  const cleanedForParse = Object.fromEntries(
    Object.entries(data).filter(
      ([k, v]) => k in reviewFieldsSchema.shape && v !== null && v !== undefined,
    ),
  );
  const parsed = reviewFieldsSchema.safeParse(cleanedForParse);
  if (!parsed.success) {
    return fallbackToReview("some pilgrim details need staff verification");
  }
  const fields = parsed.data;
  const missingReq: string[] = [];
  if (!fields.packageId) missingReq.push("package");
  if (!fields.fullName) missingReq.push("full name");
  if (!fields.phone) missingReq.push("phone");
  if (!fields.passportNumber) missingReq.push("passport number");
  if (!fields.dateOfBirth) missingReq.push("date of birth");
  if (!fields.passportExpiry) missingReq.push("passport expiry");
  if (missingReq.length > 0) {
    return fallbackToReview(`missing ${missingReq.join(", ")}`);
  }

  const today = lagosTodayIso();
  const problem = await checkChatPassport(fields);
  if (problem) return fallbackToReview(problem.message);
  if (fields.dateOfBirth! > today) {
    return fallbackToReview("date of birth is in the future");
  }
  const agentExtraction = (session.extractionResult as Record<string, unknown> | null) || null;
  const agentExtractedDoc =
    typeof agentExtraction?.documentNumber === "string"
      ? normalizePassport(agentExtraction.documentNumber)
      : "";
  const agentFieldDoc = normalizePassport(fields.passportNumber);
  if (data.manualReview === true || !agentExtractedDoc || !agentFieldDoc || agentFieldDoc !== agentExtractedDoc) {
    return fallbackToReview("passport number does not match scanned passport document");
  }

  const [agentRow] = await db
    .select({
      id: agentsTable.id,
      userId: agentsTable.userId,
      businessName: agentsTable.businessName,
      companyName: agentsTable.companyName,
      agentCode: agentsTable.agentCode,
      status: agentsTable.status,
      ownerAccountStatus: profilesTable.accountStatus,
      ownerRole: profilesTable.role,
    })
    .from(agentsTable)
    .innerJoin(profilesTable, eq(agentsTable.userId, profilesTable.id))
    .where(and(eq(agentsTable.id, actor.agentId), eq(agentsTable.userId, actor.profileId)))
    .limit(1);

  if (
    !agentRow ||
    agentRow.status !== "active" ||
    agentRow.ownerAccountStatus !== "active" ||
    agentRow.ownerRole !== "agent"
  ) {
    return fallbackToReview("your travel agency account is not active");
  }

  await db.execute(sql`SELECT pg_advisory_xact_lock(746281009)`);
  const duplicate = await detectDuplicate({
    ...fields,
    passportImageHash: session.passportImageHash,
    excludeSessionId: session.id,
    excludeBatchId: typeof data.bulkId === "string" ? data.bulkId : undefined,
  });
  if (duplicate.status === "duplicate_confirmed") {
    return fallbackToReview("a confirmed duplicate was detected and requires staff review");
  }

  const agentSpecial = await getEligibleSpecialAddons(fields.packageId);
  const agentAddonIds = sanitizeAddonIdsForPackage(fields.specialRequestAddonIds, agentSpecial.addons);
  if (agentAddonIds.length !== (fields.specialRequestAddonIds?.length ?? 0)) {
    return fallbackToReview("a selected special request upgrade requires staff confirmation");
  }
  const agentResolvedAddons = resolveSelectedSpecialRequests(
    agentSpecial.addons,
    agentAddonIds,
    agentSpecial.pkg?.name,
  );
  const agentSpecialLines = [
    ...(agentResolvedAddons.addons.length
      ? [`• Special Upgrades: ${agentResolvedAddons.addons.map((a) => formatAddonLabel(a)).join(", ")}`]
      : []),
    ...(fields.specialRequests ? [`• Special Request: ${fields.specialRequests}`] : []),
  ];

  const submissionId = randomUUID();
  const pilgrimType = detectPilgrimTypeFromDob(fields.dateOfBirth);
  let booking: any;
  try {
    const created = await createBooking({
      ...fields,
      pilgrimType,
      packageId: fields.packageId!,
      packageDateId: fields.packageDateId || undefined,
      departureCity: fields.departureCity || undefined,
      specialRequestAddonIds: agentAddonIds.length > 0 ? agentAddonIds : undefined,
      expectedChannelQuote: typeof data.displayedQuote === "string" ? data.displayedQuote : undefined,
      agentId: agentRow.id,
      batchId: typeof data.bulkId === "string" ? data.bulkId : undefined,
      source: session.channel === "whatsapp" ? "whatsapp_ai" : "telegram_ai",
      aiSessionId: session.id,
      duplicateStatus: duplicate.status,
      duplicateMatches: duplicate.matches,
      passportCopyUrl: session.passportImageR2Key
        ? `/api/admin/ai-registrations/${submissionId}/passport-image`
        : undefined,
      profilePhotoUrl: fields.profilePhotoUrl || undefined,
    });
    booking = created.booking;
  } catch (err) {
    if (err instanceof RegistrationError) {
      return fallbackToReview(err.message);
    }
    throw err;
  }

  await transitionStatus(session.id, "ready_for_review", `agent:${actor.profileId}`);

  await db
    .update(aiRegistrationSessionsTable)
    .set({
      duplicateStatus: duplicate.status,
      duplicateMatches: duplicate.matches as any,
      duplicateCheckedAt: new Date(),
      bookingId: booking.id,
      updatedAt: new Date(),
    })
    .where(eq(aiRegistrationSessionsTable.id, session.id));

  await db.insert(aiRegistrationSubmissionsTable).values({
    id: submissionId,
    sessionId: session.id,
    snapshot: {
      ...cleanSnapshotData(data),
      packageId: fields.packageId,
      ...(agentAddonIds.length > 0 ? { specialRequestAddonIds: agentAddonIds } : {}),
      extractionResult: session.extractionResult,
      agentInstantBooked: true,
      needsPassportSpotCheck: true,
    },
    reviewData: {
      ...fields,
      ...(agentAddonIds.length > 0 ? { specialRequestAddonIds: agentAddonIds } : { specialRequestAddonIds: undefined }),
    },
    passportImageR2Key: session.passportImageR2Key,
    passportImageHash: session.passportImageHash,
    extractionProvider: session.extractionProvider,
    duplicateStatus: duplicate.status,
    duplicateMatches: duplicate.matches as any,
    status: "approved",
    reviewedById: null,
    reviewedAt: new Date(),
    bookingId: booking.id,
  });

  const approvedSession = await transitionStatus(session.id, "approved", `agent:${actor.profileId}`);

  await db.insert(aiRegistrationAuditTable).values({
    id: randomUUID(),
    sessionId: session.id,
    submissionId,
    event: "agent_instant_booking_created",
    actor: `agent:${actor.profileId}`,
    metadata: {
      bookingId: booking.id,
      reference: booking.reference,
      agentId: agentRow.id,
      duplicateStatus: duplicate.status,
    },
  });
  await db.insert(userActivityTable).values({
    id: randomUUID(),
    userId: actor.profileId,
    eventType: "agent_ai_booking_created",
    bookingId: booking.id,
  });

  const pkg = (await availablePackages()).find((p) => p.id === fields.packageId);
  const agentPkgSummary = await resolveBookingPackageSummary(booking, db).catch(() => null);
  const agentPkgInfoLines = buildChatPackageInfoLines(agentPkgSummary, { includeInclusions: true });
  const netAmountNgn = Math.max(
    0,
    Math.round((Number(booking.totalPrice || 0) - Number(booking.amountPaid || 0)) * 100) / 100,
  );
  const formattedNet = formatBookingAmount(netAmountNgn);
  const agencyDisplay = agentLabel(agentDisplayName(agentRow), agentRow.agentCode);
  const walletBalance = await runOutsideTransaction(() => getAgentWalletBalance(agentRow.id)).catch(
    () => null,
  );
  const bulkData = data as Record<string, any>;

  if (bulkData.bulkId && bulkData.bulkIndex < bulkData.bulkSize) {
    const next = await getOrCreateSession(msg.channel, msg.channelUserId, true);
    const nextSession = await mergeCollectedData(next.id, {
      ...(actor.isLinked ? actorMetadataPatch(actor) : {}),
      ...bulkCarryoverFlightPatch(bulkData),
      bulkId: bulkData.bulkId,
      bulkSize: bulkData.bulkSize,
      bulkIndex: bulkData.bulkIndex + 1,
      phone: bulkData.phone,
      packageId: bulkData.packageId,
    });
    return {
      session: nextSession,
      deduped: false,
      reply: {
        text: [
          `⚡ Pilgrim ${bulkData.bulkIndex} Booked!`,
          `• Pilgrim: ${booking.fullName || fields.fullName}`,
          `• Booking Ref: ${booking.reference}`,
          `• Agency: ${agencyDisplay}`,
          ...(pkg ? [`• Package: ${pkg.name}`] : []),
          ...agentPkgInfoLines,
          ...agentSpecialLines,
          `• Net Amount Due: ${formattedNet}`,
          "",
          `Pilgrim ${bulkData.bulkIndex + 1} of ${bulkData.bulkSize}: Send their passport photo or type their full name.`,
        ].join("\n"),
      },
    };
  }

  let batchSummaryLines: string[] = [];
  if (typeof bulkData.bulkId === "string" && bulkData.bulkId) {
    const batchBookings = await db
      .select({
        reference: bookingsTable.reference,
        fullName: bookingsTable.fullName,
        totalPrice: bookingsTable.totalPrice,
        amountPaid: bookingsTable.amountPaid,
      })
      .from(bookingsTable)
      .where(eq(bookingsTable.batchId, bulkData.bulkId))
      .orderBy(asc(bookingsTable.createdAt));

    if (batchBookings.length > 1) {
      batchSummaryLines = [
        "",
        `All ${batchBookings.length} Booked Pilgrims in Group:`,
        ...batchBookings.map((b, idx) => {
          const bal = Math.max(0, Number(b.totalPrice || 0) - Number(b.amountPaid || 0));
          return `${idx + 1}. ${b.fullName || "Pilgrim"} — ${b.reference} (${formatBookingAmount(bal)})`;
        }),
        "Pay any ref anytime with /pay_link <REF> or /pay_my_wallet <REF>.",
      ];
    }
  }

  const walletSuffix = walletBalance !== null ? ` (Bal: ${formatBookingAmount(walletBalance)})` : "";
  const paymentButtons: Array<{ id: string; label: string }> = [
    ...(netAmountNgn > 0
      ? [
          {
            id: `agent_pay_paystack:${booking.id}`,
            label:
              session.channel === "whatsapp"
                ? `Pay via Paystack Link (${formattedNet})`
                : `💳 Pay via Paystack Link (${formattedNet})`,
          },
          {
            id: `agent_pay_wallet:${booking.id}`,
            label:
              session.channel === "whatsapp"
                ? `Pay from My Agent Wallet${walletSuffix}`
                : `🏦 Pay from My Agent Wallet${walletSuffix}`,
          },
        ]
      : []),
    {
      id: "/new",
      label: session.channel === "whatsapp" ? "Register Another" : "➕ Register Another",
    },
  ];

  const approvedWithPaymentChoices = await persistQuickChoices(
    approvedSession,
    quickChoicesFromButtons(paymentButtons),
  );

  return {
    session: approvedWithPaymentChoices,
    deduped: false,
    reply: {
      text: [
        "⚡ Agency Booking Created!",
        `• Booking Ref: ${booking.reference}`,
        `• Pilgrim: ${booking.fullName || fields.fullName}`,
        ...(pkg ? [`• Package: ${pkg.name}`] : []),
        ...agentPkgInfoLines,
        ...agentSpecialLines,
        `• Agency: ${agencyDisplay}`,
        `• Agency Net Amount: ${formattedNet}`,
        ...(walletBalance !== null ? [`• Your Agent Wallet Balance: ${formatBookingAmount(walletBalance)}`] : []),
        ...holdNotice(booking.capacityHoldExpiresAt),
        ...batchSummaryLines,
        "",
        netAmountNgn > 0 ? "How would you like to pay right now?" : "No payment is due for this booking.",
      ].join("\n"),
      buttons: paymentButtons,
    },
  };
}

/* ── Hybrid Smart Auto-Approve for Clean Normal-User Registrations ─────────── */

async function checkChatPassport(data: {passportExpiry?:unknown; packageDateId?:unknown; packageId?:unknown}) {
  if (!data.passportExpiry) return null;
  const flight = typeof data.packageDateId==="string" ? await db.query.packageDatesTable.findFirst({
    where:eq(packageDatesTable.id,data.packageDateId),columns:{outbound:true}
  }) : null;
  const pkg = !flight && typeof data.packageId==="string" && data.packageId!=="staff_assign"
    ? await db.query.packagesTable.findFirst({where:eq(packagesTable.id,data.packageId),columns:{departureDate:true}}) : null;
  return passportValidity(data.passportExpiry,lagosTodayIso(),flight?.outbound ?? pkg?.departureDate);
}

async function handleNormalUserSmartAutoApprove(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  msg: InboundMessage,
): Promise<AgentTurnResult> {
  const data = (session.collectedData as Record<string, unknown>) || {};

  const fallbackToManualReview = async (reason: string): Promise<AgentTurnResult> => {
    await recordAudit(session.id, undefined, "auto_approve_fallback", "system:auto_approve", {
      reason,
    }).catch(() => {});
    const submitted = await finalizeSubmission(session, reason);
    const sData = (submitted.collectedData as Record<string, any>) || {};
    if (sData.bulkId && sData.bulkIndex < sData.bulkSize) {
      const next = await getOrCreateSession(msg.channel, msg.channelUserId, true);
      const nextSession = await mergeCollectedData(next.id, {
        ...(actor.isLinked ? actorMetadataPatch(actor) : {}),
        ...bulkCarryoverFlightPatch(sData),
        bulkId: sData.bulkId,
        bulkSize: sData.bulkSize,
        bulkIndex: sData.bulkIndex + 1,
        phone: sData.phone,
        packageId: sData.packageId,
      });
      return {
        session: nextSession,
        deduped: false,
        reply: {
          text: `Pilgrim ${sData.bulkIndex} submitted for quick staff review. Pilgrim ${sData.bulkIndex + 1} of ${sData.bulkSize}: what's their full name? Send a separate passport photo for this pilgrim.`,
        },
      };
    }
    const built = await buildReplyWithChoices(submitted, actor);
    const saved = await persistQuickChoices(submitted, built.quickChoices, built.hadFeedback, built.displayedQuote, built.sessionPatch);
    return { session: saved, deduped: false, reply: built.reply };
  };

  // Guardrail 1: Must have selected a real package (not staff_assign) and not deferred flight date to staff
  if (!data.packageId || data.packageId === "staff_assign") {
    return fallbackToManualReview("package set to 'Let staff choose'");
  }
  if (data.packageDateSkipped === true) {
    return fallbackToManualReview("flight schedule requires staff assignment");
  }
  if (
    !data.packageDateId &&
    typeof data.packageId === "string" &&
    (await getAvailableFlightDates(data.packageId)).dates.length > 0
  ) {
    return fallbackToManualReview("flight schedule requires staff assignment");
  }

  // Guardrail 2: Must have an uploaded passport photo with clean, acceptable AI OCR extraction
  const extraction = (session.extractionResult as Record<string, unknown> | null) || null;
  if (
    data.manualReview === true ||
    !session.passportImageR2Key ||
    !extraction ||
    extraction.isAcceptableQuality !== true ||
    typeof extraction.documentNumber !== "string" ||
    !extraction.documentNumber.trim()
  ) {
    return fallbackToManualReview("passport scan requires manual staff verification");
  }

  // Guardrail 3: Strict schema & required fields check
  const cleanedForParse = Object.fromEntries(
    Object.entries(data).filter(
      ([k, v]) => k in reviewFieldsSchema.shape && v !== null && v !== undefined,
    ),
  );
  const parsed = reviewFieldsSchema.safeParse(cleanedForParse);
  if (!parsed.success) {
    return fallbackToManualReview("pilgrim fields require manual verification");
  }
  const fields = parsed.data;
  if (
    !fields.packageId ||
    !fields.fullName ||
    !fields.phone ||
    !fields.passportNumber ||
    !fields.dateOfBirth ||
    !fields.passportExpiry
  ) {
    return fallbackToManualReview("missing required pilgrim or passport fields");
  }
  const extractedDocNorm = normalizePassport(extraction.documentNumber);
  const fieldDocNorm = normalizePassport(fields.passportNumber);
  if (!extractedDocNorm || !fieldDocNorm || fieldDocNorm !== extractedDocNorm) {
    return fallbackToManualReview("passport number does not match scanned passport document");
  }

  // Guardrail 4: Date of birth valid & passport valid > 6 calendar months from today (Africa/Lagos) and departure
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Lagos" }).format(new Date());
  if (fields.dateOfBirth > today) {
    return fallbackToManualReview("date of birth is in the future");
  }
  const minExpiryFromToday = addMonthsIso(today, 6);
  if (fields.passportExpiry <= minExpiryFromToday) {
    return fallbackToManualReview("passport expires within 6 months");
  }

  const invalidExpiry=passportValidity(fields.passportExpiry,today);
  if(invalidExpiry?.blocked) return fallbackToManualReview(invalidExpiry.message);

  // Guardrail 5: Package must be active, priced > 0, and have open seats
  const pkgRow = await db.query.packagesTable.findFirst({
    where: eq(packagesTable.id, fields.packageId),
  });
  if (!pkgRow || !isPublishedPackage(pkgRow) || isRegistrationClosed(pkgRow)) {
    return fallbackToManualReview("selected package is no longer active");
  }
  if (Number(pkgRow.price || 0) <= 0) {
    return fallbackToManualReview("package price requires staff confirmation");
  }
  if (pkgRow.capacity > 0 && Number(pkgRow.currentBookings ?? 0) >= Number(pkgRow.capacity)) {
    return fallbackToManualReview("selected package is currently full");
  }
  let effectiveDepartureDate: string | null = null;
  if (fields.packageDateId) {
    const [selectedFlight] = await db
      .select({ outbound: packageDatesTable.outbound })
      .from(packageDatesTable)
      .where(eq(packageDatesTable.id, fields.packageDateId))
      .limit(1);
    if (selectedFlight?.outbound) {
      const selIso = String(selectedFlight.outbound).slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(selIso) && selIso > today) {
        effectiveDepartureDate = selIso;
      }
    }
  }
  if (!effectiveDepartureDate && pkgRow.departureDate) {
    const depIso = String(pkgRow.departureDate).slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(depIso) && depIso > today) {
      effectiveDepartureDate = depIso;
    }
  }
  if (!effectiveDepartureDate) {
    const [earliestOpenDate] = await db
      .select({ outbound: packageDatesTable.outbound })
      .from(packageDatesTable)
      .where(
        and(
          eq(packageDatesTable.status, "open"),
          sql`${packageDatesTable.outbound} > ${today}`,
          packageFlightScope(pkgRow),
        ),
      )
      .orderBy(asc(packageDatesTable.outbound))
      .limit(1);
    if (earliestOpenDate?.outbound) {
      const openIso = String(earliestOpenDate.outbound).slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(openIso) && openIso > today) {
        effectiveDepartureDate = openIso;
      }
    }
  }
  if (effectiveDepartureDate) {
    const minExpiryFromDep = addMonthsIso(effectiveDepartureDate, 6);
    if (fields.passportExpiry <= minExpiryFromDep) {
      return fallbackToManualReview("passport expires within 6 months of departure date");
    }
  }

  // Guardrail 6: Strict zero-duplicate requirement (BOTH confirmed AND possible duplicates go to staff review)
  await db.execute(sql`SELECT pg_advisory_xact_lock(746281009)`);
  const duplicate = await detectDuplicate({
    ...fields,
    passportImageHash: session.passportImageHash,
    excludeSessionId: session.id,
    excludeBatchId: typeof data.bulkId === "string" ? data.bulkId : undefined,
  });
  if (duplicate.status !== "no_duplicate_detected") {
    return fallbackToManualReview(
      duplicate.status === "duplicate_confirmed"
        ? "confirmed duplicate detected"
        : "possible duplicate detected",
    );
  }

  const userSpecial = await getEligibleSpecialAddons(fields.packageId);
  const requestedUserAddons = Array.isArray(fields.specialRequestAddonIds)
    ? Array.from(new Set(fields.specialRequestAddonIds.map((id) => id.trim()).filter(Boolean)))
    : [];
  const userAddonIds = sanitizeAddonIdsForPackage(requestedUserAddons, userSpecial.addons);
  if (requestedUserAddons.length > 0 && userAddonIds.length !== requestedUserAddons.length) {
    return fallbackToManualReview("a selected special request upgrade requires staff confirmation");
  }
  const userResolvedAddons = resolveSelectedSpecialRequests(
    userSpecial.addons,
    userAddonIds,
    pkgRow.name,
  );
  const userSpecialLines = [
    ...(userResolvedAddons.addons.length
      ? [`• Special Upgrades: ${userResolvedAddons.addons.map((a) => formatAddonLabel(a)).join(", ")}`]
      : []),
    ...(fields.specialRequests ? [`• Special Request: ${fields.specialRequests}`] : []),
  ];

  // All guardrails passed! Create pending booking and immediately auto-send full-amount Paystack link
  const submissionId = randomUUID();
  const pilgrimType = detectPilgrimTypeFromDob(fields.dateOfBirth);
  let booking: any;
  try {
    const created = await createBooking({
      ...fields,
      pilgrimType,
      packageId: fields.packageId,
      packageDateId: fields.packageDateId || undefined,
      departureCity: fields.departureCity || undefined,
      specialRequestAddonIds: userAddonIds.length > 0 ? userAddonIds : undefined,
      expectedChannelQuote: typeof data.displayedQuote === "string" ? data.displayedQuote : undefined,
      userId: actor.isLinked && actor.profileId ? actor.profileId : undefined,
      batchId: typeof data.bulkId === "string" ? data.bulkId : undefined,
      source: session.channel === "whatsapp" ? "whatsapp_ai" : "telegram_ai",
      aiSessionId: session.id,
      duplicateStatus: duplicate.status,
      duplicateMatches: duplicate.matches,
      passportCopyUrl: `/api/admin/ai-registrations/${submissionId}/passport-image`,
      profilePhotoUrl: fields.profilePhotoUrl || undefined,
    });
    booking = created.booking;
  } catch (err) {
    if (err instanceof RegistrationError) {
      return fallbackToManualReview(err.message);
    }
    throw err;
  }

  await transitionStatus(session.id, "ready_for_review", "system:auto_approve");

  await db
    .update(aiRegistrationSessionsTable)
    .set({
      duplicateStatus: duplicate.status,
      duplicateMatches: duplicate.matches as any,
      duplicateCheckedAt: new Date(),
      bookingId: booking.id,
      updatedAt: new Date(),
    })
    .where(eq(aiRegistrationSessionsTable.id, session.id));

  await db.insert(aiRegistrationSubmissionsTable).values({
    id: submissionId,
    sessionId: session.id,
    snapshot: {
      ...cleanSnapshotData(data),
      packageId: fields.packageId,
      ...(userAddonIds.length > 0 ? { specialRequestAddonIds: userAddonIds } : {}),
      extractionResult: session.extractionResult,
      autoApproved: true,
      needsPassportSpotCheck: true,
    },
    reviewData: {
      ...fields,
      ...(userAddonIds.length > 0 ? { specialRequestAddonIds: userAddonIds } : { specialRequestAddonIds: undefined }),
    },
    passportImageR2Key: session.passportImageR2Key,
    passportImageHash: session.passportImageHash,
    extractionProvider: session.extractionProvider,
    duplicateStatus: duplicate.status,
    duplicateMatches: duplicate.matches as any,
    status: "approved",
    reviewedById: null,
    reviewedAt: new Date(),
    bookingId: booking.id,
  });

  const approvedSession = await transitionStatus(session.id, "approved", "system:auto_approve");

  await db.insert(aiRegistrationAuditTable).values({
    id: randomUUID(),
    sessionId: session.id,
    submissionId,
    event: "auto_approved_clean_registration",
    actor: "system:auto_approve",
    metadata: {
      bookingId: booking.id,
      reference: booking.reference,
      packageId: pkgRow.id,
      needsPassportSpotCheck: true,
    },
  });

  const userBalanceNgn = Math.max(
    0,
    Math.round((Number(booking.totalPrice || 0) - Number(booking.amountPaid || 0)) * 100) / 100,
  );
  if (userBalanceNgn > 0) {
    schedulePostCommitPaystackLink(booking, approvedSession, pkgRow.name);
  }

  const userPkgSummary = await resolveBookingPackageSummary(booking, db).catch(() => null);
  const userPkgInfoLines = buildChatPackageInfoLines(userPkgSummary, { includeInclusions: true });

  const bulkData = data as Record<string, any>;
  if (bulkData.bulkId && bulkData.bulkIndex < bulkData.bulkSize) {
    const next = await getOrCreateSession(msg.channel, msg.channelUserId, true);
    const nextSession = await mergeCollectedData(next.id, {
      ...(actor.isLinked ? actorMetadataPatch(actor) : {}),
      ...bulkCarryoverFlightPatch(bulkData),
      bulkId: bulkData.bulkId,
      bulkSize: bulkData.bulkSize,
      bulkIndex: bulkData.bulkIndex + 1,
      phone: bulkData.phone,
      packageId: bulkData.packageId,
    });
    return {
      session: nextSession,
      deduped: false,
      reply: {
        text: [
          `✅ Pilgrim ${bulkData.bulkIndex} Confirmed & Booked!`,
          `• Pilgrim: ${booking.fullName || fields.fullName}`,
          `• Booking Ref: ${booking.reference}`,
          `• Package: ${pkgRow.name} (${formatBookingAmount(booking.totalPrice)})`,
          ...userPkgInfoLines,
          ...userSpecialLines,
          ...(userBalanceNgn > 0
            ? ["• Your full-amount Paystack payment link will follow here. If it doesn't arrive, send /payment_help.", ...holdNotice(booking.capacityHoldExpiresAt)]
            : ["• No payment is due for this booking."]),
          "",
          `Pilgrim ${bulkData.bulkIndex + 1} of ${bulkData.bulkSize}: Send their passport photo or type their full name.`,
        ].join("\n"),
      },
    };
  }

  const buttons = menuButtonsForRole(msg.channel, actor, false);
  const approvedWithMenu = await persistQuickChoices(approvedSession, quickChoicesFromButtons(buttons));
  return {
    session: approvedWithMenu,
    deduped: false,
    reply: {
      text: [
        "✅ Registration Confirmed & Booking Created!",
        `• Pilgrim: ${booking.fullName || fields.fullName}`,
        `• Booking Ref: ${booking.reference}`,
        `• Package: ${pkgRow.name} (${formatBookingAmount(booking.totalPrice)})`,
        ...userPkgInfoLines,
        ...userSpecialLines,
        "",
        ...(userBalanceNgn > 0
          ? [
              ...holdNotice(booking.capacityHoldExpiresAt),
              "Your secure full-amount Paystack payment link will follow here. If it doesn't arrive, send /payment_help. Once paid, your Official Payment Receipt will be sent automatically!",
            ]
          : ["No payment is due for this booking."]),
      ].join("\n"),
      buttons,
    },
  };
}

/* ── Reply Builder (with numbered quick-choices metadata) ─────────────────── */

async function buildReplyWithChoices(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  showWelcomeGuide = false,
) {
  const built = await buildReplyContent(session, actor, showWelcomeGuide);
  if (built.reply?.text.includes(FLIGHT_SELECTED) &&
      (built.sessionPatch?.packageDateId || (session.collectedData as Record<string, unknown> | null)?.packageDateId)) {
    built.reply.schedulePreview = true;
    const source = built.sessionPatch?.packageDateId ? built.sessionPatch : session.collectedData as Record<string, unknown> | null;
    if (typeof source?.scheduleAirline === "string") built.reply.scheduleAirline = source.scheduleAirline;
  }
  return built;
}

async function buildReplyContent(
  session: AiRegistrationSession,
  actor: ResolvedChannelActor,
  showWelcomeGuide = false,
): Promise<{
  reply?: OutboundReply;
  quickChoices?: QuickChoice[];
  availableSelections?: string[];
  displayedQuote?: string;
  hadFeedback?: boolean;
  sessionPatch?: Record<string, unknown>;
}> {
  if (session.status === "pending_review") {
    const data = (session.collectedData as Record<string, any>) || {};
    const isAgent = data.actorRole === "agent" || actor.actorRole === "agent";
    const agencyNote = isAgent
      ? ` — linked to ${data.agentName || actor.agentName || "your agency"} for commission attribution`
      : actor.actorRole === "staff" && data.agentId
        ? ` — attributed to ${agentLabel(String(data.agentName || "Agency"), typeof data.agentCode === "string" ? data.agentCode : undefined)}`
        : "";
    const buttons = menuButtonsForRole(session.channel, actor, true);
    const reply: OutboundReply = {
      text: data.bulkId
        ? `Pilgrim ${data.bulkIndex} of ${data.bulkSize} submitted for staff review${agencyNote}. We’ll send the outcome here. Send /track to check each registration.\n\nWant to register another pilgrim or ask a question? Tap below anytime.`
        : `Submitted! Your registration is now with our staff for quick review${agencyNote}. We'll message you here once it's approved.\n\nNeed to register another pilgrim or ask about FlyRaudah? Tap a button below or send a new passport photo anytime.`,
      buttons,
    };
    return { reply, quickChoices: quickChoicesFromButtons(buttons), hadFeedback: Boolean(data.lastFeedback) };
  }

  const data: Record<string, any> = { ...((session.collectedData as Record<string, any>) || {}) };
  const bulkTag = data.bulkId ? ` (Pilgrim ${data.bulkIndex} of ${data.bulkSize})` : "";
  const hadFeedback = typeof data.lastFeedback === "string" && Boolean(data.lastFeedback.trim());
  let feedbackPrefix = hadFeedback ? `${data.lastFeedback.trim()}\n\n` : "";
  let sessionPatch: Record<string, unknown> | undefined;

  // Render active Flight Schedule Picker (or re-open it if a package with >=2 open schedules
  // had awaitingFlightDate cleared by /menu, /special, /for_agent, or inline phone: correction)
  if (
    session.status === "collecting" &&
    typeof data.packageId === "string" &&
    data.packageId !== "staff_assign"
  ) {
    const needsFlightCheck =
      Boolean(data.awaitingFlightDate) ||
      (!data.packageDateId &&
        !data.awaitingSpecialRequest &&
        !data.awaitingAgentSelect &&
        !data.awaitingBulkCount &&
        (session.currentStep === "awaiting_passport_image" || session.currentStep === "awaiting_confirmation"));

    if (needsFlightCheck) {
      const { pkg, dates } = await getAvailableFlightDates(data.packageId, requestedPlaces(data));
      if (pkg && dates.length > 0 && (pkg.flightRequired || !data.packageDateSkipped || data.awaitingFlightDate)) {
        const totalPages = Math.max(1, Math.ceil(dates.length / FLIGHT_DATE_PAGE_SIZE));
        const requestedPage = Number.isInteger(Number(data.flightDatePage)) ? Number(data.flightDatePage) : 0;
        const safePage = Math.max(0, Math.min(totalPages - 1, requestedPage));
        const builtFlight = buildFlightDatePickerPayload({
          session,
          pkgName: pkg.name,
          required: pkg.flightRequired,
          dates,
          page: safePage,
          selectedDateId: typeof data.packageDateId === "string" ? data.packageDateId : undefined,
          bulkTag,
          feedbackPrefix,
          hadFeedback,
        });
        return {
          ...builtFlight,
          sessionPatch: {
            awaitingFlightDate: true,
            flightDatePage: safePage,
            flightDateMenu: builtFlight.flightDateMenu,
          },
        };
      } else if (data.awaitingFlightDate) {
        sessionPatch = {
          awaitingFlightDate: undefined,
          flightDatePage: undefined,
          flightDateMenu: undefined,
        };
      }
    }
  }

  switch (session.currentStep) {
    case "awaiting_name": {
      if (showWelcomeGuide && !data.bulkId) {
        const buttons = menuButtonsForRole(session.channel, actor, true);
        const bodyPrompt =
          actor.actorRole === "staff"
            ? "Send a pilgrim's passport photo (or full name) to register, send /booking <REF> or /find <name> to collaborate on any booking, or pick an option below."
            : "Choose an option below — or simply send a clear photo of the passport data page (or type a full name) right now to start for 1 pilgrim.";
        const footerHint =
          actor.actorRole === "staff"
            ? "Send /help anytime for all commands."
            : "Send /help for commands or /human to talk to our team.";
        const reply: OutboundReply = {
          text: [
            roleGreetingTitle(actor),
            "",
            bodyPrompt,
            "",
            footerHint,
          ].join("\n"),
          buttons,
        };
        return { reply, quickChoices: quickChoicesFromButtons(buttons), hadFeedback };
      }
      return {
        reply: {
          text: `${feedbackPrefix}Step 1 of 4${bulkTag} — Send a clear photo of the passport data page OR type the pilgrim's full name.`,
        },
        hadFeedback,
      };
    }

    case "awaiting_contact": {
      const canUseOwnWhatsApp =
        session.channel === "whatsapp" &&
        actor.actorRole === "user" &&
        Boolean(session.phone && session.phone.replace(/\D/g, "").length >= 7);

      if (canUseOwnWhatsApp) {
        const digits = session.phone!.replace(/\D/g, "");
        const displayPhone = `+${digits}`;
        const buttons = [{ id: "use_my_phone", label: `Use ${displayPhone}`.slice(0, 20) }];
        return {
          reply: {
            text: `${feedbackPrefix}Step 2 of 4${bulkTag}${data.fullName ? ` (${data.fullName})` : ""} — What is the best phone number to reach you on? Type a number (e.g. 08031234567) or reply 1 to use your WhatsApp number (${displayPhone}).`,
            buttons,
            suppressButtonMenu: true,
          },
          quickChoices: [{ key: "1", action: "use_my_phone" }],
          hadFeedback,
        };
      }
      return {
        reply: {
          text: `${feedbackPrefix}Step 2 of 4${bulkTag}${data.fullName ? ` (${data.fullName})` : ""} — What is the best phone number to reach them on? (e.g. 08031234567)`,
        },
        hadFeedback,
      };
    }

    case "awaiting_package": {
      const places = requestedPlaces(data);
      const allPkgs = await availablePackages(places);
      const totalPages = Math.max(1, Math.ceil(allPkgs.length / PACKAGE_PAGE_SIZE));
      const requestedPage = Number.isInteger(Number(data.packagePage)) ? Number(data.packagePage) : 0;
      const page = Math.max(0, Math.min(totalPages - 1, requestedPage));
      const options = allPkgs.slice(page * PACKAGE_PAGE_SIZE, (page + 1) * PACKAGE_PAGE_SIZE);
      const effectiveAgentId = effectiveAgentIdFor(data, actor);

      const quotedOptions = await Promise.all(
        options.map(async (p) => {
          const basePrice = Number(p.price || 0);
          if (effectiveAgentId && Number.isFinite(basePrice) && basePrice > 0) {
            const quote = await quoteAgentPackagePrice(effectiveAgentId, p.id, basePrice).catch(() => null);
            if (quote && quote.netPrice < quote.basePrice) {
              return {
                pkg: p,
                unitPrice: quote.netPrice,
                displayPrice: `${formatBookingAmount(quote.netPrice)} (Agency rate; std ${formatBookingAmount(quote.basePrice)})`,
                shortPrice: formatBookingAmount(quote.netPrice),
              };
            }
          }
          return {
            pkg: p,
            unitPrice: basePrice > 0 ? basePrice : undefined,
            displayPrice: formatNaira(p.price),
            shortPrice: formatNaira(p.price),
          };
        }),
      );

      const listLines = quotedOptions.map((item, idx) => {
        const offer = `${idx + 1}. ${item.pkg.name} — ${item.displayPrice}`;
        return places && places > 1 && item.unitPrice !== undefined
          ? `${offer} each\n   ${formatBookingAmount(item.unitPrice * places)} for ${places}` : offer;
      });
      listLines.push("0. Let staff choose package");

      const navHints: string[] = [];
      const quickChoices: QuickChoice[] = options.map((p, idx) => ({
        key: String(idx + 1),
        action: p.id,
      }));
      quickChoices.push({ key: "0", action: "staff" });

      const navButtons: Array<{ id: string; label: string }> = [];
      if (page > 0) {
        navHints.push("Reply P for previous packages");
        quickChoices.push({ key: "p", action: "pkg_prev" });
        navButtons.push({ id: "pkg_prev", label: "⬅️ Previous packages" });
      }
      if (page + 1 < totalPages) {
        navHints.push("Reply N for more packages");
        quickChoices.push({ key: "n", action: "pkg_next" });
        navButtons.push({ id: "pkg_next", label: "More packages ➡️" });
      }

      const pageTag = totalPages > 1 ? ` (Page ${page + 1} of ${totalPages})` : "";
      const agencyLine =
        actor.actorRole === "staff" && data.agentId
          ? `Agency: ${agentLabel(String(data.agentName || "Selected Agency"), typeof data.agentCode === "string" ? data.agentCode : undefined)}`
          : "";
      const promptLines = [
        places
          ? `${feedbackPrefix}Umrah for ${places} ${places === 1 ? "pilgrim" : "pilgrims"}${pageTag}`
          : `${feedbackPrefix}Step 3 of 4${bulkTag}${pageTag} — Choose a package by number (or let our staff assign one):`,
        ...(agencyLine ? [agencyLine] : []),
        ...(places && !options.length ? ["No matching Umrah package is available right now. Send /human for help."] : []),
        ...(places && options.length ? ["Reply with a package number or name."] : []),
        "",
        ...listLines,
        ...(places && places > 1 ? ["", "Group totals use adult rates before extras. Each place is held and paid for separately."] : []),
        ...(options.length>1 ? ["", "Type compare 1 2 to compare two packages on this page."] : []),
        ...(navHints.length ? ["", navHints.join(" · ")] : []),
      ];

      const buttons =
        session.channel === "telegram"
          ? [
              ...quotedOptions.map((item) => ({
                id: item.pkg.id,
                label: `${item.pkg.name.slice(0, 22)} (${item.shortPrice})`,
              })),
              ...navButtons,
              { id: "staff", label: "Let staff choose package" },
            ]
          : options.length <= 2 && totalPages === 1
            ? [
                ...options.map((p) => ({ id: p.id, label: p.name.slice(0, 20) })),
                { id: "staff", label: "Let staff choose" },
              ]
            : undefined;

      return {
        reply: {
          text: promptLines.join("\n"),
          buttons,
          suppressButtonMenu: true,
        },
        quickChoices,
        hadFeedback,
      };
    }

    case "awaiting_passport_image": {
      const warnPrefix = feedbackPrefix ? `⚠️ ${feedbackPrefix}` : "";
      return {
        reply: {
          text: `${warnPrefix}Step 4 of 4${bulkTag} — Please send a clear photo of the passport's data page (good lighting, all 4 corners visible, no glare).` +
            (data.scanNeedsHelp ? "\n\nOr send /manual_review to have staff check the uploaded page. Send /human for help." : ""),
        },
        hadFeedback,
        ...(sessionPatch ? { sessionPatch } : {}),
      };
    }

    case "awaiting_confirmation": {
      const effectiveAgentId = effectiveAgentIdFor(data, actor);
      let packageDisplay = "To be assigned by staff";
      let quotedBaseOrNet: number | null = null;
      const specialInfo = await getEligibleSpecialAddons(
        typeof data.packageId === "string" ? data.packageId : null,
      );
      if (data.packageId && data.packageId !== "staff_assign") {
        const pkg = specialInfo.pkg ?? (await availablePackages()).find((p) => p.id === data.packageId);
        if (pkg) {
          const pilgrimType = detectPilgrimTypeFromDob(typeof data.dateOfBirth === "string" ? data.dateOfBirth : undefined);
          const fareTag = pilgrimType === "infant" ? "Infant fare" : pilgrimType === "child" ? "Child fare" : null;
          const basePrice =
            pilgrimType === "child" || pilgrimType === "infant"
              ? await assistedPrice(db, String(pkg.price ?? 0), pkg.pricingOverrides, pilgrimType)
              : Number(pkg.price || 0);
          if (effectiveAgentId && Number.isFinite(basePrice) && basePrice > 0) {
            const quote = await quoteAgentPackagePrice(effectiveAgentId, pkg.id, basePrice).catch(() => null);
            quotedBaseOrNet = quote ? quote.netPrice : basePrice;
            if (quote && quote.netPrice < quote.basePrice) {
              packageDisplay = fareTag
                ? `${pkg.name} — ${formatBookingAmount(quote.netPrice)} (${fareTag}, Agency rate; std ${formatBookingAmount(quote.basePrice)})`
                : `${pkg.name} — ${formatBookingAmount(quote.netPrice)} (Agency rate; std ${formatBookingAmount(quote.basePrice)})`;
            } else {
              packageDisplay = fareTag
                ? `${pkg.name} — ${formatBookingAmount(basePrice)} (${fareTag})`
                : `${pkg.name} — ${formatNaira(pkg.price)}`;
            }
          } else {
            quotedBaseOrNet = Number.isFinite(basePrice) && basePrice >= 0 ? (basePrice > 0 || fareTag ? basePrice : null) : null;
            packageDisplay = fareTag
              ? `${pkg.name} — ${formatBookingAmount(basePrice)} (${fareTag})`
              : `${pkg.name} — ${formatNaira(pkg.price)}`;
          }
        } else {
          packageDisplay = String(data.packageId);
        }
      }

      const selectedAddonIds = sanitizeAddonIdsForPackage(data.specialRequestAddonIds, specialInfo.addons);
      const resolvedSpecial = resolveSelectedSpecialRequests(
        specialInfo.addons,
        selectedAddonIds,
        specialInfo.pkg?.name,
      );
      const roomAddon = resolvedSpecial.addons.find((a) => a.id === roomUpgrade.id);
      const otherAddons = resolvedSpecial.addons.filter((a) => a.id !== roomUpgrade.id);
      const specialNote = typeof data.specialRequests === "string" ? data.specialRequests.trim() : "";
      const hasAnySpecial = resolvedSpecial.addons.length > 0 || Boolean(specialNote);

      const flightInfo =
        typeof data.packageId === "string" && data.packageId !== "staff_assign"
          ? await getAvailableFlightDates(data.packageId)
          : { pkg: null, dates: [] };
      const selectedFlight =
        typeof data.packageDateId === "string"
          ? flightInfo.dates.find((d) => d.id === data.packageDateId) ?? null
          : null;
      const packageWindow = flightInfo.pkg && !flightInfo.dates.length
        ? formatTravelWindow(flightInfo.pkg.departureDate, flightInfo.pkg.returnDate)
        : null;
      const pendingFlight = flightInfo.pkg?.inclusions?.some(item => /\bflights?\b/i.test(item));
      const flightScheduleLine = flightInfo.pkg?.flightRequired && !selectedFlight && !flightInfo.dates.length
        ? "Flights for this package are unavailable. Send 'edit package' to choose another trip."
        : selectedFlight
        ? `• Flight Schedule: ${formatFlightScheduleLine(selectedFlight)}`
        : typeof data.packageDateId === "string" && data.packageDateId.trim()
          ? "• Flight Schedule: ⚠️ Selected departure is no longer available — send 'edit flight' to pick another"
          : flightInfo.dates.length > 0
            ? "• Flight Schedule: To be assigned by staff"
            : packageWindow ? `• Package dates: ${packageWindow}${pendingFlight ? "\n• Flight details pending" : ""}` : null;
      const editFlightHint = flightInfo.dates.length > 0 ? ", 'edit flight'" : "";

      const validity = await checkChatPassport(data);
      const summaryLines = [
        ...(validity ? ["⚠️ "+validity.message, "Send a new passport photo or /human for help.", ""] : []),
        ...(feedbackPrefix ? [feedbackPrefix.trim(), ""] : []),
        ...(!validity?.blocked && data.manualReview ? [
          botText(session.channel, "Passport review needed"),
          "Send confirm for a staff check, upload a clearer photo, or send /human for help. Please keep passport details out of chat.", "",
        ] : []),
        `${botText(session.channel, "Final Check")}${bulkTag} — ${validity?.blocked ? "Passport update required" : botText(session.channel, "Please review and confirm:")}`,
        `• Name: ${data.fullName || "—"}`,
        `• Phone: ${data.phone || "—"}`,
        `• Package: ${packageDisplay}`,
        ...(flightScheduleLine ? [flightScheduleLine] : []),
        ...(specialInfo.includesRoom
          ? [
              roomAddon
                ? `• Room: ${formatAddonLabel(roomAddon)}`
                : "• Room: Standard 4-Person Room (Included)",
            ]
          : []),
        ...(otherAddons.length > 0
          ? [`• Upgrades: ${otherAddons.map((a) => formatAddonLabel(a)).join(", ")}`]
          : []),
        ...(specialNote ? [`• Special Request: ${specialNote}`] : []),
        ...(resolvedSpecial.perPilgrimTotalNgn > 0 && quotedBaseOrNet !== null
          ? [`• Total Amount Due: ${formatBookingAmount(quotedBaseOrNet + resolvedSpecial.perPilgrimTotalNgn)}`]
          : []),
        ...(data.passportNumber
          ? [`• Passport No.: ${maskedPassport(data.passportNumber)}`]
          : data.manualReview
            ? ["• Passport Details: Pending manual staff verification"]
            : []),
        ...(data.dateOfBirth ? [`• Date of Birth: ${data.dateOfBirth}`] : []),
        ...(data.passportExpiry ? [`• Passport Expiry: ${data.passportExpiry}`] : []),
        ...(actor.actorRole === "agent"
          ? [`• Agency: ${actor.agentName || actor.profileName}${actor.agentCode ? ` (${actor.agentCode})` : ""} (commission linked)`]
          : actor.actorRole === "staff"
            ? [
                ...(data.agentId
                  ? [`• Agency: ${agentLabel(String(data.agentName || data.agentId), typeof data.agentCode === "string" ? data.agentCode : undefined)}`]
                  : []),
                `• Staff: ${actor.profileName}`,
              ]
            : []),
        "",
        actor.actorRole === "staff"
          ? `Need to edit? Send 'name: ...', 'phone: ...', 'request: ...', 'edit package'${editFlightHint}, 'special', 'edit agent', or /back.`
          : `Need to edit? Send 'name: ...', 'phone: ...', 'request: ...', 'edit package'${editFlightHint}, 'special', or /back.`,
      ];

      const cfg = await getRegistrationConfig();
      const canAgentInstantBook = Boolean(
        actor.actorRole === "agent" &&
          actor.isLinked &&
          actor.agentId &&
          cfg.agentInstantPaymentChoice &&
          data.packageId &&
          data.packageId !== "staff_assign",
      );

      const specialBtnWa = {
        id: "special_req",
        label: hasAnySpecial ? "Edit Special" : "Special Request",
      };
      const specialBtnTg = {
        id: "special_req",
        label: hasAnySpecial ? "✨ Edit Special Request" : "✨ Add Special Request",
      };

      const buttons = validity?.blocked ? [
        {id:"/passport_photo",label:"Replace passport"},
        {id:"confirm",label:"Submit for review"},
        {id:"/human",label:"Ask staff"},
      ] : data.manualReview || validity ? [
        {id:"confirm",label:"Submit for review"},
        {id:"/human",label:"Ask staff"},
        session.channel === "whatsapp" ? specialBtnWa : specialBtnTg,
      ] : actor.canDirectBook
        ? session.channel === "whatsapp"
          ? [
              { id: "instant_book", label: "Confirm & Book Now" },
              { id: "confirm", label: "Submit for Review" },
              specialBtnWa,
              { id: "/cancel", label: "Cancel" },
            ]
          : [
              { id: "instant_book", label: "⚡ Confirm & Book Now" },
              { id: "confirm", label: "📝 Submit for Review" },
              specialBtnTg,
              { id: "/cancel", label: "Cancel & start over" },
            ]
        : canAgentInstantBook
          ? session.channel === "whatsapp"
            ? [
                { id: "agent_instant_book", label: "Confirm & Choose Payment" },
                { id: "confirm", label: "Submit for Review" },
                specialBtnWa,
                { id: "/cancel", label: "Cancel" },
              ]
            : [
                { id: "agent_instant_book", label: "⚡ Confirm & Choose Payment" },
                { id: "confirm", label: "📝 Submit for Review" },
                specialBtnTg,
                { id: "/cancel", label: "Cancel & start over" },
              ]
          : [
              {
                id: "confirm",
                label: session.channel === "whatsapp" ? "Yes, submit" : "Yes, submit registration",
              },
              session.channel === "whatsapp" ? specialBtnWa : specialBtnTg,
              {
                id: "/cancel",
                label: session.channel === "whatsapp" ? "Cancel" : "Cancel & start over",
              },
            ];

      return {
        availableSelections: selectedAddonIds,
        displayedQuote: channelQuote(String(data.packageId), quotedBaseOrNet ?? 0, resolvedSpecial.addons),
        reply: { text: summaryLines.join("\n"), buttons },
        quickChoices: quickChoicesFromButtons(buttons),
        hadFeedback,
        ...(sessionPatch ? { sessionPatch } : {}),
      };
    }

    default:
      return {};
  }
}

/* ── Step Text Answer Router ──────────────────────────────────────────────── */

async function handleTextAnswer(
  session: AiRegistrationSession,
  text: string,
  actor: ResolvedChannelActor,
  msg: InboundMessage,
): Promise<AiRegistrationSession> {
  const trimmed = text.trim();
  if (!trimmed) return session;

  // Explicit package edit shortcut ("edit package" / "change package")
  if (/^(?:edit|change)\s+package$/i.test(trimmed)) {
    return mergeCollectedData(session.id, {
      packageId: undefined,
      packageDateId: undefined,
      packageDateSkipped: undefined,
      departureCity: undefined,
      awaitingFlightDate: undefined,
      flightDatePage: undefined,
      awaitingSpecialRequest: undefined,
      confirmed: false,
      packagePage: 0,
      quickChoices: undefined,
      lastFeedback: undefined,
    });
  }

  // Inline field corrections ("name: ...", "phone: ...", "email: ...", "passport: ...", "package: ...")
  const correction = trimmed.match(
    /^(?:actually\s+)?(?:my\s+)?(name|phone|email|passport(?: number)?|package)\s*(?:is|:|=)\s*(.+)$/i,
  );
  if (correction) {
    const rawKey = correction[1].toLowerCase();
    const rawVal = correction[2].trim();
    if (rawKey === "package") {
      const prevData = (session.collectedData as Record<string, unknown>) || {};
      if (/^(staff|skip)$/i.test(rawVal)) {
        return mergeCollectedData(session.id, {
          packageId: "staff_assign",
          packageDateId: undefined,
          packageDateSkipped: undefined,
          departureCity: undefined,
          awaitingFlightDate: undefined,
          flightDatePage: undefined,
          specialRequestAddonIds: undefined,
          confirmed: false,
          packagePage: undefined,
          quickChoices: undefined,
          lastFeedback: undefined,
        });
      }
      const pkgs = await availablePackages(requestedPlaces(prevData));
      const exact = pkgs.filter(p => p.id === rawVal || p.name.toLowerCase() === rawVal.toLowerCase());
      const candidates = exact.length ? exact : pkgs.filter(p => p.name.toLowerCase().includes(rawVal.toLowerCase()));
      const matched = candidates.length === 1 ? candidates[0] : undefined;
      if (candidates.length > 1) {
        return mergeCollectedData(session.id, { lastFeedback: "Several packages match. Send the full package name or type edit package to choose by number." });
      }
      if (matched) {
        const pruned = await pruneAddonsForPackage(prevData.specialRequestAddonIds, matched.id);
        const { patch: flightPatch } = await resolvePackageDatePatch(matched.id, requestedPlaces(prevData));
        return mergeCollectedData(session.id, {
          packageId: matched.id,
          specialRequestAddonIds: pruned,
          confirmed: false,
          packagePage: undefined,
          quickChoices: undefined,
          lastFeedback: undefined,
          ...flightPatch,
        });
      }
      return mergeCollectedData(session.id, {
        packageId: undefined,
        confirmed: false,
        packagePage: 0,
        quickChoices: undefined,
        lastFeedback: `I couldn't find a package matching "${rawVal}". Please pick from the list below.`,
      });
    }
    const field = (
      {
        name: "fullName",
        phone: "phone",
        email: "email",
        passport: "passportNumber",
        "passport number": "passportNumber",
      } as Record<string, string>
    )[rawKey];
    const patch = reviewFieldsSchema.safeParse({ [field]: rawVal });
    if (!patch.success || (field === "passportNumber" && !patch.data.passportNumber)) {
      return mergeCollectedData(session.id, {
        lastFeedback: `That doesn't look like a valid ${rawKey}. Please try again.`,
      });
    }
    const extraPatch: Record<string, unknown> = {};
    if (field === "passportNumber") {
      // Any manually edited passport number must be reviewed by staff and never bypass OCR verification.
      extraPatch.manualReview = true;
      extraPatch.passportExtracted = false;
    } else if (field === "fullName" && typeof patch.data.fullName === "string") {
      const nameParts = patch.data.fullName.trim().split(/\s+/).filter(Boolean);
      extraPatch.firstName = nameParts.length >= 2 ? nameParts[0] : undefined;
      extraPatch.lastName = nameParts.length >= 2 ? nameParts.slice(1).join(" ") : undefined;
    }
    return mergeCollectedData(session.id, {
      ...patch.data,
      ...extraPatch,
      confirmed: false,
      displayedQuote: undefined,
      quickChoices: undefined,
      lastFeedback: undefined,
    });
  }

  switch (session.currentStep) {
    case "awaiting_name": {
      // Late confirmation taps can arrive after a group advances to the next pilgrim.
      if (/^(?:please\s+)?(?:book\s+)?umrah?\s+(?:package\s+)?for\b/i.test(trimmed)) {
        return mergeCollectedData(session.id, {
          lastFeedback: "For an adult group, try “Umrah for 2”. For children, infants or other arrangements, send /human.",
        });
      }
      if (msg.type === "button" || typedDeparture(trimmed) || /^(yes|confirm|y|instant_book|agent_instant_book|use_my_phone|pkg_next|pkg_prev|[0-9]+[.)]?|[a-f0-9-]{36})$/i.test(trimmed) ||
          FD_PICK_CB_RE.test(trimmed) || umrahTier(trimmed) || !reviewFieldsSchema.safeParse({ fullName: trimmed }).success) {
        return mergeCollectedData(session.id, {
          lastFeedback: "Please enter the pilgrim's full name (at least 2 letters), or send a photo of the passport data page.",
        });
      }
      return mergeCollectedData(session.id, {
        fullName: trimmed,
        quickChoices: undefined,
        lastFeedback: undefined,
      });
    }

    case "awaiting_contact": {
      const contactData = (session.collectedData as Record<string, unknown>) || {};
      let chosenPhone: string | null = null;
      if (/^use_my_phone$/i.test(trimmed) && actor.actorRole === "user") {
        const digits = (session.phone || msg.phone || "").replace(/\D/g, "");
        if (digits.length >= 7) {
          chosenPhone = `+${digits}`;
        }
      }
      if (!chosenPhone) {
        if (!reviewFieldsSchema.safeParse({ phone: trimmed }).success) {
          return mergeCollectedData(session.id, {
            lastFeedback: "That doesn't look like a valid phone number. Please enter 7–15 digits (e.g. 08031234567 or +2348031234567).",
          });
        }
        chosenPhone = trimmed;
      }
      // If a package was already pre-selected via pkg_<id> deep link and has available flight schedules,
      // prompt the flight schedule picker cleanly right after collecting phone.
      let deepFlightPatch: Record<string, unknown> = {};
      if (
        typeof contactData.packageId === "string" &&
        contactData.packageId !== "staff_assign" &&
        !contactData.packageDateId &&
        !contactData.packageDateSkipped
      ) {
        const resolved = await resolvePackageDatePatch(contactData.packageId, requestedPlaces(contactData));
        deepFlightPatch = resolved.patch;
      }
      return mergeCollectedData(session.id, {
        phone: chosenPhone,
        quickChoices: undefined,
        lastFeedback: undefined,
        ...deepFlightPatch,
      });
    }

    case "awaiting_package": {
      const data = (session.collectedData as Record<string, unknown>) || {};
      const places = requestedPlaces(data);
      const allPkgs = await availablePackages(places);
      const totalPages = Math.max(1, Math.ceil(allPkgs.length / PACKAGE_PAGE_SIZE));
      const curPage = Math.max(
        0,
        Math.min(totalPages - 1, Number.isInteger(Number(data.packagePage)) ? Number(data.packagePage) : 0),
      );

      if (/^pkg_next$/i.test(trimmed)) {
        return mergeCollectedData(session.id, {
          packagePage: Math.min(totalPages - 1, curPage + 1),
          lastFeedback: undefined,
        });
      }
      if (/^pkg_prev$/i.test(trimmed)) {
        return mergeCollectedData(session.id, {
          packagePage: Math.max(0, curPage - 1),
          lastFeedback: undefined,
        });
      }
      const pkgChoiceToken = trimmed.replace(/[.)]+$/, "");
      if (/^(0|staff|skip)$/i.test(pkgChoiceToken)) {
        return mergeCollectedData(session.id, {
          packageId: "staff_assign",
          packageDateId: undefined,
          packageDateSkipped: undefined,
          departureCity: undefined,
          awaitingFlightDate: undefined,
          flightDatePage: undefined,
          specialRequestAddonIds: undefined,
          packagePage: undefined,
          quickChoices: undefined,
          lastFeedback: undefined,
        });
      }

      // Numeric replies have already been resolved against the menu sent to the
      // traveller. Never use a fresh array index after availability changes.
      const tier = umrahTier(trimmed);
      const displayed = new Set(Array.from({ length: PACKAGE_PAGE_SIZE }, (_, i) => resolveQuickChoice(session, String(i + 1))));
      const matches = tier
        ? allPkgs.filter(p => displayed.has(p.id) && p.name.toLowerCase().split(/[^a-z]+/).includes(tier))
        : allPkgs.filter(p => p.id === trimmed || p.name.toLowerCase() === trimmed.toLowerCase());
      const selected = matches.length === 1 ? matches[0] : undefined;
      if (selected) {
        const pruned = await pruneAddonsForPackage(data.specialRequestAddonIds, selected.id);
        const { patch: flightPatch } = await resolvePackageDatePatch(selected.id, places);
        return mergeCollectedData(session.id, {
          packageId: selected.id,
          specialRequestAddonIds: pruned,
          packagePage: undefined,
          quickChoices: undefined,
          lastFeedback: undefined,
          ...flightPatch,
        });
      }

      return mergeCollectedData(session.id, {
        lastFeedback: matches.length > 1
          ? "Several packages match. Please reply with the number of the one you want."
          : "Please reply with a package number from the list (e.g. 1), the package name, or 0 to let staff choose.",
      });
    }

    case "awaiting_confirmation":
      if (/^(yes|confirm|y)$/i.test(trimmed)) {
        return mergeCollectedData(session.id, {
          confirmed: true,
          quickChoices: undefined,
          lastFeedback: undefined,
        });
      }
      return session;

    default:
      return session;
  }
}

/* ── Passport Image Handling ──────────────────────────────────────────────── */

async function handlePassportImage(
  session: AiRegistrationSession,
  mediaBase64: string,
  _mediaMimeType: string | undefined,
  channelMessageId: string,
): Promise<AiRegistrationSession> {
  const buffer = Buffer.from(mediaBase64, "base64");
  const mime = imageMime(buffer);
  if (!(await isR2Configured())) {
    await recordAudit(session.id, undefined, "passport_storage_unavailable", "system");
    await flagSessionAssistance(session.id, "ocr_failed");
    return mergeCollectedData(session.id, {
      lastFeedback:
        "Passport photo storage is temporarily unavailable. Please try sending your photo again shortly or send /human to chat with our team.",
    });
  }
  const hash = createHash("sha256").update(buffer).digest("hex");

  const r2Key = `passports/ai/${session.channel}/${createHash("sha256").update(channelMessageId).digest("hex")}.image`;
  await uploadToR2(r2Key, buffer, mime);
  await db
    .update(aiRegistrationMessagesTable)
    .set({
      body: "[Passport photo uploaded]",
      mediaR2Key: r2Key,
      mediaMimeType: mime,
    })
    .where(
      and(
        eq(aiRegistrationMessagesTable.sessionId, session.id),
        eq(aiRegistrationMessagesTable.channelMessageId, `${session.channel}:${channelMessageId}`),
      ),
    );

  let current = await attachPassportImage(session.id, { r2Key, hash });

  // A replacement page must never inherit the previous document's identity.
  const oldFields: Record<string, unknown> = {};
  if (session.extractionResult) {
    const previous = extractionFields(session.extractionResult as Record<string, unknown>);
    const saved = session.collectedData as Record<string, unknown>;
    for (const [key, value] of Object.entries(previous)) {
      if (key !== "fullName" && typeof value === "string" && saved?.[key] === value.trim()) oldFields[key] = undefined;
    }
  }
  current = await mergeCollectedData(session.id, {
    ...oldFields,
    scanNeedsHelp: undefined,
    passportExtracted: false,
    manualReview: false,
    confirmed: false,
    quickChoices: undefined,
    lastFeedback: undefined,
  });

  const outcome: Awaited<ReturnType<typeof extractPassport>> =
    await extractPassport(mediaBase64, mime).catch(() => ({ok:false, fallbackTriggered:true}));

  if (!outcome.ok || !outcome.data || typeof outcome.data.isAcceptableQuality !== "boolean" || (outcome.data.isAcceptableQuality &&
      ![outcome.data.firstName, outcome.data.lastName, outcome.data.documentNumber,
        outcome.data.dateOfBirth, outcome.data.dateOfExpiry].every(v => typeof v === "string" && v.trim()))) {
    await recordAudit(session.id, undefined, "extraction_failed", "system", {
      fallbackTriggered: outcome.fallbackTriggered,
      reason: outcome.fallbackReason ?? outcome.error?.message,
    });
    await db
      .update(aiRegistrationSessionsTable)
      .set({
        extractionResult: null,
        extractionProvider: null,
        fallbackTriggered: outcome.fallbackTriggered,
        fallbackReason: "Passport extraction unavailable or incomplete",
        extractionAttempts: sql`${aiRegistrationSessionsTable.extractionAttempts} + 1`,
      })
      .where(eq(aiRegistrationSessionsTable.id, session.id));
    await flagSessionAssistance(session.id, "ocr_failed");
    return mergeCollectedData(session.id, {
      manualReview: true,
      lastFeedback: "Your passport photo was saved. We couldn’t read all the details.",
    });
  }

  if (outcome.data.isAcceptableQuality === false) {
    const reason =
      outcome.data.rejectionReason?.trim() ||
      "The passport photo wasn't clear enough to read. Please retake it in good lighting with no glare or cropped edges.";
    await recordAudit(session.id, undefined, "extraction_rejected_quality", `ai:${outcome.provider}`, {
      rejectionReason: outcome.data.rejectionReason,
    });
    const [bumped] = await db
      .update(aiRegistrationSessionsTable)
      .set({
        extractionResult: null,
        extractionProvider: null,
        extractionAttempts: sql`${aiRegistrationSessionsTable.extractionAttempts} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(aiRegistrationSessionsTable.id, current.id))
      .returning({ extractionAttempts: aiRegistrationSessionsTable.extractionAttempts });
    if ((bumped?.extractionAttempts ?? current.extractionAttempts + 1) >= 2) {
      await flagSessionAssistance(current.id, "ocr_failed");
    }
    return mergeCollectedData(current.id, { lastFeedback: reason, scanNeedsHelp:true }, "system");
  }

  current = await recordExtractionResult(session.id, {
    result: outcome.data,
    provider: outcome.provider ?? "manual",
    fallbackTriggered: outcome.fallbackTriggered,
    fallbackReason: outcome.fallbackReason,
  });
  if (current.assistanceReason === "ocr_failed" && !current.humanTakeover) {
    await clearSessionAssistance(session.id);
  }

  const rawExtracted = extractionFields(outcome.data as unknown as Record<string, unknown>);
  const cleanExtracted: Record<string, unknown> = { lastFeedback: undefined };
  for (const [k, v] of Object.entries(rawExtracted)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && !v.trim()) continue;
    cleanExtracted[k] = typeof v === "string" ? v.trim() : v;
  }

  return mergeCollectedData(current.id, cleanExtracted, "ai");
}

function isReadyForSubmission(session: AiRegistrationSession): boolean {
  if (session.status !== "collecting") return false;
  const missing = (session.missingFields as string[]) ?? [];
  const data = session.collectedData as Record<string, unknown>;
  return missing.length === 0 && Boolean(data.passportExtracted || data.manualReview) && Boolean(data.confirmed);
}

async function finalizeSubmission(
  session: AiRegistrationSession,
  autoApproveFallbackReason?: string,
): Promise<AiRegistrationSession> {
  await transitionStatus(session.id, "ready_for_review");
  const data = (session.collectedData as Record<string, unknown>) || {};

  const duplicate = await detectDuplicate({
    passportImageHash: session.passportImageHash,
    excludeSessionId: session.id,
    excludeBatchId: typeof data.bulkId === "string" ? data.bulkId : undefined,
    passportNumber: data.passportNumber as string | undefined,
    phone: data.phone as string | undefined,
    email: data.email as string | undefined,
    fullName: data.fullName as string | undefined,
    dateOfBirth: data.dateOfBirth as string | undefined,
  });

  await db
    .update(aiRegistrationSessionsTable)
    .set({
      duplicateStatus: duplicate.status,
      duplicateMatches: duplicate.matches as any,
      duplicateCheckedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(aiRegistrationSessionsTable.id, session.id));

  const cleanData = cleanSnapshotData(data);

  await db.insert(aiRegistrationSubmissionsTable).values({
    id: randomUUID(),
    sessionId: session.id,
    snapshot: {
      ...cleanData,
      packageId: cleanData.packageId === "staff_assign" ? null : cleanData.packageId,
      extractionResult: session.extractionResult,
      ...(autoApproveFallbackReason ? { autoApproveFallbackReason } : {}),
    },
    passportImageR2Key: session.passportImageR2Key,
    passportImageHash: session.passportImageHash,
    extractionProvider: session.extractionProvider,
    duplicateStatus: duplicate.status,
    duplicateMatches: duplicate.matches as any,
    status: "pending_review",
  });

  const reviewers = await db
    .select({ id: profilesTable.id })
    .from(profilesTable)
    .where(inArray(profilesTable.role, ["admin", "super_admin"]));
  if (reviewers.length) {
    await db.insert(notificationsTable).values(
      reviewers.map((profile) => ({
        id: randomUUID(),
        userId: profile.id,
        title: "Channel registration awaiting review",
        message: "A channel registration is ready for review.",
        type: "booking" as const,
        link: "/admin/ai-registrations",
      })),
    );
  }
  const updated = await transitionStatus(session.id, "pending_review", "system");
  await recordAudit(session.id, undefined, "submission_created", "system", {
    duplicateStatus: duplicate.status,
  });
  return updated;
}
