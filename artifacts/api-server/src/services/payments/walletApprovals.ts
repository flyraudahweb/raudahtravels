import { creditMatches, balanceReviewMessage } from "./financeReview";
import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, isNull, like, sql } from "drizzle-orm";
import {
  agentWalletsTable,
  agentsTable,
  bookingsTable,
  db,
  packagesTable,
  paymentsTable,
  profilesTable,
  staffPermissionsTable,
  walletApprovalsTable as approvals,
  walletTransactionsTable,
} from "@workspace/db";
import {
  enqueueChannelPaymentReceipt,
  getLinkedChannelsForProfile,
  notifyAgentWalletRequest,
  notifyStaffWalletApproved,
  notifyStaffWalletDeclined,
} from "./channelNotifications";
import { confirmPaidGroup } from "./packageConfirmation";
import {
  canPayPackage,
  packageBalanceKobo,
  probeExpiredPackageCheckouts,
  retireExpiredPackageCheckouts,
} from "./packagePaystack";

export class WalletApprovalError extends Error {
  constructor(
    message: string,
    public readonly status = 409,
  ) {
    super(message);
    this.name = "WalletApprovalError";
  }
}

export type WalletBooking = typeof bookingsTable.$inferSelect;

export interface WalletApprovalListItem {
  bookingId: string;
  name: string | null;
  reference: string | null;
  business: string;
  packageName: string;
  staff: string;
  amount: number;
  snapshot: string;
  approvalId: string | null;
  expiresAt: Date | null;
}

export interface BookingWalletApprovalSummary {
  status: "none" | "requested" | "approved" | "expired" | "spent";
  approvalId: string | null;
  expiresAt: string | null;
  amount: number | null;
  canCurrentStaffCharge: boolean;
}

const VALID_APPROVAL_MINUTES = new Set([15, 60, 360, 1440]);
const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const openApproval = and(isNull(approvals.spentAt), isNull(approvals.revokedAt));

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] })?.rows ?? (Array.isArray(result) ? (result as T[]) : []);
}

export function requestedWallet(b: Pick<WalletBooking, "customData">): boolean {
  return (b.customData as { walletRequested?: boolean } | null)?.walletRequested === true;
}

// No bearer code or shared login. The agent reviews the saved booking, and
// the registering staff member can use that approval only for this balance.
export function approvalSnapshot(b: WalletBooking): string {
  return createHash("sha256").update(JSON.stringify([
    b.id, b.agentId, b.registeredByStaffId, b.reference, b.packageId, b.packageDateId,
    b.fullName, b.firstName, b.lastName, b.passportNumber, b.dateOfBirth, b.pilgrimCount,
    b.userId, b.parentBookingId, b.pilgrimType, b.specialRequests, b.departureCity,
    b.roomPreference, b.specialRequestAddons, b.totalPrice, b.amountPaid, b.updatedAt, requestedWallet(b),
  ])).digest("hex");
}

async function hasStaffWalletPermissions(profileId: string, role: string): Promise<boolean> {
  if (role === "admin" || role === "super_admin") return true;
  if (role !== "staff") return false;
  const grants = await db
    .select({ permission: staffPermissionsTable.permission })
    .from(staffPermissionsTable)
    .where(
      and(
        eq(staffPermissionsTable.userId, profileId),
        inArray(staffPermissionsTable.permission, ["register_pilgrim", "payments"]),
      ),
    );
  return new Set(grants.map((g) => g.permission)).size === 2;
}

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function assertLiveStaffWalletPermissions(
  tx: DbTransaction,
  staffProfileId: string,
  inactiveMessage = "Registration or wallet access changed.",
) {
  const [staff] = await tx
    .select({ id: profilesTable.id, role: profilesTable.role, fullName: profilesTable.fullName })
    .from(profilesTable)
    .where(and(eq(profilesTable.id, staffProfileId), eq(profilesTable.accountStatus, "active")))
    .for("share");
  if (!staff || !["staff", "admin", "super_admin"].includes(staff.role)) {
    throw new WalletApprovalError(inactiveMessage, 403);
  }
  if (staff.role === "staff") {
    const grants = await tx
      .select({ permission: staffPermissionsTable.permission })
      .from(staffPermissionsTable)
      .where(
        and(
          eq(staffPermissionsTable.userId, staffProfileId),
          inArray(staffPermissionsTable.permission, ["register_pilgrim", "payments"]),
        ),
      )
      .for("share");
    if (new Set(grants.map((row) => row.permission)).size !== 2) {
      throw new WalletApprovalError("Registration and payment access required.", 403);
    }
  }
  return staff;
}

export async function listWalletApprovalsForActor(profile: {
  id: string;
  role: string;
}): Promise<WalletApprovalListItem[]> {
  const owner = profile.role === "agent";
  if (!owner && !(await hasStaffWalletPermissions(profile.id, profile.role))) {
    throw new WalletApprovalError("Registration and payment access required.", 403);
  }

  const rows = await db
    .select({
      booking: bookingsTable,
      approval: approvals,
      ownerId: agentsTable.userId,
      business: agentsTable.businessName,
      staff: profilesTable.fullName,
      packageName: packagesTable.name,
    })
    .from(bookingsTable)
    .innerJoin(agentsTable, eq(agentsTable.id, bookingsTable.agentId))
    .innerJoin(packagesTable, eq(packagesTable.id, bookingsTable.packageId))
    .innerJoin(profilesTable, eq(profilesTable.id, bookingsTable.registeredByStaffId))
    .leftJoin(
      approvals,
      and(
        eq(approvals.bookingId, bookingsTable.id),
        openApproval,
        sql`${approvals.expiresAt} > clock_timestamp()`,
      ),
    )
    .where(
      and(
        owner
          ? eq(agentsTable.userId, profile.id)
          : eq(bookingsTable.registeredByStaffId, profile.id),
        eq(agentsTable.status, "active"),
        eq(profilesTable.accountStatus, "active"),
        eq(bookingsTable.isArchived, false),
        inArray(bookingsTable.status, ["pending", "confirmed"]),
        sql`${bookingsTable.totalPrice} > ${bookingsTable.amountPaid}`,
        sql`${bookingsTable.registeredByStaffId} <> ${agentsTable.userId}`,
        sql`${bookingsTable.customData}->>'walletRequested' = 'true'`,
        owner ? undefined : isNotNull(approvals.id),
      ),
    )
    .orderBy(sql`${approvals.id} IS NOT NULL DESC`, desc(bookingsTable.createdAt));

  return rows.flatMap(({ booking: b, approval: a, ownerId, business, packageName, staff }) => {
    if (!requestedWallet(b) || !canPayPackage(b)) return [];
    const snapshot = approvalSnapshot(b);
    const authorized =
      a &&
      a.ownerId === ownerId &&
      a.staffId === b.registeredByStaffId &&
      a.agentId === b.agentId &&
      a.snapshot === snapshot;
    if (!authorized && !owner) return [];
    return [
      {
        bookingId: b.id,
        name: b.fullName,
        reference: b.reference,
        business,
        packageName,
        staff,
        amount: packageBalanceKobo(b) / 100,
        snapshot,
        approvalId: authorized ? a.id : null,
        expiresAt: authorized ? a.expiresAt : null,
      },
    ];
  });
}

export async function requestBookingWalletApproval(params: {
  bookingId: string;
  staffProfileId: string;
  staffRole: string;
}): Promise<{
  booking: WalletBooking;
  snapshot: string;
  notifiedChannels: string[];
}> {
  if (!params.bookingId) {
    throw new WalletApprovalError("Booking ID is required.", 400);
  }
  if (!(await hasStaffWalletPermissions(params.staffProfileId, params.staffRole))) {
    throw new WalletApprovalError("Registration and payment access required.", 403);
  }

  const preProbed = await probeExpiredPackageCheckouts([params.bookingId]);

  return db.transaction(async (tx) => {
    const [booking] = await tx
      .select()
      .from(bookingsTable)
      .where(eq(bookingsTable.id, params.bookingId))
      .for("update");
    if (!booking) throw new WalletApprovalError("Booking not found.", 404);

    if (booking.registeredByStaffId !== params.staffProfileId) {
      throw new WalletApprovalError(
        "Only the registering staff member can request agent wallet approval for this booking.",
        403,
      );
    }
    if (!booking.agentId) {
      throw new WalletApprovalError("This booking is not assigned to a travel agent.", 400);
    }

    // Lock in canonical order: bookings -> agents -> profiles
    const [agent] = await tx
      .select({
        id: agentsTable.id,
        userId: agentsTable.userId,
        businessName: agentsTable.businessName,
        agentCode: agentsTable.agentCode,
      })
      .from(agentsTable)
      .where(
        and(
          eq(agentsTable.id, booking.agentId),
          eq(agentsTable.status, "active"),
        ),
      )
      .for("share");
    if (!agent) throw new WalletApprovalError("Assigned travel agent is not active.", 409);

    const [agentOwner] = await tx
      .select({ id: profilesTable.id })
      .from(profilesTable)
      .where(
        and(
          eq(profilesTable.id, agent.userId),
          eq(profilesTable.accountStatus, "active"),
          eq(profilesTable.role, "agent"),
        ),
      )
      .for("share");
    if (!agentOwner) throw new WalletApprovalError("Assigned travel agent is not active.", 409);
    if (agent.userId === params.staffProfileId) {
      throw new WalletApprovalError("Agent unavailable.", 403);
    }

    const staff = await assertLiveStaffWalletPermissions(
      tx,
      params.staffProfileId,
      "Registration and payment access required.",
    );

    if (booking.isArchived || booking.status === "cancelled" || !canPayPackage(booking)) {
      throw new WalletApprovalError("This booking cannot accept wallet payment.", 409);
    }
    if (packageBalanceKobo(booking) <= 0) {
      throw new WalletApprovalError("This booking is already paid in full.", 409);
    }
    if (!(await retireExpiredPackageCheckouts(tx, [booking.id], undefined, preProbed))) {
      throw new WalletApprovalError(
        "Resolve the open Paystack payment before requesting agent wallet approval.",
        409,
      );
    }

    const existingOpen = await tx.query.walletApprovalsTable.findFirst({
      where: and(eq(approvals.bookingId, booking.id), openApproval),
    });
    if (existingOpen) {
      if (
        requestedWallet(booking) &&
        existingOpen.snapshot === approvalSnapshot(booking) &&
        existingOpen.expiresAt.getTime() > Date.now()
      ) {
        throw new WalletApprovalError(
          "This booking already has an active wallet approval ready to charge.",
          409,
        );
      }
      await tx
        .update(approvals)
        .set({ revokedAt: sql`clock_timestamp()` })
        .where(eq(approvals.id, existingOpen.id));
    }

    const existingCustomData =
      booking.customData &&
      typeof booking.customData === "object" &&
      !Array.isArray(booking.customData)
        ? (booking.customData as Record<string, unknown>)
        : {};

    const [updatedBooking] = await tx
      .update(bookingsTable)
      .set({
        customData: { ...existingCustomData, walletRequested: true },
        updatedAt: new Date(),
      })
      .where(eq(bookingsTable.id, booking.id))
      .returning();

    const snapshot = approvalSnapshot(updatedBooking);
    const pkg = updatedBooking.packageId
      ? await tx.query.packagesTable.findFirst({
          where: eq(packagesTable.id, updatedBooking.packageId),
          columns: { name: true },
        })
      : null;

    const { notifiedChannels } = await notifyAgentWalletRequest(
      {
        booking: updatedBooking,
        snapshot,
        staffName: staff.fullName,
        packageName: pkg?.name ?? null,
        agent,
      },
      tx,
    );

    return {
      booking: updatedBooking,
      snapshot,
      notifiedChannels,
    };
  });
}

export async function approveWalletBooking(params: {
  bookingId: string;
  actorProfileId: string;
  snapshot: string;
  minutes?: number;
}): Promise<{
  id: string;
  expiresAt: Date;
  booking: WalletBooking;
  amount: number;
}> {
  const minutes = params.minutes === undefined ? 60 : params.minutes;
  if (
    typeof params.bookingId !== "string" ||
    !params.bookingId ||
    typeof params.snapshot !== "string" ||
    !params.snapshot ||
    !VALID_APPROVAL_MINUTES.has(minutes)
  ) {
    throw new WalletApprovalError("Select a booking and a valid approval duration.", 400);
  }

  return db.transaction(async (tx) => {
    // Canonical lock order: bookings -> agents -> profiles (prevents AB-BA deadlock vs changeAgentStatus)
    const [b] = await tx
      .select()
      .from(bookingsTable)
      .where(eq(bookingsTable.id, params.bookingId))
      .for("update");
    if (!b?.agentId || !b.registeredByStaffId || b.registeredByStaffId === params.actorProfileId) {
      throw new WalletApprovalError("Booking unavailable.", 403);
    }

    const [agent] = await tx
      .select()
      .from(agentsTable)
      .where(
        and(
          eq(agentsTable.id, b.agentId),
          eq(agentsTable.userId, params.actorProfileId),
          eq(agentsTable.status, "active"),
        ),
      )
      .for("share");
    if (!agent) throw new WalletApprovalError("Booking unavailable.", 403);

    const [actor] = await tx
      .select({ id: profilesTable.id })
      .from(profilesTable)
      .where(
        and(
          eq(profilesTable.id, params.actorProfileId),
          eq(profilesTable.accountStatus, "active"),
          eq(profilesTable.role, "agent"),
        ),
      )
      .for("share");
    if (!actor) throw new WalletApprovalError("Booking unavailable.", 403);

    const amountKobo = packageBalanceKobo(b);
    if (
      !requestedWallet(b) ||
      !canPayPackage(b) ||
      amountKobo <= 0 ||
      params.snapshot !== approvalSnapshot(b)
    ) {
      throw new WalletApprovalError(
        "Booking changed. Review the latest details before approving.",
        409,
      );
    }

    const current = await tx.query.walletApprovalsTable.findFirst({
      where: and(eq(approvals.bookingId, params.bookingId), openApproval),
    });
    if (current) {
      if (current.snapshot === params.snapshot && current.expiresAt.getTime() > Date.now()) {
        throw new WalletApprovalError("This booking already has an approval.", 409);
      }
      await tx
        .update(approvals)
        .set({ revokedAt: sql`clock_timestamp()` })
        .where(eq(approvals.id, current.id));
    }

    const amountNgn = amountKobo / 100;
    const [saved] = await tx
      .insert(approvals)
      .values({
        id: randomUUID(),
        bookingId: params.bookingId,
        agentId: agent.id,
        ownerId: actor.id,
        staffId: b.registeredByStaffId,
        amount: amountNgn.toFixed(2),
        snapshot: params.snapshot,
        expiresAt: sql`now() + ${minutes} * interval '1 minute'`,
      })
      .returning({ id: approvals.id, expiresAt: approvals.expiresAt });

    // Extend any 24h capacity hold to cover the active approval window without
    // mutating `bookings.updated_at` (which `approvalSnapshot()` hashes!).
    if (b.capacityHoldExpiresAt && b.capacityHoldExpiresAt.getTime() < saved.expiresAt.getTime()) {
      await tx
        .update(bookingsTable)
        .set({ capacityHoldExpiresAt: saved.expiresAt })
        .where(eq(bookingsTable.id, b.id));
    }

    const pkg = b.packageId
      ? await tx.query.packagesTable.findFirst({
          where: eq(packagesTable.id, b.packageId),
          columns: { name: true },
        })
      : null;

    await notifyStaffWalletApproved(
      {
        booking: b,
        approvalId: saved.id,
        expiresAt: saved.expiresAt,
        amount: amountNgn,
        agentName: agent.businessName || agent.companyName || "Travel Agent",
        packageName: pkg?.name ?? null,
      },
      tx,
    );

    return {
      id: saved.id,
      expiresAt: saved.expiresAt,
      booking: b,
      amount: amountNgn,
    };
  });
}

export async function revokeWalletBooking(params: {
  bookingId: string;
  actorProfileId: string;
  revokeId?: string;
}): Promise<{ revoked: true }> {
  if (typeof params.bookingId !== "string" || !params.bookingId) {
    throw new WalletApprovalError("Select a booking to revoke.", 400);
  }
  if (params.revokeId !== undefined && (typeof params.revokeId !== "string" || !params.revokeId)) {
    throw new WalletApprovalError("Select a booking and a valid approval duration.", 400);
  }

  return db.transaction(async (tx) => {
    // Canonical lock order: bookings -> agents -> profiles (prevents AB-BA deadlock vs changeAgentStatus)
    const [b] = await tx
      .select()
      .from(bookingsTable)
      .where(eq(bookingsTable.id, params.bookingId))
      .for("update");
    if (!b?.agentId || !b.registeredByStaffId || b.registeredByStaffId === params.actorProfileId) {
      throw new WalletApprovalError("Booking unavailable.", 403);
    }

    const [agent] = await tx
      .select({ id: agentsTable.id })
      .from(agentsTable)
      .where(
        and(
          eq(agentsTable.id, b.agentId),
          eq(agentsTable.userId, params.actorProfileId),
          eq(agentsTable.status, "active"),
        ),
      )
      .for("share");
    if (!agent) throw new WalletApprovalError("Booking unavailable.", 403);

    const [actor] = await tx
      .select({ id: profilesTable.id })
      .from(profilesTable)
      .where(
        and(
          eq(profilesTable.id, params.actorProfileId),
          eq(profilesTable.accountStatus, "active"),
          eq(profilesTable.role, "agent"),
        ),
      )
      .for("share");
    if (!actor) throw new WalletApprovalError("Booking unavailable.", 403);

    const [revoked] = await tx
      .update(approvals)
      .set({ revokedAt: sql`clock_timestamp()` })
      .where(
        and(
          params.revokeId ? eq(approvals.id, params.revokeId) : undefined,
          eq(approvals.bookingId, b.id),
          eq(approvals.ownerId, actor.id),
          openApproval,
        ),
      )
      .returning({ id: approvals.id });
    if (!revoked) {
      throw new WalletApprovalError(
        "Approval already used or withdrawn. Refresh your wallet.",
        409,
      );
    }
    return { revoked: true as const };
  });
}

export async function declineWalletBooking(params: {
  bookingId: string;
  actorProfileId: string;
  reason?: string;
}): Promise<{ declined: true }> {
  if (typeof params.bookingId !== "string" || !params.bookingId) {
    throw new WalletApprovalError("Select a booking to decline.", 400);
  }

  return db.transaction(async (tx) => {
    // Canonical lock order: bookings -> agents -> profiles (prevents AB-BA deadlock vs changeAgentStatus)
    const [b] = await tx
      .select()
      .from(bookingsTable)
      .where(eq(bookingsTable.id, params.bookingId))
      .for("update");
    if (!b?.agentId || !b.registeredByStaffId || b.registeredByStaffId === params.actorProfileId) {
      throw new WalletApprovalError("Booking unavailable.", 403);
    }

    const [agent] = await tx
      .select()
      .from(agentsTable)
      .where(
        and(
          eq(agentsTable.id, b.agentId),
          eq(agentsTable.userId, params.actorProfileId),
          eq(agentsTable.status, "active"),
        ),
      )
      .for("share");
    if (!agent) throw new WalletApprovalError("Booking unavailable.", 403);

    const [actor] = await tx
      .select({ id: profilesTable.id })
      .from(profilesTable)
      .where(
        and(
          eq(profilesTable.id, params.actorProfileId),
          eq(profilesTable.accountStatus, "active"),
          eq(profilesTable.role, "agent"),
        ),
      )
      .for("share");
    if (!actor) throw new WalletApprovalError("Booking unavailable.", 403);

    const revokedRows = await tx
      .update(approvals)
      .set({ revokedAt: sql`clock_timestamp()` })
      .where(and(eq(approvals.bookingId, b.id), openApproval))
      .returning({ id: approvals.id });

    if (!requestedWallet(b) && revokedRows.length === 0) {
      throw new WalletApprovalError(
        "No pending wallet approval request found for this booking.",
        409,
      );
    }

    const existingCustomData =
      b.customData && typeof b.customData === "object" && !Array.isArray(b.customData)
        ? (b.customData as Record<string, unknown>)
        : {};

    const [updatedBooking] = await tx
      .update(bookingsTable)
      .set({
        customData: { ...existingCustomData, walletRequested: false },
        updatedAt: new Date(),
      })
      .where(eq(bookingsTable.id, b.id))
      .returning();

    await notifyStaffWalletDeclined(
      {
        booking: updatedBooking,
        agentName: agent.businessName || agent.companyName || "Travel Agent",
        reason: params.reason,
      },
      tx,
    );

    return { declined: true as const };
  });
}

export async function chargeApprovedWalletBooking(params: {
  bookingId: string;
  staffProfileId: string;
  staffRole: string;
  approvalId: string;
  amount?: number;
}): Promise<{
  payment: typeof paymentsTable.$inferSelect;
  booking: WalletBooking;
  replayed: boolean;
  walletBalanceAfter: number;
  agentId: string;
  agentOwnerId: string;
  agentName: string;
}> {
  if (!(await hasStaffWalletPermissions(params.staffProfileId, params.staffRole))) {
    throw new WalletApprovalError("Registration and payment access required.", 403);
  }
  if (typeof params.bookingId !== "string" || !params.bookingId) {
    throw new WalletApprovalError("bookingId is required", 400);
  }
  if (typeof params.approvalId !== "string" || !UUID_PATTERN.test(params.approvalId)) {
    throw new WalletApprovalError("A payment checkout is required for wallet payments", 400);
  }
  if (params.amount !== undefined) {
    if (
      !Number.isFinite(params.amount) ||
      params.amount <= 0 ||
      Math.round(params.amount * 100) / 100 !== params.amount
    ) {
      throw new WalletApprovalError("Amount must be a positive number", 400);
    }
  }

  // Fast pre-checks preserving exact HTTP status ordering before acquiring row locks.
  const initialBooking = await db.query.bookingsTable.findFirst({
    where: eq(bookingsTable.id, params.bookingId),
  });
  if (!initialBooking) throw new WalletApprovalError("Booking not found", 404);
  if (initialBooking.registeredByStaffId !== params.staffProfileId || !initialBooking.agentId) {
    throw new WalletApprovalError("Only the registering staff member can use this approval.", 403);
  }
  const initialAgent = await db.query.agentsTable.findFirst({
    where: and(eq(agentsTable.id, initialBooking.agentId), eq(agentsTable.status, "active")),
  });
  if (!initialAgent || initialAgent.userId === params.staffProfileId) {
    throw new WalletApprovalError("Agent unavailable.", 403);
  }

  const walletReference =
    "WALLET-" +
    createHash("sha256")
      .update(
        JSON.stringify([
          "delegated",
          params.staffProfileId,
          initialAgent.id,
          params.bookingId,
          params.approvalId.toLowerCase(),
        ]),
      )
      .digest("hex");

  const preProbed = await probeExpiredPackageCheckouts([params.bookingId]);

  return db.transaction(async (tx) => {
    const [lockedBooking] = await tx
      .select()
      .from(bookingsTable)
      .where(eq(bookingsTable.id, params.bookingId))
      .for("update");

    if (lockedBooking && lockedBooking.agentId === initialAgent.id) {
      const saved = await tx.query.paymentsTable.findFirst({
        where: and(
          eq(paymentsTable.bookingId, params.bookingId),
          eq(paymentsTable.reference, walletReference),
          eq(paymentsTable.method, "wallet"),
        ),
      });
      if (saved) {
        if (params.amount !== undefined && Number(saved.amount) !== params.amount) {
          throw new WalletApprovalError(
            "This wallet checkout was already used for a different amount.",
            409,
          );
        }
        const currentWallet = await tx.query.agentWalletsTable.findFirst({
          where: eq(agentWalletsTable.agentId, initialAgent.id),
          columns: { balance: true },
        });
        return {
          payment: saved,
          booking: lockedBooking,
          replayed: true,
          walletBalanceAfter: currentWallet ? Number(currentWallet.balance) : 0,
          agentId: initialAgent.id,
          agentOwnerId: initialAgent.userId,
          agentName: initialAgent.businessName,
        };
      }
    }

    if (!lockedBooking) {
      throw new WalletApprovalError("The outstanding balance changed. Refresh before paying.", 409);
    }

    const parsedAmount =
      params.amount !== undefined ? params.amount : packageBalanceKobo(lockedBooking) / 100;

    if (
      !canPayPackage(lockedBooking) ||
      parsedAmount <= 0 ||
      Math.round(parsedAmount * 100) > packageBalanceKobo(lockedBooking)
    ) {
      throw new WalletApprovalError(
        "The outstanding balance changed. Refresh before paying.",
        409,
      );
    }
    if (lockedBooking.agentId !== initialAgent.id) {
      throw new WalletApprovalError(
        "You can only record payments for your own client bookings",
        403,
      );
    }
    if (!await creditMatches(tx, lockedBooking)) throw new WalletApprovalError(balanceReviewMessage, 409);
    if (!(await retireExpiredPackageCheckouts(tx, [params.bookingId], undefined, preProbed))) {
      throw new WalletApprovalError(
        "Resolve the open Paystack payment before recording another credit.",
        409,
      );
    }

    const [activeAgentRow] = await tx
      .select({ id: agentsTable.id })
      .from(agentsTable)
      .where(
        and(
          eq(agentsTable.id, initialAgent.id),
          eq(agentsTable.userId, initialAgent.userId),
          eq(agentsTable.status, "active"),
        ),
      )
      .for("share");
    if (!activeAgentRow) throw new WalletApprovalError("Agent unavailable.", 403);

    const [activeOwner] = await tx
      .select({ id: profilesTable.id })
      .from(profilesTable)
      .where(
        and(
          eq(profilesTable.id, initialAgent.userId),
          eq(profilesTable.accountStatus, "active"),
          eq(profilesTable.role, "agent"),
        ),
      )
      .for("share");
    if (!activeOwner) throw new WalletApprovalError("Agent unavailable.", 403);

    const lockResult = await tx.execute(
      sql`SELECT * FROM agent_wallets WHERE agent_id = ${initialAgent.id} FOR UPDATE`,
    );
    const walletRow = rowsOf<{ balance: string }>(lockResult)[0];
    if (!walletRow) throw new WalletApprovalError("Wallet not found", 409);
    const currentBalance = Number(walletRow.balance);
    if (currentBalance < parsedAmount) {
      throw new WalletApprovalError("Insufficient wallet balance", 409);
    }

    // Consume after acquiring all locks. A failed debit rolls back the approval too.
    // Permissions can be removed while this request waits on a wallet or booking lock.
    await assertLiveStaffWalletPermissions(
      tx,
      params.staffProfileId,
      "Registration or wallet access changed.",
    );
    if (!requestedWallet(lockedBooking)) {
      throw new WalletApprovalError("Registration or wallet access changed.", 403);
    }

    const [used] = await tx
      .update(approvals)
      .set({ spentAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(approvals.id, params.approvalId),
          eq(approvals.bookingId, lockedBooking.id),
          eq(approvals.staffId, params.staffProfileId),
          eq(approvals.ownerId, initialAgent.userId),
          eq(approvals.agentId, initialAgent.id),
          eq(approvals.amount, parsedAmount.toFixed(2)),
          eq(approvals.snapshot, approvalSnapshot(lockedBooking)),
          openApproval,
          sql`${approvals.expiresAt} > clock_timestamp()`,
        ),
      )
      .returning({ id: approvals.id });
    if (
      !used ||
      lockedBooking.registeredByStaffId !== params.staffProfileId ||
      packageBalanceKobo(lockedBooking) !== Math.round(parsedAmount * 100)
    ) {
      throw new WalletApprovalError(
        "Approval expired, withdrawn or changed. Ask the agent to review the booking again.",
        409,
      );
    }

    const [debitedWallet] = await tx
      .update(agentWalletsTable)
      .set({
        balance: sql`balance - ${parsedAmount}`,
        updatedAt: new Date(),
      })
      .where(eq(agentWalletsTable.agentId, initialAgent.id))
      .returning({ balance: agentWalletsTable.balance });

    const walletBalanceAfter = debitedWallet
      ? Number(debitedWallet.balance)
      : Math.max(0, Math.round((currentBalance - parsedAmount) * 100) / 100);

    await tx.insert(walletTransactionsTable).values({
      id: randomUUID(),
      agentId: initialAgent.id,
      amount: String(-parsedAmount),
      type: "booking_payment",
      reference: walletReference,
      description: `Approved staff payment for ${lockedBooking.fullName || "Client"} — Ref: ${lockedBooking.reference}`,
    });

    const [payment] = await tx
      .insert(paymentsTable)
      .values({
        id: randomUUID(),
        bookingId: params.bookingId,
        userId: lockedBooking.userId,
        amount: String(parsedAmount),
        method: "wallet",
        status: "verified",
        reference: walletReference,
        proofUrl: null,
        notes: "Agent-approved staff wallet payment",
        verifiedBy: params.staffProfileId,
        verifiedAt: new Date(),
      })
      .returning();

    const existingCustomData =
      lockedBooking.customData &&
      typeof lockedBooking.customData === "object" &&
      !Array.isArray(lockedBooking.customData)
        ? (lockedBooking.customData as Record<string, unknown>)
        : {};
    const [updatedBooking] = await tx
      .update(bookingsTable)
      .set({
        customData: { ...existingCustomData, walletRequested: false },
        amountPaid: sql`COALESCE((SELECT SUM(amount::numeric) FROM payments WHERE booking_id = ${params.bookingId} AND status = 'verified' AND is_archived = false), 0)`,
        status: sql`CASE WHEN COALESCE((SELECT SUM(amount::numeric) FROM payments WHERE booking_id = ${params.bookingId} AND status = 'verified' AND is_archived = false), 0) >= ${bookingsTable.totalPrice}::numeric AND ${bookingsTable.status} = 'pending' AND ${bookingsTable.isArchived} = false THEN 'confirmed' ELSE ${bookingsTable.status} END`,
        updatedAt: new Date(),
      })
      .where(eq(bookingsTable.id, params.bookingId))
      .returning();

    const finalBooking = updatedBooking ?? lockedBooking;
    if (updatedBooking) {
      await confirmPaidGroup(tx, updatedBooking);
    }

    const staffLinks = await getLinkedChannelsForProfile(params.staffProfileId, tx);
    const agentLinks = await getLinkedChannelsForProfile(initialAgent.userId, tx);
    await enqueueChannelPaymentReceipt(
      {
        booking: finalBooking,
        payment,
        walletBalanceAfter,
        extraRecipients: [
          ...staffLinks.map((l) => ({ ...l, roleTag: "staff" as const })),
          ...agentLinks.map((l) => ({ ...l, roleTag: "agent" as const })),
        ],
      },
      tx,
    );

    return {
      payment,
      booking: finalBooking,
      replayed: false,
      walletBalanceAfter,
      agentId: initialAgent.id,
      agentOwnerId: initialAgent.userId,
      agentName: initialAgent.businessName,
    };
  });
}

export async function getBookingWalletApprovalSummaries(
  bookingIds: string[],
  currentStaffId: string,
  canCurrentStaffCharge: boolean,
): Promise<Map<string, BookingWalletApprovalSummary>> {
  const result = new Map<string, BookingWalletApprovalSummary>();
  const uniqueIds = [...new Set(bookingIds.filter(Boolean))];
  if (!uniqueIds.length) return result;

  const [bookings, approvalRows] = await Promise.all([
    db.select().from(bookingsTable).where(inArray(bookingsTable.id, uniqueIds)),
    db
      .select()
      .from(approvals)
      .where(inArray(approvals.bookingId, uniqueIds))
      .orderBy(desc(approvals.createdAt)),
  ]);

  const rowsByBooking = new Map<string, Array<typeof approvals.$inferSelect>>();
  for (const row of approvalRows) {
    const list = rowsByBooking.get(row.bookingId);
    if (list) list.push(row);
    else rowsByBooking.set(row.bookingId, [row]);
  }

  const nowMs = Date.now();
  for (const b of bookings) {
    const rows = rowsByBooking.get(b.id) ?? [];
    const balanceKobo = Math.max(0, packageBalanceKobo(b));
    const balanceNgn = balanceKobo > 0 ? Number((balanceKobo / 100).toFixed(2)) : null;
    const isRequested = requestedWallet(b);
    const snap = approvalSnapshot(b);
    const payable = canPayPackage(b) && balanceKobo > 0;

    const liveOpen = payable && isRequested
      ? rows.find(
          (r) =>
            !r.spentAt &&
            !r.revokedAt &&
            r.expiresAt.getTime() > nowMs &&
            r.snapshot === snap,
        )
      : undefined;

    if (liveOpen) {
      result.set(b.id, {
        status: "approved",
        approvalId: liveOpen.id,
        expiresAt: liveOpen.expiresAt.toISOString(),
        amount: Number(liveOpen.amount),
        canCurrentStaffCharge: Boolean(
          canCurrentStaffCharge &&
            b.registeredByStaffId === currentStaffId &&
            liveOpen.staffId === currentStaffId,
        ),
      });
      continue;
    }

    const spentRow = rows.find((r) => Boolean(r.spentAt));
    if (spentRow && balanceKobo <= 0) {
      result.set(b.id, {
        status: "spent",
        approvalId: spentRow.id,
        expiresAt: spentRow.expiresAt.toISOString(),
        amount: Number(spentRow.amount),
        canCurrentStaffCharge: false,
      });
      continue;
    }

    if (isRequested && payable) {
      const expiredOpen = rows.find(
        (r) =>
          !r.spentAt &&
          !r.revokedAt &&
          r.snapshot === snap &&
          r.expiresAt.getTime() <= nowMs,
      );
      if (expiredOpen) {
        result.set(b.id, {
          status: "expired",
          approvalId: expiredOpen.id,
          expiresAt: expiredOpen.expiresAt.toISOString(),
          amount: balanceNgn,
          canCurrentStaffCharge: false,
        });
      } else {
        result.set(b.id, {
          status: "requested",
          approvalId: null,
          expiresAt: null,
          amount: balanceNgn,
          canCurrentStaffCharge: false,
        });
      }
      continue;
    }

    if (spentRow) {
      result.set(b.id, {
        status: "spent",
        approvalId: spentRow.id,
        expiresAt: spentRow.expiresAt.toISOString(),
        amount: Number(spentRow.amount),
        canCurrentStaffCharge: false,
      });
      continue;
    }

    const latestExpired = rows.find(
      (r) => !r.spentAt && !r.revokedAt && r.expiresAt.getTime() <= nowMs,
    );
    if (latestExpired) {
      result.set(b.id, {
        status: "expired",
        approvalId: latestExpired.id,
        expiresAt: latestExpired.expiresAt.toISOString(),
        amount: Number(latestExpired.amount),
        canCurrentStaffCharge: false,
      });
      continue;
    }

    result.set(b.id, {
      status: "none",
      approvalId: null,
      expiresAt: null,
      amount: b.agentId ? balanceNgn : null,
      canCurrentStaffCharge: false,
    });
  }

  return result;
}

export async function getAgentWalletBalance(agentId: string): Promise<number | null> {
  const wallet = await db.query.agentWalletsTable.findFirst({
    where: eq(agentWalletsTable.agentId, agentId),
    columns: { balance: true },
  });
  return wallet ? Number(wallet.balance) : null;
}

export interface AgentSelfWalletPaymentParams {
  bookingId: string;
  agentProfileId: string;
  checkoutId?: string;
}

export interface AgentSelfWalletPaymentResult {
  payment: typeof paymentsTable.$inferSelect;
  booking: typeof bookingsTable.$inferSelect;
  amount: number;
  walletBalanceAfter: number | null;
  replayed: boolean;
  agentId: string;
  agentName: string;
}

/**
 * Allows a verified, linked Travel Agent to pay the full outstanding balance of
 * one of their OWN agency bookings directly from their Agent Wallet (e.g. from
 * WhatsApp/Telegram instant payment choice). Preserves all core security &
 * concurrency invariants:
 *   - Locks `bookings FOR UPDATE` FIRST (matches `walletApprovals.ts` / `payments.ts`)
 *   - Live `FOR SHARE` check on active agent + active owner profile (`role === "agent"`)
 *   - Verifies `booking.agentId === activeAgent.id`
 *   - Blocks if an open unexpired Paystack checkout exists (`retireExpiredPackageCheckouts`)
 *   - Revokes any stale open `wallet_approvals` and clears `walletRequested`
 *   - Locks `agent_wallets FOR UPDATE`, checks balance, debits atomically, records
 *     `wallet_transactions`, verified `payments`, `confirmPaidGroup`, and enqueues
 *     an atomic Official Payment Receipt (with remaining wallet balance) in-TX.
 */
export async function payBookingFromOwnAgentWallet(
  params: AgentSelfWalletPaymentParams,
): Promise<AgentSelfWalletPaymentResult> {
  const preProbed = await probeExpiredPackageCheckouts([params.bookingId]);

  return db.transaction(async (tx) => {
    // 1. Lock booking FIRST to prevent AB-BA deadlocks with other payment flows
    await tx.execute(sql`SELECT id FROM bookings WHERE id = ${params.bookingId} FOR UPDATE`);
    const lockedBooking = await tx.query.bookingsTable.findFirst({
      where: eq(bookingsTable.id, params.bookingId),
    });
    if (!lockedBooking) {
      throw new WalletApprovalError("Booking not found.", 404);
    }

    // 2. Live FOR SHARE check in canonical order: bookings -> agents -> profiles
    const [activeAgent] = await tx
      .select({
        id: agentsTable.id,
        userId: agentsTable.userId,
        businessName: agentsTable.businessName,
        companyName: agentsTable.companyName,
      })
      .from(agentsTable)
      .where(
        and(
          eq(agentsTable.userId, params.agentProfileId),
          eq(agentsTable.status, "active"),
        ),
      )
      .for("share");

    if (!activeAgent) {
      throw new WalletApprovalError("Your Travel Agent account is not active.", 403);
    }
    const [activeOwner] = await tx
      .select({ id: profilesTable.id })
      .from(profilesTable)
      .where(
        and(
          eq(profilesTable.id, activeAgent.userId),
          eq(profilesTable.accountStatus, "active"),
          eq(profilesTable.role, "agent"),
        ),
      )
      .for("share");
    if (!activeOwner) {
      throw new WalletApprovalError("Your Travel Agent account is not active.", 403);
    }
    if (!lockedBooking.agentId || lockedBooking.agentId !== activeAgent.id) {
      throw new WalletApprovalError("You can only pay from your wallet for your own agency bookings.", 403);
    }

    const agentDisplayName = activeAgent.businessName || activeAgent.companyName || "Travel Agent";
    const balanceKobo = Math.max(0, packageBalanceKobo(lockedBooking));

    // 3. Deterministic idempotency check when checkoutId is supplied; never hash balanceKobo.
    const trimmedCheckoutId = params.checkoutId?.trim() || "";
    let paymentReference: string;
    if (trimmedCheckoutId) {
      paymentReference = `AGENT-WAL-${createHash("sha256")
        .update(`self-wallet:${activeAgent.id}:${lockedBooking.id}:${trimmedCheckoutId}`)
        .digest("hex")
        .slice(0, 22)
        .toUpperCase()}`;

      const existingPayment = await tx.query.paymentsTable.findFirst({
        where: and(
          eq(paymentsTable.bookingId, lockedBooking.id),
          eq(paymentsTable.reference, paymentReference),
          eq(paymentsTable.method, "wallet"),
        ),
      });
      if (existingPayment) {
        const currentWallet = await tx.query.agentWalletsTable.findFirst({
          where: eq(agentWalletsTable.agentId, activeAgent.id),
          columns: { balance: true },
        });
        return {
          payment: existingPayment,
          booking: lockedBooking,
          amount: Number(existingPayment.amount),
          walletBalanceAfter: currentWallet ? Number(currentWallet.balance) : null,
          replayed: true,
          agentId: activeAgent.id,
          agentName: agentDisplayName,
        };
      }
    } else {
      if (balanceKobo === 0) {
        const existingAgentWalletPayment = await tx.query.paymentsTable.findFirst({
          where: and(
            eq(paymentsTable.bookingId, lockedBooking.id),
            eq(paymentsTable.method, "wallet"),
            eq(paymentsTable.status, "verified"),
            eq(paymentsTable.isArchived, false),
            like(paymentsTable.reference, "AGENT-WAL-%"),
          ),
          orderBy: desc(paymentsTable.verifiedAt),
        });
        if (existingAgentWalletPayment) {
          const currentWallet = await tx.query.agentWalletsTable.findFirst({
            where: eq(agentWalletsTable.agentId, activeAgent.id),
            columns: { balance: true },
          });
          return {
            payment: existingAgentWalletPayment,
            booking: lockedBooking,
            amount: Number(existingAgentWalletPayment.amount),
            walletBalanceAfter: currentWallet ? Number(currentWallet.balance) : null,
            replayed: true,
            agentId: activeAgent.id,
            agentName: agentDisplayName,
          };
        }
      }
      paymentReference = `AGENT-WAL-${randomUUID().replace(/-/g, "").slice(0, 22).toUpperCase()}`;
    }

    if (!canPayPackage(lockedBooking)) {
      throw new WalletApprovalError("This booking is cancelled or archived and cannot be paid.", 409);
    }
    if (balanceKobo <= 0) {
      throw new WalletApprovalError("This booking is already paid in full.", 409);
    }

    const parsedAmount = Number((balanceKobo / 100).toFixed(2));

    if (!await creditMatches(tx, lockedBooking)) throw new WalletApprovalError(balanceReviewMessage, 409);
    // 4. Reject if an active unexpired Paystack checkout is already open
    const canProceedWithoutPaystackConflict = await retireExpiredPackageCheckouts(
      tx,
      [lockedBooking.id],
      undefined,
      preProbed,
    );
    if (!canProceedWithoutPaystackConflict) {
      throw new WalletApprovalError(
        "An active Paystack checkout is already open for this booking. Complete it or wait for it to expire before paying from your Agent Wallet.",
        409,
      );
    }

    // 5. Lock agent wallet and verify balance
    const lockResult = await tx.execute(
      sql`SELECT * FROM agent_wallets WHERE agent_id = ${activeAgent.id} FOR UPDATE`,
    );
    const walletRow =
      (lockResult as any).rows?.[0] ?? (Array.isArray(lockResult) ? lockResult[0] : null);
    if (!walletRow) {
      throw new WalletApprovalError("Agent wallet not found. Please contact FlyRaudah support.", 400);
    }
    const currentBalance = Number((walletRow as any).balance);
    if (!Number.isFinite(currentBalance) || currentBalance < parsedAmount) {
      throw new WalletApprovalError(
        `Insufficient Agent Wallet balance (Available: ₦${Math.max(0, currentBalance).toLocaleString("en-NG")}, Required: ₦${parsedAmount.toLocaleString("en-NG")}). Top up your wallet or use Paystack instead.`,
        400,
      );
    }

    // 6. Revoke any open staff wallet_approvals & clear walletRequested since agent is paying directly
    if (requestedWallet(lockedBooking)) {
      const existingCustomData =
        lockedBooking.customData &&
        typeof lockedBooking.customData === "object" &&
        !Array.isArray(lockedBooking.customData)
          ? (lockedBooking.customData as Record<string, unknown>)
          : {};
      await tx
        .update(bookingsTable)
        .set({
          customData: { ...existingCustomData, walletRequested: false },
          updatedAt: new Date(),
        })
        .where(eq(bookingsTable.id, lockedBooking.id));
    }
    await tx
      .update(approvals)
      .set({ revokedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(approvals.bookingId, lockedBooking.id),
          isNull(approvals.revokedAt),
          isNull(approvals.spentAt),
        ),
      );

    // 7. Debit agent wallet atomically
    const [debitedWallet] = await tx
      .update(agentWalletsTable)
      .set({
        balance: sql`balance - ${parsedAmount}`,
        updatedAt: new Date(),
      })
      .where(eq(agentWalletsTable.agentId, activeAgent.id))
      .returning({ balance: agentWalletsTable.balance });

    const walletBalanceAfter = debitedWallet
      ? Number(debitedWallet.balance)
      : Math.max(0, Math.round((currentBalance - parsedAmount) * 100) / 100);

    await tx.insert(walletTransactionsTable).values({
      id: randomUUID(),
      agentId: activeAgent.id,
      amount: String(-parsedAmount),
      type: "booking_payment",
      reference: paymentReference,
      description: `Agent wallet payment for ${lockedBooking.fullName || "Client"} — Ref: ${lockedBooking.reference}`,
    });

    const [payment] = await tx
      .insert(paymentsTable)
      .values({
        id: randomUUID(),
        bookingId: lockedBooking.id,
        userId: lockedBooking.userId,
        amount: String(parsedAmount),
        method: "wallet",
        status: "verified",
        reference: paymentReference,
        proofUrl: null,
        notes: `Direct wallet payment by agent (${agentDisplayName}) via chat`,
        verifiedBy: params.agentProfileId,
        verifiedAt: new Date(),
      })
      .returning();

    const [updatedBooking] = await tx
      .update(bookingsTable)
      .set({
        amountPaid: sql`COALESCE((SELECT SUM(amount::numeric) FROM payments WHERE booking_id = ${lockedBooking.id} AND status = 'verified' AND is_archived = false), 0)`,
        status: sql`CASE WHEN COALESCE((SELECT SUM(amount::numeric) FROM payments WHERE booking_id = ${lockedBooking.id} AND status = 'verified' AND is_archived = false), 0) >= ${bookingsTable.totalPrice}::numeric AND ${bookingsTable.status} = 'pending' AND ${bookingsTable.isArchived} = false THEN 'confirmed' ELSE ${bookingsTable.status} END`,
        updatedAt: new Date(),
      })
      .where(eq(bookingsTable.id, lockedBooking.id))
      .returning();

    const finalBooking = updatedBooking ?? lockedBooking;
    if (updatedBooking) {
      await confirmPaidGroup(tx, updatedBooking);
    }

    const agentLinks = await getLinkedChannelsForProfile(activeAgent.userId, tx);
    await enqueueChannelPaymentReceipt(
      {
        booking: finalBooking,
        payment,
        walletBalanceAfter,
        extraRecipients: agentLinks.map((l) => ({ ...l, roleTag: "agent" as const })),
      },
      tx,
    );

    return {
      payment,
      booking: finalBooking,
      amount: parsedAmount,
      walletBalanceAfter,
      replayed: false,
      agentId: activeAgent.id,
      agentName: agentDisplayName,
    };
  });
}
