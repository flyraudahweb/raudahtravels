import { awaitingFlight } from "../services/registration/packageFlights";
import { creditMatches, balanceReviewMessage, duplicateTransfer, duplicateMessage, paymentReview, reviewPaystackMonth } from "../services/payments/financeReview";
import { authorizedReceipt, authorizedSlipCheck } from "../services/payments/receiptPdf";
import { bookingSlipPdf, checkSlip } from "../services/payments/bookingSlipData";
import { receiptMoney, receiptTime } from "../services/payments/bookingSlip";
import {
  buildSummaryFromRecords,
} from "../services/payments/packageSummary";
import { activeBookingProfile, hasStaffGrant } from "../lib/bookingAccess";
import { Router } from "express";
import { db } from "@workspace/db";
import {
  paymentsTable,
  profilesTable,
  bookingsTable,
  userActivityTable,
  packagesTable,
  packageDatesTable,
  agentsTable,
  agentWalletsTable,
  walletTransactionsTable,
  walletApprovalsTable,
  aiRegistrationSessionsTable,
  staffPermissionsTable,
} from "@workspace/db";
import {
  enqueueChannelPaymentReceipt,
  getLinkedChannelsForProfile,
} from "../services/payments/channelNotifications";
import {
  WalletApprovalError,
  approveWalletBooking,
  chargeApprovedWalletBooking,
  listWalletApprovalsForActor,
  requestedWallet,
  revokeWalletBooking,
} from "../services/payments/walletApprovals";
import {
  getRegistrationConfig,
  getPublicWhatsAppDigits,
  getPublicTelegramUsername,
} from "../services/registration/config";
import { createNotification } from "../utils/notify.js";
import { getAuth } from "@clerk/express";
import { eq, and, ne, sql, desc, inArray, isNotNull, isNull } from "drizzle-orm";
import { createHash, randomUUID } from "crypto";
import { sendBookingReceipt } from "../services/payments/packageNotices";
import { sendEmail, escapeEmailText } from "../utils/email";
import { resolveNotificationEmail } from "../services/payments/packageHolds";
import { logger } from "../lib/logger";
import {
  matchesExpiredPackageAttempt,
  isPaystackReference,
  lookupPaystackTransaction,
  matchesPaystackBinding,
  matchesPaystackProof,
  matchesPaystackSignature,
} from "../services/payments/paystackProof";
import {
  canPayPackage, getCachedPaystackSessionTimeout, getPackagePaystackKeys as getPaystackKeys,
  packageBalanceKobo, packagePaystackMode, packageSalesModeAllowed, packageVerificationKey,
  paystackKeyFingerprint, probeExpiredPackageCheckouts, retireExpiredPackageCheckouts,
} from "../services/payments/packagePaystack";
import { claimPaystackSettlement } from "../services/payments/paystackSettlement";
import { confirmPaidGroup, packageDependants } from "../services/payments/packageConfirmation";
import { otaAppOrigin } from "../services/ota/appOrigin";

const router = Router();

router.use((req, res, next) => {
  if (!req.path.startsWith("/payments")) return next();
  res.setHeader("Cache-Control", "no-store");
  if (req.path === "/payments/paystack/webhook") return next();
  const origin = req.get("origin");
  if (origin && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    const allowed = [
      process.env.APP_URL,
      ...(process.env.CORS_ORIGIN || "")
        .split(",")
        .map((value) => value.trim()),
    ]
      .filter(Boolean)
      .flatMap((value) => {
        try {
          return [new URL(value!).origin];
        } catch {
          return [];
        }
      });
    if (process.env.NODE_ENV !== "production")
      allowed.push(
        "http://localhost:5173",
        "http://localhost:3000",
        "http://127.0.0.1:5173",
      );
    if (!allowed.includes(origin))
      return res.status(403).json({ error: "Untrusted request origin" });
  }
  next();
});

// WhatsApp can retrieve the PDF only with its short-lived media signature.
router.get("/payments/receipts/FlyRaudah.pdf", async (req, res) => {
  const id = authorizedReceipt(req.query);
  if (!id) return res.sendStatus(404);
  const pdf = await bookingSlipPdf(id, { channel: "whatsapp" });
  if (!pdf) return res.sendStatus(404);
  return res.attachment("FlyRaudah-Receipt.pdf").send(pdf);
});

// A signed-in customer can re-open a receipt after the media link expires.
router.get("/payments/receipts/:id/slip.pdf", async (req, res) => {
  const { userId } = getAuth(req);
  if (!userId) return res.sendStatus(401);
  const profile = await activeBookingProfile(userId);
  if (!profile) return res.sendStatus(403);
  const pdf = await bookingSlipPdf(req.params.id, { channel: "dashboard", ownerId: profile.id });
  if (!pdf) return res.sendStatus(404);
  return res.type("application/pdf")
    .set("Content-Disposition", 'inline; filename="Raudah-Booking-Slip.pdf"').send(pdf);
});

// Only the signed payment status, amount and booking reference are public.
// Never return the private document or a pilgrim's details from the QR route.
router.get("/payments/receipts/check", async (req, res) => {
  const id = authorizedSlipCheck(req.query);
  const row = id ? await checkSlip(id) : null;
  const ref = (row?.booking || "").replace(/[&<>"']/g, ch => "&#" + ch.charCodeAt(0) + ";");
  const title = row ? "Payment verified" : "Unable to verify payment";
  const body = row
    ? `<p>Booking reference</p><strong>${ref || "Unavailable"}</strong>
       <p>Amount received</p><strong>${receiptMoney(row.amount)}</strong>
       <p>Verified on</p><strong>${receiptTime(row.date)}</strong>
       <p>Match these details to your slip. Visa and ticket status are separate.</p>`
    : "<p>Check your payment history or contact Raudah before relying on this slip.</p>";
  return res.status(row ? 200 : 404)
    .set({ "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'" })
    .type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} | FlyRaudah</title>
      <style>body{background:#f6f8fe;font:16px/1.5 system-ui;color:#1c1f66;margin:20px}
      main{max-width:420px;margin:6vh auto;background:white;border-radius:18px;padding:28px;border-top:5px solid #ff3b00;overflow-wrap:anywhere}
      h1{font-size:25px}p{color:#53627a;margin:20px 0 3px}strong{font-size:19px}a{display:inline-block;color:#2d3199;margin-top:20px}</style>
      </head><body><main><img src="/logo.png" width="125" alt="Raudah"><h1>${title}</h1>${body}
      <a href="/dashboard/payments">Open my payments</a></main></body></html>`);
});

const getProfileByClerkId = activeBookingProfile;

const VALID_PAYMENT_STATUSES = ["pending", "verified", "rejected", "refunded"] as const;

function bookingBalanceNgn(booking: { totalPrice: string; amountPaid: string }): number {
  return Number((Math.max(0, packageBalanceKobo(booking)) / 100).toFixed(2));
}

function parsePagination(
  rawLimit: string | undefined,
  rawOffset: string | undefined,
  defaultLimit: number,
) {
  const parsedLimit = Number.parseInt(rawLimit ?? "", 10);
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), 200)
    : Math.min(defaultLimit, 200);
  const parsedOffset = Number.parseInt(rawOffset ?? "", 10);
  const offset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0;
  return { limit, offset };
}

function toPaymentResponse(p: typeof paymentsTable.$inferSelect) {
  return {
    id: p.id,
    bookingId: p.bookingId,
    userId: p.userId,
    amount: Number(p.amount),
    method: p.method,
    status: p.status,
    reference: p.reference,
    proofUrl: p.proofUrl,
    notes: p.notes,
    createdAt: p.createdAt,
    booking: null,
  };
}



// ── Payment stats (true aggregates, independent of pagination) ────────────────
router.get("/payments/review", async (req, res) => {
  const { userId } = getAuth(req);
  if (!userId) return res.sendStatus(401);
  const profile = await getProfileByClerkId(userId);
  if (!profile || !await hasStaffGrant(profile, "payments")) return res.sendStatus(403);
  res.set("Cache-Control", "private, no-store");
  const page = Number(req.query.page ?? 1);
  if (!Number.isSafeInteger(page) || page < 1 || page > 100000) return res.sendStatus(400);
  if (req.query.month !== undefined) {
    const month = req.query.month;
    if (typeof month !== "string" || !/^20\d\d-(0[1-9]|1[0-2])$/.test(month)) return res.sendStatus(400);
    if (!["admin", "super_admin"].includes(profile.role)) return res.sendStatus(403);
    const { secretKey } = await getPaystackKeys();
    if (!packagePaystackMode(secretKey)) return res.sendStatus(503);
    try {
      return res.json(await reviewPaystackMonth(secretKey, month, page));
    } catch {
      return res.status(502).json({error:"Could not reconcile this Paystack page. Retry later."});
    }
  }
  return res.json({ ...await paymentReview((page-1)*50), canReviewProvider: ["admin","super_admin"].includes(profile.role) });
});

router.get("/payments/stats", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });
  const isAdmin = (await hasStaffGrant(profile, "payments"));
  if (!isAdmin) return res.status(403).json({ error: "Admin access required" });

  const p = paymentsTable;
  const rows = await db.select({
    status: p.status,
    count: sql<number>`count(*)::int`,
    amount: sql<string>`sum(${p.amount}::numeric)`,
  }).from(p).innerJoin(bookingsTable, eq(p.bookingId, bookingsTable.id))
    .where(and(eq(p.isArchived, false), eq(bookingsTable.isArchived, false),
      sql`(${p.status} <> 'pending' OR (${bookingsTable.status} <> 'cancelled' AND ${p.checkoutRetiredAt} IS NULL AND (${p.checkoutExpiresAt} IS NULL OR ${p.checkoutExpiresAt} > now())))`))
    .groupBy(p.status);
  const totals = (status: string) => {
    const row = rows.find(r => r.status === status);
    return { amount: Number(row?.amount ?? 0), count: Number(row?.count ?? 0) };
  };
  const verified = totals("verified"), pending = totals("pending"), rejected = totals("rejected");
  return res.set("Cache-Control", "private, no-store").json({
    totalAmount: verified.amount, totalCount: verified.count,
    verifiedAmount: verified.amount, verifiedCount: verified.count,
    pendingAmount: pending.amount, pendingCount: pending.count,
    rejectedAmount: rejected.amount, rejectedCount: rejected.count,
  });
});

router.get("/payments", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const {
    bookingId,
    status,
    archived,
    search,
    limit,
    offset,
  } = req.query as Record<string, string>;
  const { limit: safeLimit, offset: safeOffset } = parsePagination(limit, offset, 50);
  const isAdmin = (await hasStaffGrant(profile, "payments"));

  if (status !== undefined && status !== "") {
    if (!(VALID_PAYMENT_STATUSES as readonly string[]).includes(status)) {
      return res.status(400).json({ error: `Invalid status. Allowed: ${VALID_PAYMENT_STATUSES.join(", ")}` });
    }
  }

  const conditions: any[] = [];
  if (!isAdmin) conditions.push(eq(paymentsTable.userId, profile.id));
  if (bookingId) conditions.push(eq(paymentsTable.bookingId, bookingId));
  if (status) conditions.push(eq(paymentsTable.status, status as (typeof VALID_PAYMENT_STATUSES)[number]));
  if (archived === "true") {
    conditions.push(eq(paymentsTable.isArchived, true));
  } else {
    conditions.push(
      eq(paymentsTable.isArchived, false),
      eq(bookingsTable.isArchived, false),
      sql`(${paymentsTable.status} <> 'pending' OR (${paymentsTable.checkoutRetiredAt} IS NULL AND (${paymentsTable.checkoutExpiresAt} IS NULL OR ${paymentsTable.checkoutExpiresAt} > now())))`,
    );
  }
  const trimmedSearch = typeof search === "string" ? search.trim() : "";
  if (trimmedSearch) {
    const q = `%${trimmedSearch}%`;
    conditions.push(
      sql`(
        COALESCE(${paymentsTable.reference}, '') ILIKE ${q}
        OR ${paymentsTable.method}::text ILIKE ${q}
        OR COALESCE(${bookingsTable.fullName}, '') ILIKE ${q}
        OR COALESCE(${bookingsTable.reference}, '') ILIKE ${q}
        OR COALESCE(${profilesTable.fullName}, '') ILIKE ${q}
        OR ${paymentsTable.amount}::text ILIKE ${q}
      )`,
    );
  }

  const where = conditions.length ? and(...conditions) : undefined;

  const rows = await db
    .select({
      payment: paymentsTable,
      booking: {
        id: bookingsTable.id,
        status: bookingsTable.status,
        reference: bookingsTable.reference,
        fullName: bookingsTable.fullName,
        packageId: bookingsTable.packageId,
        roomPreference: bookingsTable.roomPreference,
        specialRequestAddons: bookingsTable.specialRequestAddons,
        customData: bookingsTable.customData,
        totalPrice: bookingsTable.totalPrice,
        amountPaid: bookingsTable.amountPaid,
        roomSurcharge: bookingsTable.roomSurcharge,
      },
      user: {
        id: profilesTable.id,
        fullName: profilesTable.fullName,
        email: profilesTable.email,
      },
      pkg: {
        name: packagesTable.name,
        type: packagesTable.type,
        category: packagesTable.category,
        price: packagesTable.price,
        departureDate: packagesTable.departureDate,
        returnDate: packagesTable.returnDate,
        durationDays: packagesTable.durationDays,
        inclusions: packagesTable.inclusions,
      },
      pkgDate: {
        outbound: packageDatesTable.outbound,
        returnDate: packageDatesTable.returnDate,
      },
    })
    .from(paymentsTable)
    .leftJoin(bookingsTable, eq(paymentsTable.bookingId, bookingsTable.id))
    .leftJoin(profilesTable, eq(paymentsTable.userId, profilesTable.id))
    .leftJoin(packagesTable, eq(bookingsTable.packageId, packagesTable.id))
    .leftJoin(packageDatesTable, eq(bookingsTable.packageDateId, packageDatesTable.id))
    .where(where)
    .orderBy(desc(paymentsTable.createdAt))
    .limit(safeLimit)
    .offset(safeOffset);

  const [{ count }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(paymentsTable)
    .leftJoin(bookingsTable, eq(paymentsTable.bookingId, bookingsTable.id))
    .leftJoin(profilesTable, eq(paymentsTable.userId, profilesTable.id))
    .where(where);

  const payments = rows.map((r) => {
    const hasBooking = Boolean(r.booking?.id);
    const bookingCd =
      r.booking?.customData &&
      typeof r.booking.customData === "object" &&
      !Array.isArray(r.booking.customData)
        ? (r.booking.customData as Record<string, unknown>)
        : null;
    const rawChildrenExtra = Number(bookingCd?.childrenExtra ?? 0);
    const childrenExtra = Number.isFinite(rawChildrenExtra) ? rawChildrenExtra : 0;
    const summary =
      hasBooking && r.booking && r.pkg?.name
        ? buildSummaryFromRecords({
            packageId: r.booking.packageId,
            pkg: r.pkg,
            packageDate: r.pkgDate?.outbound || r.pkgDate?.returnDate ? r.pkgDate : null,
            roomPreference: r.booking.roomPreference,
            specialRequestAddons: r.booking.specialRequestAddons,
          })
        : null;
    return {
      id: r.payment.id,
      bookingSlipAvailable: r.payment.method === "paystack" && r.payment.status === "verified"
        && !r.payment.isArchived && r.payment.userId === profile.id && !!r.pkg?.name
        && !!r.booking?.id && r.booking.status !== "cancelled"
        && Number(r.booking.amountPaid) <= Number(r.booking.totalPrice)
        && (packageSalesModeAllowed("test") || r.payment.checkoutMode !== "test")
        && archived !== "true",
      bookingId: r.payment.bookingId,
      userId: r.payment.userId,
      amount: Number(r.payment.amount),
      method: r.payment.method,
      status: r.payment.status,
      reference: r.payment.reference,
      proofUrl: r.payment.proofUrl,
      notes: r.payment.notes,
      createdAt: r.payment.createdAt,
      booking:
        hasBooking && r.booking
          ? {
            id: r.booking.id,
            reference: r.booking.reference,
            fullName: r.booking.fullName,
            pilgrimName: r.booking.fullName || r.user?.fullName || null,
            totalPrice: Number(r.booking.totalPrice),
            amountPaid: Number(r.booking.amountPaid),
            roomSurcharge: Number(r.booking.roomSurcharge ?? 0),
            childrenExtra,
            roomPreference: r.booking.roomPreference,
            roomType: summary?.roomType ?? null,
            user: r.user
              ? {
                  id: r.user.id,
                  fullName: r.booking.fullName || r.user.fullName,
                  email: r.user.email,
                }
              : null,
            package: r.pkg?.name
              ? {
                  name: r.pkg.name,
                  price: Number(r.pkg.price),
                  departureDate: summary?.departureDate ?? r.pkg.departureDate,
                  returnDate: summary?.returnDate ?? r.pkg.returnDate,
                  durationDays: summary?.durationDays ?? r.pkg.durationDays,
                  inclusions: r.pkg.inclusions ?? [],
                  compactInclusions: summary?.compactInclusions ?? null,
                }
              : null,
          }
        : null,
    };
  });

  return res.json({ payments, total: Number(count) });
});

router.post("/payments", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });

  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const { bookingId, amount, method, reference, proofUrl, notes } = req.body;
  if (!bookingId || !amount || !method)
    return res
      .status(400)
      .json({ error: "bookingId, amount, method required" });

  // Validate method is a known enum value
  const ALLOWED_METHODS = ["bank_transfer", "cash", "ussd"];
  if (!ALLOWED_METHODS.includes(method)) {
    return res.status(400).json({
      error: `Invalid payment method. Must be one of: ${ALLOWED_METHODS.join(", ")}`,
    });
  }

  // Validate proof size: R2 URLs are short paths, but legacy base64 could be huge
  if (
    proofUrl &&
    typeof proofUrl === "string" &&
    proofUrl.startsWith("data:") &&
    proofUrl.length > 300_000
  ) {
    return res.status(400).json({
      error:
        "Payment proof file is too large. Please upload via the file uploader.",
    });
  }

  if (typeof reference === "string" && /^WALLET-/i.test(reference.trim())) {
    return res
      .status(400)
      .json({ error: "That reference is reserved for wallet payments" });
  }

  // Validate amount is a positive number
  const parsedAmount = parseFloat(String(amount));
  if (
    !Number.isFinite(parsedAmount) ||
    parsedAmount <= 0 ||
    parsedAmount > 999_999_999_999.99 ||
    !/^\d+(\.\d{1,2})?$/.test(String(amount).trim())
  ) {
    return res.status(400).json({ error: "Amount must be a positive number" });
  }

  const normalizedProofUrl =
    typeof proofUrl === "string" && proofUrl.trim().length > 0 ? proofUrl.trim() : null;
  const isCallerAdmin = await hasStaffGrant(profile, "payments");

  // Lock the booking row inside a transaction to prevent TOCTOU races with 24h auto-cancel
  // and concurrent balance updates.
  const result = await db.transaction(async (tx) => {
    const [booking] = await tx
      .select()
      .from(bookingsTable)
      .where(eq(bookingsTable.id, bookingId))
      .for("update");
    if (!booking) return { errorStatus: 404 as const, error: "Booking not found" };
    if (!isCallerAdmin && booking.userId !== profile.id) {
      return { errorStatus: 403 as const, error: "Forbidden" };
    }
    if (!canPayPackage(booking, { allowExpiredPendingHold: isCallerAdmin })) {
      return { errorStatus: 409 as const, error: "This booking can no longer accept payment." };
    }

    const amountKobo = Math.round(parsedAmount * 100);
    if (!await creditMatches(tx, booking)) return { errorStatus: 409 as const, error: balanceReviewMessage };
    const balanceKobo = packageBalanceKobo(booking);
    if (amountKobo > balanceKobo) {
      const outstandingBalance = Math.max(0, balanceKobo) / 100;
      return {
        errorStatus: 400 as const,
        error: `Amount ₦${parsedAmount.toLocaleString()} exceeds the outstanding balance of ₦${outstandingBalance.toLocaleString()}`,
      };
    }

    const [created] = await tx
      .insert(paymentsTable)
      .values({
        id: randomUUID(),
        bookingId,
        userId: booking.userId ?? profile.id,
        amount: String(parsedAmount),
        method,
        status: "pending",
        reference,
        proofUrl: normalizedProofUrl,
        notes,
      })
      .returning();
    return { payment: created };
  });

  if ("errorStatus" in result && result.errorStatus !== undefined) {
    return res.status(result.errorStatus).json({ error: result.error });
  }
  return res.status(201).json(toPaymentResponse(result.payment!));
});

// ── Outstanding balances / debtors list ───────────────────────────────────────

router.get("/payments/outstanding", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });
  const isAdmin = (await hasStaffGrant(profile, "payments"));
  if (!isAdmin) return res.status(403).json({ error: "Admin access required" });

  const {
    search,
    limit,
    offset,
  } = req.query as Record<string, string>;
  const { limit: safeLimit, offset: safeOffset } = parsePagination(limit, offset, 50);

  const conditions: any[] = [
    sql`${bookingsTable.amountPaid}::numeric < ${bookingsTable.totalPrice}::numeric`,
    sql`${bookingsTable.status} != 'cancelled'`,
    eq(bookingsTable.isArchived, false),
  ];

  if (search) {
    const q = `%${search}%`;
    conditions.push(
      sql`(${bookingsTable.fullName} ILIKE ${q} OR ${bookingsTable.reference} ILIKE ${q} OR ${bookingsTable.phone} ILIKE ${q} OR ${bookingsTable.passportNumber} ILIKE ${q})`,
    );
  }

  const where = and(...conditions);

  const rows = await db
    .select({
      booking: {
        id: bookingsTable.id,
        reference: bookingsTable.reference,
        fullName: bookingsTable.fullName,
        phone: bookingsTable.phone,
        status: bookingsTable.status,
        totalPrice: bookingsTable.totalPrice,
        amountPaid: bookingsTable.amountPaid,
        createdAt: bookingsTable.createdAt,
        userId: bookingsTable.userId,
      },
      packageName: packagesTable.name,
      packageType: packagesTable.type,
      agentName: agentsTable.businessName,
    })
    .from(bookingsTable)
    .leftJoin(packagesTable, eq(bookingsTable.packageId, packagesTable.id))
    .leftJoin(agentsTable, eq(bookingsTable.agentId, agentsTable.id))
    .where(where)
    .orderBy(
      sql`(${bookingsTable.totalPrice}::numeric - ${bookingsTable.amountPaid}::numeric) DESC`,
    )
    .limit(safeLimit)
    .offset(safeOffset);

  const [{ count }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(bookingsTable)
    .where(where);

  // Compute totals
  const [totals] = await db
    .select({
      totalOutstanding: sql<string>`COALESCE(SUM(${bookingsTable.totalPrice}::numeric - ${bookingsTable.amountPaid}::numeric), 0)`,
      totalOwed: sql<string>`COALESCE(SUM(${bookingsTable.totalPrice}::numeric), 0)`,
      totalPaid: sql<string>`COALESCE(SUM(${bookingsTable.amountPaid}::numeric), 0)`,
    })
    .from(bookingsTable)
    .where(where);

  const bookings = rows.map((r) => ({
    ...r.booking,
    totalPrice: Number(r.booking.totalPrice),
    amountPaid: Number(r.booking.amountPaid),
    balance: bookingBalanceNgn(r.booking),
    packageName: r.packageName,
    packageType: r.packageType,
    agentName: r.agentName,
  }));

  return res.json({
    bookings,
    total: Number(count),
    summary: {
      totalOutstanding: Number(totals.totalOutstanding),
      totalOwed: Number(totals.totalOwed),
      totalPaid: Number(totals.totalPaid),
      count: Number(count),
    },
  });
});

router.get("/payments/:id", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const payment = await db.query.paymentsTable.findFirst({
    where: eq(paymentsTable.id, req.params.id),
  });
  if (!payment) return res.status(404).json({ error: "Payment not found" });

  const isAdmin = (await hasStaffGrant(profile, "payments"));
  if (!isAdmin && payment.userId !== profile.id)
    return res.status(403).json({ error: "Forbidden" });
  return res.json(toPaymentResponse(payment));
});

router.put("/payments/:id/verify", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const actorProfile = await getProfileByClerkId(clerkUserId);
  if (!actorProfile)
    return res.status(404).json({ error: "Profile not found" });
  const isAdmin = (await hasStaffGrant(actorProfile, "payments"));
  if (!isAdmin) return res.status(403).json({ error: "Admin access required" });

  const { status, notes } = req.body;
  if (!["verified", "rejected"].includes(status))
    return res.status(400).json({ error: "Choose verified or rejected" });
  const candidate = await db.query.paymentsTable.findFirst({
    where: eq(paymentsTable.id, req.params.id),
  });
  if (!candidate)
    return res.status(404).json({ error: "Payment not found" });
  if (["paystack", "wallet"].includes(candidate.method))
    return res.status(409).json({
      error:
        "Online and wallet payments require their dedicated verification flow",
    });

  // Pre-probe expired Paystack checkouts OUTSIDE the booking lock transaction.
  const preProbed =
    status === "verified"
      ? await probeExpiredPackageCheckouts([candidate.bookingId])
      : undefined;

  // Idempotency: only allow transitioning from pending — prevents double-verify race condition
  let payment: typeof paymentsTable.$inferSelect | undefined;
  let confirmedBooking: typeof bookingsTable.$inferSelect | undefined;

  const blocked = await db.transaction(async (tx) => {
    const [currentBooking] = await tx.select().from(bookingsTable)
      .where(eq(bookingsTable.id, candidate.bookingId)).for("update");
    const current = await tx.query.paymentsTable.findFirst({
      where: eq(paymentsTable.id, candidate.id),
    });
    if (!current || current.status !== "pending" || current.isArchived) return undefined;
    if (["paystack", "wallet"].includes(current.method))
      return "Online and wallet payments require their dedicated verification flow";
    if (status === "verified") {
      if (!currentBooking || !canPayPackage(currentBooking, { allowExpiredPendingHold: true }) ||
          Math.round(Number(current.amount) * 100) > packageBalanceKobo(currentBooking))
        return "This payment exceeds the available balance or the booking can no longer accept payment.";
      if (!await creditMatches(tx, currentBooking)) return balanceReviewMessage;
      if (await duplicateTransfer(tx, current.method, current.reference, current.id)) return duplicateMessage;
      if (!await retireExpiredPackageCheckouts(tx, [candidate.bookingId], undefined, preProbed))
        return "Resolve the open Paystack payment before verifying another payment.";
    }
    const [p] = await tx
      .update(paymentsTable)
      .set({ status, notes, ...(status === "verified" ? { verifiedBy: actorProfile.id, verifiedAt: new Date() } : {}) })
      .where(
        and(
          eq(paymentsTable.id, req.params.id),
          eq(paymentsTable.status, "pending"),
          eq(paymentsTable.isArchived, false),
          inArray(paymentsTable.method, ["bank_transfer", "cash", "ussd"]),
        ),
      )
      .returning();
    if (!p) return undefined;
    payment = p;

    if (status === "verified" && p.bookingId) {
      // BUG FIX: Recalculate amountPaid from SUM of all verified payments instead of
      // accumulating. This prevents double-counting when the booking's amountPaid was
      // pre-populated during registration (the root cause of the double-count bug).
      // PARTIAL PAYMENT FIX: Only transition to 'confirmed' when fully paid.
      const [booking] = await tx
        .update(bookingsTable)
        .set({
          amountPaid: sql`COALESCE((SELECT SUM(amount::numeric) FROM payments WHERE booking_id = ${p.bookingId} AND status = 'verified' AND is_archived = false), 0)`,
          status: sql`CASE WHEN COALESCE((SELECT SUM(amount::numeric) FROM payments WHERE booking_id = ${p.bookingId} AND status = 'verified' AND is_archived = false), 0) >= ${bookingsTable.totalPrice}::numeric AND ${bookingsTable.status} = 'pending' AND ${bookingsTable.isArchived} = false THEN 'confirmed' ELSE ${bookingsTable.status} END`,
          updatedAt: new Date(),
        })
        .where(eq(bookingsTable.id, p.bookingId))
        .returning();
      if (booking) {
        await confirmPaidGroup(tx, booking);
        await enqueueChannelPaymentReceipt({ booking, payment: p }, tx);
        confirmedBooking = booking;
      }
    }
    return undefined;
  });
  if (blocked) return res.status(409).json({ error: blocked });

  if (!payment)
    return res
      .status(404)
      .json({ error: "Payment not found or already processed" });

  if (confirmedBooking) {
    setImmediate(() =>
      sendBookingReceipt(
        payment!.id,
        confirmedBooking!.id,
        Number(payment!.amount),
        payment!.reference ?? undefined,
        payment!.method,
        payment!.verifiedAt ?? undefined,
      ),
    );
  }

  // Notify the pilgrim about payment outcome
  if (payment.userId) {
    const amt = `₦${Number(payment.amount).toLocaleString()}`;
    if (status === "verified") {
      const isNowConfirmed =
        confirmedBooking &&
        Number(confirmedBooking.amountPaid) >=
          Number(confirmedBooking.totalPrice);
      const balance = confirmedBooking
        ? bookingBalanceNgn(confirmedBooking)
        : 0;
      setImmediate(() =>
        createNotification(
          payment!.userId!,
          "Payment Verified ✓",
          `Your payment of ${amt} has been verified. ${isNowConfirmed ? "Your booking is now confirmed!" : balance > 0 ? `Outstanding balance: ₦${balance.toLocaleString()}` : ""}`.trim(),
          "payment",
        ),
      );
    } else if (status === "rejected") {
      setImmediate(() =>
        createNotification(
          payment!.userId!,
          "Payment Rejected",
          `Your payment of ${amt} was not approved. Please contact support or try again.`,
          "payment",
        ),
      );
    }
  }

  // Log activity
  if (clerkUserId) {
    try {
      const actor = await db.query.profilesTable.findFirst({
        where: eq(profilesTable.clerkUserId, clerkUserId),
      });
      if (actor) {
        const pilgrimBooking =
          confirmedBooking ??
          (payment.bookingId
            ? await db.query.bookingsTable.findFirst({
                where: eq(bookingsTable.id, payment.bookingId),
              })
            : undefined);
        await db.insert(userActivityTable).values({
          id: randomUUID(),
          userId: actor.id,
          eventType:
            status === "verified" ? "payment_verified" : "payment_rejected",
          bookingId: payment.bookingId ?? undefined,
          metadata: {
            actorName: actor.fullName,
            actorRole: actor.role,
            amount: Number(payment.amount),
            reference: payment.reference,
            targetName: pilgrimBooking?.fullName,
            targetPhone: pilgrimBooking?.phone,
          },
        });
      }
    } catch (_) {
      /* non-blocking */
    }
  }

  return res.json(toPaymentResponse(payment));
});

// ── Reinstate rejected payment ────────────────────────────────────────────────
router.put("/payments/:id/reinstate", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const actorProfile = await getProfileByClerkId(clerkUserId);
  if (!actorProfile)
    return res.status(404).json({ error: "Profile not found" });
  if (!(await hasStaffGrant(actorProfile, "payments"))) {
    return res.status(403).json({ error: "Admin access required" });
  }

  const { reason } = req.body ?? {};

  let payment: typeof paymentsTable.$inferSelect | undefined;
  let blockedMessage: string | undefined;

  await db.transaction(async (tx) => {
    const candidate = await tx.query.paymentsTable.findFirst({
      where: and(
        eq(paymentsTable.id, req.params.id),
        eq(paymentsTable.status, "rejected"),
        eq(paymentsTable.isArchived, false),
        inArray(paymentsTable.method, ["bank_transfer", "cash", "ussd"]),
      ),
    });
    if (!candidate) return;
    if (candidate.bookingId) {
      const [booking] = await tx
        .select()
        .from(bookingsTable)
        .where(eq(bookingsTable.id, candidate.bookingId))
        .for("update");
      if (!booking || booking.isArchived || !["pending", "confirmed"].includes(booking.status)) {
        blockedMessage = "Cannot reinstate a payment on a cancelled or archived booking.";
        return;
      }
    }
    // Only allow reinstating non-archived rejected manual payments on active bookings
    const [p] = await tx
      .update(paymentsTable)
      .set({
        status: "pending",
        notes: reason ? `Reinstated: ${reason}` : "Reinstated by admin",
      })
      .where(
        and(
          eq(paymentsTable.id, req.params.id),
          eq(paymentsTable.status, "rejected"),
          eq(paymentsTable.isArchived, false),
          inArray(paymentsTable.method, ["bank_transfer", "cash", "ussd"]),
        ),
      )
      .returning();
    if (!p) return;
    payment = p;
  });

  if (blockedMessage) return res.status(409).json({ error: blockedMessage });

  if (!payment)
    return res
      .status(404)
      .json({ error: "Payment not found or not in rejected status" });

  // Notify the pilgrim
  if (payment.userId) {
    const amt = `₦${Number(payment.amount).toLocaleString()}`;
    setImmediate(() =>
      createNotification(
        payment!.userId!,
        "Payment Under Review",
        `Your previously rejected payment of ${amt} has been reinstated and is now pending review.`,
        "payment",
      ),
    );
  }

  // Log activity
  try {
    const pilgrimBooking = payment.bookingId
      ? await db.query.bookingsTable.findFirst({
          where: eq(bookingsTable.id, payment.bookingId),
        })
      : undefined;
    await db.insert(userActivityTable).values({
      id: randomUUID(),
      userId: actorProfile.id,
      eventType: "payment_reinstated",
      bookingId: payment.bookingId ?? undefined,
      metadata: {
        actorName: actorProfile.fullName,
        actorRole: actorProfile.role,
        amount: Number(payment.amount),
        reference: payment.reference,
        reason: reason || "No reason provided",
        targetName: pilgrimBooking?.fullName,
        targetPhone: pilgrimBooking?.phone,
      },
    });
  } catch (_) {
    /* non-blocking */
  }

  return res.json(toPaymentResponse(payment));
});

router.post("/payments/paystack/initialize", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(clerkUserId);
  if (profile?.accountStatus !== "active")
    return res.status(403).json({ error: "Account access is unavailable" });
  const { bookingId, email: bodyEmail } = req.body;
  const email = profile.email || bodyEmail;
  if (typeof bookingId !== "string" || typeof email !== "string" || !email)
    return res
      .status(400)
      .json({ error: "A booking and valid email are required" });

  try {
    const { secretKey, enabled } = await getPaystackKeys();
    const mode = paymentMode(secretKey);
    const allowNewCheckout = enabled && packageSalesModeAllowed(mode);
    const fingerprint = paystackKeyFingerprint(secretKey);
    function requireNewCheckout() {
      if (!allowNewCheckout) throw new OnlinePaymentError("Online package checkout is currently unavailable", 503);
    }
    const attempt = await db.transaction(async (tx) => {
      const [booking] = await tx
        .select()
        .from(bookingsTable)
        .where(eq(bookingsTable.id, bookingId))
        .for("update");
      if (!booking) throw new OnlinePaymentError("Booking not found", 404);
      const isStaff = (await hasStaffGrant(profile, "payments"));
      if (!isStaff && booking.userId !== profile.id) {
        const agent = await tx.query.agentsTable.findFirst({
          where: and(
            eq(agentsTable.userId, profile.id),
            eq(agentsTable.status, "active"),
          ),
        });
        if (!agent || agent.id !== booking.agentId)
          throw new OnlinePaymentError("Forbidden", 403);
      }
      if (await awaitingFlight(tx, booking)) throw new OnlinePaymentError("Contact support to confirm your flight before payment.", 409);
      if (!canPayPackage(booking))
        throw new OnlinePaymentError("This booking cannot accept payment");
      if (!await creditMatches(tx, booking)) throw new OnlinePaymentError(balanceReviewMessage, 409);
      const balance = packageBalanceKobo(booking);
      if (!Number.isSafeInteger(balance) || balance <= 0)
        throw new OnlinePaymentError("No outstanding balance on this booking");
      // Full balance only. Never initialize from a client-supplied amount or deposit.
      if (["amount", "amountKobo", "amountPaid", "deposit", "paymentAmount"].some(key => key in req.body))
        throw new OnlinePaymentError("Paystack requires the full outstanding balance. Omit custom amounts.", 400);
      const existing = await tx.query.paymentsTable.findMany({
        where: and(
          eq(paymentsTable.bookingId, bookingId),
          eq(paymentsTable.method, "paystack"),
          inArray(paymentsTable.status, ["pending", "rejected"]),
          isNotNull(paymentsTable.reference),
          isNull(paymentsTable.checkoutRetiredAt),
        ),
        limit: 2,
      });
      if (existing.length > 1)
        throw new OnlinePaymentError(
          "Earlier payment attempts need reconciliation. Contact support before paying again.",
        );
      const current = existing[0];
      if (current) {
        const samePayerAndAmount = current.userId === profile.id &&
          Math.round(Number(current.amount) * 100) === balance;
        if (current.isArchived)
          throw new OnlinePaymentError(
            "An earlier payment attempt needs reconciliation. Contact support before paying again.",
          );
        if (current.checkoutUrl && current.checkoutAccessCode) {
          return {
            payment: current,
            balance,
            samePayerAndAmount,
            bookingReference: booking.reference,
            pilgrimName: booking.fullName,
            ownerId: booking.userId,
            agentId: booking.agentId,
            action: "check_published" as const,
          };
        }
        if (!current.checkoutInitializedAt)
          return {
            payment: current,
            balance,
            samePayerAndAmount,
            bookingReference: booking.reference,
            pilgrimName: booking.fullName,
            action: "check_legacy" as const,
          };
        if (Date.now() - current.checkoutInitializedAt.getTime() < 45000)
          throw new OnlinePaymentError(
            "Payment is being prepared. Check the booking before trying again.",
          );
        const [payment] = await tx
          .update(paymentsTable)
          .set({ checkoutInitializedAt: new Date() })
          .where(eq(paymentsTable.id, current.id))
          .returning();
        return {
          payment,
          balance,
          samePayerAndAmount,
          bookingReference: booking.reference,
          pilgrimName: booking.fullName,
          action: "resume" as const,
        };
      }
      requireNewCheckout();
      const [payment] = await tx
        .insert(paymentsTable)
        .values({
          id: randomUUID(),
          bookingId,
          userId: profile.id,
          amount: (balance / 100).toFixed(2),
          method: "paystack",
          status: "pending",
          reference: "RDH-" + randomUUID(),
          checkoutInitializedAt: new Date(),
          checkoutMode: mode,
          checkoutKeyFingerprint: fingerprint,
        })
        .returning();
      return {
        payment,
        balance,
        samePayerAndAmount: true,
        bookingReference: booking.reference,
        pilgrimName: booking.fullName,
        action: "initialize" as const,
      };
    });

    const send = (payment: typeof paymentsTable.$inferSelect) =>
      res.status(201).json({
        payment: toPaymentResponse(payment),
        authorizationUrl: payment.checkoutUrl,
        accessCode: payment.checkoutAccessCode,
        reference: payment.reference,
      });
    let payment = attempt.payment;
    if (attempt.action !== "initialize") {
      const verificationKey = packageVerificationKey(payment, secretKey);
      const verificationMode = paymentMode(verificationKey);
      const gateway = await lookupPaystackTransaction(
        payment.reference!,
        verificationKey,
      );
      if (gateway?.status === "success") {
        const result = await settleOnlinePayment(payment, gateway, verificationMode);
        notifyOnlinePayment(result, payment.reference!);
        return res.json(packageSettlementResponse(result));
      }
      const previousTimeout = await getCachedPaystackSessionTimeout(verificationKey);
      const wasPublished = attempt.action === "check_published";
      const legacyAttempt = attempt.action === "check_legacy";
      const binding = packageBinding(payment, verificationMode);
      const canReplace = matchesExpiredPackageAttempt(
        gateway, binding, previousTimeout, payment.checkoutExpiresAt, payment.createdAt,
      );
      if (gateway && !canReplace && (!matchesPaystackBinding(gateway, binding) ||
          gateway.paid_at != null || gateway.paidAt != null))
        throw new OnlinePaymentError("This payment needs review. Please contact support before paying again.");
      if (wasPublished && !canReplace) {
        const startedAt = Date.parse(gateway?.created_at ?? gateway?.createdAt);
        const sessionActive = payment.checkoutExpiresAt
          ? payment.checkoutExpiresAt.getTime() > Date.now()
          : previousTimeout === 0 || startedAt + previousTimeout * 1000 > Date.now();
        if (attempt.samePayerAndAmount && gateway && sessionActive &&
            packageSalesModeAllowed(verificationMode) && ["abandoned", "failed"].includes(gateway.status)) {
          // The gateway lookup runs outside the lock. Recheck both records
          // before handing a previously published checkout back to the payer.
          const current = await db.transaction(async (tx) => {
            const [latest] = await tx.select().from(bookingsTable)
              .where(eq(bookingsTable.id, bookingId)).for("update");
            if (!latest || !canPayPackage(latest) || packageBalanceKobo(latest) !== attempt.balance ||
                latest.userId !== attempt.ownerId || latest.agentId !== attempt.agentId ||
                !await creditMatches(tx, latest)) return;
            return tx.query.paymentsTable.findFirst({
              where: and(eq(paymentsTable.id, payment.id), eq(paymentsTable.status, payment.status),
                eq(paymentsTable.bookingId, bookingId), eq(paymentsTable.userId, profile.id),
                eq(paymentsTable.amount, payment.amount), eq(paymentsTable.reference, payment.reference!),
                eq(paymentsTable.checkoutUrl, payment.checkoutUrl!),
                eq(paymentsTable.isArchived, false), isNull(paymentsTable.checkoutRetiredAt)),
            });
          });
          if (current) return send(current);
        }
        throw new OnlinePaymentError(
          "The previous payment may still be processing. Check this booking before trying again.",
        );
      }
      if (legacyAttempt && !canReplace)
        throw new OnlinePaymentError(
          "An earlier payment attempt needs reconciliation. Contact support before paying again.",
        );
      if (attempt.action === "resume" && gateway && !canReplace)
        throw new OnlinePaymentError(
          "The previous payment may still be processing. Check this booking before trying again.",
        );
      if (!gateway && payment.checkoutKeyFingerprint && payment.checkoutKeyFingerprint !== paystackKeyFingerprint(verificationKey))
        throw new OnlinePaymentError("The original Paystack account must be reconciled before paying again.");
      requireNewCheckout();
      if (gateway || !attempt.samePayerAndAmount || (payment.checkoutMode && payment.checkoutMode !== mode) ||
          (payment.checkoutKeyFingerprint && payment.checkoutKeyFingerprint !== fingerprint)) {
        // Keep the original reference available for reconciling late payments.
        const previous = payment;
        payment = await db.transaction(async (tx) => {
          const [booking] = await tx
            .select()
            .from(bookingsTable)
            .where(eq(bookingsTable.id, bookingId))
            .for("update");
          if (
            !booking ||
            !canPayPackage(booking) ||
            booking.userId !== attempt.ownerId || booking.agentId !== attempt.agentId ||
            !await creditMatches(tx, booking) ||
            packageBalanceKobo(booking) !== attempt.balance
          )
            throw new OnlinePaymentError(
              "The booking balance changed. Refresh the booking.",
            );
          const [retired] = await tx
            .update(paymentsTable)
            .set({ checkoutRetiredAt: new Date() })
            .where(
              and(
                eq(paymentsTable.id, previous.id),
                eq(paymentsTable.status, previous.status),
                eq(paymentsTable.isArchived, false),
                previous.checkoutUrl === null
                  ? isNull(paymentsTable.checkoutUrl)
                  : eq(paymentsTable.checkoutUrl, previous.checkoutUrl),
                isNull(paymentsTable.checkoutRetiredAt),
                previous.checkoutInitializedAt
                  ? eq(paymentsTable.checkoutInitializedAt, previous.checkoutInitializedAt)
                  : isNull(paymentsTable.checkoutInitializedAt),
              ),
            )
            .returning();
          if (!retired)
            throw new OnlinePaymentError(
              "The payment status changed. Refresh the booking.",
            );
          const [replacement] = await tx
            .insert(paymentsTable)
            .values({
              id: randomUUID(),
              bookingId,
              userId: profile.id,
              amount: (attempt.balance / 100).toFixed(2),
              method: "paystack",
              reference: "RDH-" + randomUUID(),
              status: "pending",
              checkoutInitializedAt: new Date(),
              checkoutMode: mode,
              checkoutKeyFingerprint: fingerprint,
            })
            .returning();
          return replacement;
        });
      }
    }

    const timeout = await getCachedPaystackSessionTimeout(secretKey);
    if (timeout === 0)
      throw new OnlinePaymentError("Online package checkout is unavailable until the payment session timeout is configured", 503);
    const origin = otaAppOrigin();
    const id = encodeURIComponent(bookingId);
    const returnPath = profile.role === "agent" ? `/agent/bookings?paidBookingId=${id}`
      : profile.role === "user" ? `/dashboard/bookings/${id}/pay`
      : `/admin/book-pilgrim?paidBookingId=${id}`;
    const upstream = await fetch(
      "https://api.paystack.co/transaction/initialize",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(20000),
        headers: {
          Authorization: "Bearer " + secretKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email,
          amount: Math.round(Number(payment.amount) * 100),
          currency: "NGN",
          reference: payment.reference,
          metadata: {
            bookingId,
            userId: profile.id,
            type: "package_booking",
            merchantName: "Raudah Travels & Tours",
            ...(payment.checkoutMode ? { packagePaymentId: payment.id } : {}),
            custom_fields: [
              {
                display_name: "Merchant",
                variable_name: "merchant_name",
                value: "Raudah Travels & Tours",
              },
              {
                display_name: "Booking Reference",
                variable_name: "booking_reference",
                value: attempt.bookingReference || bookingId,
              },
              ...(attempt.pilgrimName
                ? [
                    {
                      display_name: "Pilgrim",
                      variable_name: "pilgrim_name",
                      value: attempt.pilgrimName,
                    },
                  ]
                : []),
            ],
          },
          ...(origin ? { callback_url: origin + returnPath } : {}),
        }),
      },
    );
    const reply = (await upstream.json()) as any;
    const data = reply.data;
    if (
      !upstream.ok ||
      !reply.status ||
      data?.reference !== payment.reference ||
      !/^https:\/\/checkout\.paystack\.com\//.test(
        data.authorization_url || "",
      ) ||
      typeof data.access_code !== "string" ||
      !data.access_code
    )
      throw new OnlinePaymentError(
        "Payment service could not prepare checkout. Check your booking before retrying.",
        502,
      );
    const saved = await db.transaction(async (tx) => {
      const [booking] = await tx.select().from(bookingsTable)
        .where(eq(bookingsTable.id, bookingId)).for("update");
      if (!booking || !canPayPackage(booking) ||
          packageBalanceKobo(booking) !== Math.round(Number(payment.amount) * 100))
        return;
      const [ready] = await tx.update(paymentsTable)
        .set({
          checkoutUrl: data.authorization_url,
          checkoutAccessCode: data.access_code,
          checkoutExpiresAt: timeout ? new Date(Date.now() + timeout * 1000) : null,
        })
        .where(and(eq(paymentsTable.id, payment.id), eq(paymentsTable.status, "pending"),
          isNull(paymentsTable.checkoutRetiredAt), eq(paymentsTable.checkoutInitializedAt, payment.checkoutInitializedAt!)))
        .returning();
      return ready;
    });
    if (!saved)
      throw new OnlinePaymentError(
        "The payment status changed. Refresh the booking.",
      );
    return send(saved);
  } catch (error) {
    return res
      .status(error instanceof OnlinePaymentError ? error.status : 503)
      .json({
        error:
          error instanceof OnlinePaymentError
            ? error.message
            : "Payment preparation is temporarily unavailable",
      });
  }
});

class OnlinePaymentError extends Error {
  constructor(
    message: string,
    public status = 409,
  ) {
    super(message);
  }
}
function paymentMode(secret: string): "test" | "live" {
  const mode = packagePaystackMode(secret);
  if (mode !== "test" && mode !== "live") throw new OnlinePaymentError("Paystack is not configured", 503);
  return mode;
}
async function registeredOnlinePayment(reference: unknown) {
  if (!isPaystackReference(reference))
    throw new OnlinePaymentError("Invalid payment reference", 400);
  const matches = await db.query.paymentsTable.findMany({
    where: and(
      eq(paymentsTable.reference, reference),
      eq(paymentsTable.method, "paystack"),
    ),
    limit: 2,
  });
  if (matches.length > 1)
    throw new OnlinePaymentError(
      "Duplicate online payment references require operator reconciliation",
    );
  return matches[0];
}
async function canonicalOnlinePayment(reference: string, secret: string) {
  const result = await lookupPaystackTransaction(reference, secret);
  if (!result)
    throw new OnlinePaymentError(
      "Payment verification is temporarily unavailable",
      502,
    );
  return result;
}

function packageBinding(payment: typeof paymentsTable.$inferSelect, mode: string) {
  return {
    reference: payment.reference || "",
    amountKobo: Math.round(Number(payment.amount) * 100),
    mode, purpose: "package" as const, bookingId: payment.bookingId, userId: payment.userId,
    ...(payment.checkoutMode ? { packagePaymentId: payment.id } : {}),
  };
}
async function settleOnlinePayment(
  record: typeof paymentsTable.$inferSelect,
  gateway: any,
  mode: string,
) {
  return db.transaction(async (tx) => {
    // Initialization, cancellation and settlement share the booking lock order.
    await tx.execute(
      sql`SELECT id FROM bookings WHERE id = ${record.bookingId} FOR UPDATE`,
    );
    const [current] = await tx
      .select()
      .from(paymentsTable)
      .where(eq(paymentsTable.id, record.id))
      .for("update");
    if (
      !current ||
      current.method !== "paystack" ||
      !packageSalesModeAllowed(mode) ||
      (current.checkoutMode !== null && current.checkoutMode !== mode) ||
      !matchesPaystackProof(gateway, packageBinding(current, mode))
    )
      throw new OnlinePaymentError(
        "Payment does not match this package booking",
        402,
      );
    const { reference, bookingId, amountKobo } = packageBinding(current, mode);
    if (!await claimPaystackSettlement(tx, gateway.id, {
      mode, reference, bookingId, amountKobo, kind: "package", packagePaymentId: current.id,
    })) throw new OnlinePaymentError("Payment is already bound to another transaction or booking.");
    if (current.status === "verified")
      return {
        payment: current,
        booking: await tx.query.bookingsTable.findFirst({
          where: eq(bookingsTable.id, current.bookingId),
        }),
        changed: false,
      };
    if (current.status === "refunded")
      throw new OnlinePaymentError("This payment has already been refunded");
    // A successful provider transaction can settle a superseded/failed local attempt,
    // but only this immutable payment record and its original booking can be credited.
    const [payment] = await tx
      .update(paymentsTable)
      .set({ status: "verified", verifiedAt: new Date() })
      .where(eq(paymentsTable.id, current.id))
      .returning();
    const [booking] = await tx
      .update(bookingsTable)
      .set({
        amountPaid: sql`COALESCE((SELECT SUM(amount::numeric) FROM payments WHERE booking_id = ${current.bookingId} AND status = 'verified' AND is_archived = false), 0)`,
        status: sql`CASE WHEN COALESCE((SELECT SUM(amount::numeric) FROM payments WHERE booking_id = ${current.bookingId} AND status = 'verified' AND is_archived = false), 0) >= ${bookingsTable.totalPrice}::numeric AND ${bookingsTable.status} = 'pending' AND ${bookingsTable.isArchived} = false THEN 'confirmed' ELSE ${bookingsTable.status} END`,
        updatedAt: new Date(),
      })
      .where(eq(bookingsTable.id, current.bookingId))
      .returning();
    if (!booking)
      throw new OnlinePaymentError("Package booking not found", 404);
    await confirmPaidGroup(tx, booking);
    await enqueueChannelPaymentReceipt({ booking, payment }, tx);
    if (
      (payment.userId || booking.userId) &&
      (current.checkoutRetiredAt || booking.status === "cancelled" ||
        booking.isArchived ||
        payment.isArchived ||
        Number(booking.amountPaid) > Number(booking.totalPrice))
    ) {
      await tx.insert(userActivityTable).values({
        id: randomUUID(),
        userId: (payment.userId || booking.userId)!,
        bookingId: booking.id,
        eventType: "payment_reconciliation_required",
        metadata: {
          superseded: Boolean(current.checkoutRetiredAt),
          excess: Number(
            (
              Math.max(
                0,
                Math.round(Number(booking.amountPaid) * 100) -
                  Math.round(Number(booking.totalPrice) * 100),
              ) / 100
            ).toFixed(2),
          ),
          reference: payment.reference,
          bookingStatus: booking.status,
          amountPaid: booking.amountPaid,
        },
      });
    }
    return { payment, booking, changed: true };
  });
}
// Return the transaction and balance from the same locked settlement, including on retries.
function packageSettlementResponse(result: Awaited<ReturnType<typeof settleOnlinePayment>>) {
  const { payment, booking } = result;
  return {
    verified: true,
    reference: payment.reference,
    payment: toPaymentResponse(payment),
    bookingConfirmed: booking?.status === "confirmed" && !booking.isArchived,
    balance: booking ? {
      totalPrice: Number(booking.totalPrice),
      amountPaid: Number(booking.amountPaid),
      status: booking.status,
      archived: booking.isArchived || payment.isArchived,
    } : null,
  };
}

function notifyOnlinePayment(
  result: Awaited<ReturnType<typeof settleOnlinePayment>>,
  reference: string,
) {
  if (!result.changed || !result.booking) return;
  const booking = result.booking;
  const payment = result.payment;
  const needsReconciliation =
    booking.status === "cancelled" ||
    booking.isArchived ||
    payment.isArchived ||
    Number(booking.amountPaid) > Number(booking.totalPrice);

  if (needsReconciliation) {
    const refLabel = booking.reference || booking.id.slice(0, 8).toUpperCase();
    const amtLabel = `₦${Number(payment.amount).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;
    void (async () => {
      try {
        const profile = booking.userId
          ? await db.query.profilesTable.findFirst({ where: eq(profilesTable.id, booking.userId) })
          : null;
        const rawEmail = resolveNotificationEmail(booking,profile?.role==="user" && profile.accountStatus==="active"?profile:null);
        if (rawEmail && (!profile || profile.accountStatus==="active") && payment.checkoutMode!=="test") {
          await sendEmail({
            to: rawEmail,
            subject: `Payment Received — Reconciliation Required (${refLabel}) | Raudah Travels & Tours`,
            text: `As-salamu alaykum ${booking.fullName || profile?.fullName || "Pilgrim"}, we received your Paystack payment of ${amtLabel} (ref: ${reference}) for booking ${refLabel}, which is currently ${booking.status}. Our finance team has been alerted and will reinstate your booking or arrange a refund shortly.`,
            html: `<p>As-salamu alaykum ${escapeEmailText(booking.fullName || profile?.fullName || "Pilgrim")},</p><p>We received your Paystack payment of <strong>${escapeEmailText(amtLabel)}</strong> (Ref: <strong>${escapeEmailText(reference)}</strong>) for booking <strong>${escapeEmailText(refLabel)}</strong>, which is currently marked <strong>${escapeEmailText(booking.status)}</strong>.</p><p>Our finance team has been alerted automatically and will either reinstate your booking (subject to availability) or process a full refund promptly.</p>`,
          });
        }
        if (booking.userId && !(profile?.clerkUserId || "").startsWith("walkin-")) {
          await createNotification(
            booking.userId,
            "Payment Received — Support Reviewing",
            `We received ${amtLabel} for ${refLabel}, but the booking is ${booking.status}. Our team is reviewing to reinstate or refund.`,
            "payment",
          );
        }
        const admins = await db
          .select({ id: profilesTable.id })
          .from(profilesTable)
          .where(
            and(
              inArray(profilesTable.role, ["admin", "super_admin"]),
              eq(profilesTable.accountStatus, "active"),
            ),
          )
          .limit(20);
        const paymentStaff = await db
          .select({ id: profilesTable.id })
          .from(profilesTable)
          .innerJoin(
            staffPermissionsTable,
            eq(staffPermissionsTable.userId, profilesTable.id),
          )
          .where(
            and(
              eq(profilesTable.role, "staff"),
              eq(profilesTable.accountStatus, "active"),
              eq(staffPermissionsTable.permission, "payments"),
            ),
          )
          .limit(20);
        const alertRecipientIds = [
          ...new Set([
            ...admins.map((a) => a.id),
            ...paymentStaff.map((s) => s.id),
          ]),
        ];
        for (const recipientId of alertRecipientIds) {
          await createNotification(
            recipientId,
            "Urgent: Paystack Reconciliation Required",
            `Received ${amtLabel} (${reference}) on ${booking.status} booking ${refLabel}. Review to reinstate or refund.`,
            "payment",
          );
        }
      } catch (err) {
        logger.warn({ err, bookingId: booking.id }, "Reconciliation notification failed");
      }
    })();
  } else {
    void sendBookingReceipt(
      payment.id,
      booking.id,
      Number(payment.amount),
      reference,
      "paystack",
      payment.verifiedAt ?? undefined,
    );
  }
  if (payment.userId)
    void db
      .insert(userActivityTable)
      .values({
        id: randomUUID(),
        userId: payment.userId,
        eventType: "payment_success",
        bookingId: booking.id,
        metadata: { amount: Number(payment.amount), reference },
      })
      .catch(() => {});
}
// Caller has already scoped the record to the sender. Reuse the webhook's
// provider proof, row locks and idempotent notification path.
export async function verifyChannelPayment(id: string, reference: string | null) {
  const payment = await registeredOnlinePayment(reference);
  if (!payment || payment.id !== id || payment.isArchived || !payment.reference) return null;
  const key = packageVerificationKey(payment, (await getPaystackKeys()).secretKey);
  const mode = paymentMode(key);
  const gateway = await canonicalOnlinePayment(payment.reference, key);
  if (gateway.status !== "success") return null;
  const result = await settleOnlinePayment(payment, gateway, mode);
  notifyOnlinePayment(result, payment.reference);
  return result;
}
router.post("/payments/paystack/verify", async (req, res) => {
  try {
    const { userId } = getAuth(req);
    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    const profile = await getProfileByClerkId(userId);
    if (!profile) return res.status(403).json({ error: "Access denied" });
    const payment = await registeredOnlinePayment(req.body.reference);
    if (!payment)
      return res.status(404).json({ error: "Online payment record not found" });
    if (req.body.bookingId !== undefined && payment.bookingId !== req.body.bookingId)
      return res.status(404).json({ error: "Online payment record not found" });
    const isStaff = await hasStaffGrant(profile, "payments");
    if (!isStaff) {
      const booking = payment.bookingId
        ? await db.query.bookingsTable.findFirst({
            where: eq(bookingsTable.id, payment.bookingId),
          })
        : undefined;
      if (!booking) {
        if (payment.userId !== profile.id)
          return res.status(403).json({ error: "Forbidden" });
      } else if (booking.userId !== profile.id) {
        const agent = booking.agentId
          ? await db.query.agentsTable.findFirst({
              where: and(
                eq(agentsTable.userId, profile.id),
                eq(agentsTable.status, "active"),
              ),
            })
          : undefined;
        if (!agent || agent.id !== booking.agentId)
          return res.status(403).json({ error: "Forbidden" });
      }
    }
    const { secretKey } = await getPaystackKeys();
    const verificationKey = packageVerificationKey(payment, secretKey);
    const mode = paymentMode(verificationKey);
    const gateway = await canonicalOnlinePayment(payment.reference!, verificationKey);
    const result = await settleOnlinePayment(
      payment,
      gateway,
      mode,
    );
    notifyOnlinePayment(result, payment.reference!);
    return res.json(packageSettlementResponse(result));
  } catch (error) {
    return res
      .status(error instanceof OnlinePaymentError ? error.status : 503)
      .json({
        error:
          error instanceof OnlinePaymentError
            ? error.message
            : "Payment verification is temporarily unavailable",
      });
  }
});
router.post("/payments/paystack/webhook", async (req, res) => {
  if (req.body?.data?.metadata?.otaBookingId) {
    const { otaPaymentWebhook } = await import("./ota");
    return otaPaymentWebhook(req, res);
  }
  try {
    const raw = (req as any).rawBody as Buffer | undefined;
    const signature = req.get("x-paystack-signature") || "";
    if (!raw || raw.length > 131072 || !/^[a-f0-9]{128}$/i.test(signature))
      return res.status(401).json({ error: "Invalid signature" });
    const { secretKey } = await getPaystackKeys();
    const previous = process.env.PACKAGE_PAYSTACK_PREVIOUS_SECRET_KEY || "";
    if (!matchesPaystackSignature(raw, signature, secretKey) &&
        !matchesPaystackSignature(raw, signature, previous))
      return res.status(401).json({ error: "Invalid signature" });
    const event = JSON.parse(raw.toString("utf8"));
    if (event.event !== "charge.success") return res.json({ received: true });
    if (!isPaystackReference(event.data?.reference)) return res.status(400).json({ error: "Invalid payment reference" });
    const payment = await registeredOnlinePayment(event.data?.reference);
    if (!payment) return res.json({ received: true });
    const verificationKey = packageVerificationKey(payment, secretKey);
    const mode = paymentMode(verificationKey);
    const gateway = await canonicalOnlinePayment(payment.reference!, verificationKey);
    const result = await settleOnlinePayment(payment, gateway, mode);
    notifyOnlinePayment(result, payment.reference!);
    // Acknowledge only after durable, idempotent crediting. A failure is retried by Paystack.
    return res.json({ received: true });
  } catch (error) {
    logger.warn(
      "Paystack webhook could not settle a matching payment; gateway retry or operator review is required",
    );
    return res.status(503).json({ error: "Payment processing unavailable" });
  }
});

// ── Public Paystack return page for Telegram / WhatsApp channel checkouts ────
router.get("/payments/paystack/channel-return", async (req, res) => {
  const ref = String(req.query.reference || req.query.trxref || "").trim();
  type ChannelReturnOutcome = "confirmed" | "partial" | "reconciliation" | "refunded" | "failed" | "pending";
  let outcome: ChannelReturnOutcome = "pending";
  let bookingRef = "";
  let paidDisplay = "";
  let aiSessionId: string | null = null;
  const needsReconciliation = (
    bookingStatus: string | null,
    bookingArchived: boolean,
    paymentArchived: boolean,
    overpaid: boolean,
  ) => bookingStatus === "cancelled" || bookingArchived || paymentArchived || overpaid;
  if (isPaystackReference(ref)) {
    try {
      const payment = await registeredOnlinePayment(ref);
      if (payment) {
        let bookingStatus: string | null = null;
        let bookingArchived = false;
        let overpaid = false;
        let isPartial = false;
        if (payment.bookingId) {
          const existingBooking = await db.query.bookingsTable.findFirst({
            where: eq(bookingsTable.id, payment.bookingId),
            columns: {
              reference: true,
              aiSessionId: true,
              status: true,
              isArchived: true,
              totalPrice: true,
              amountPaid: true,
            },
          });
          bookingRef = existingBooking?.reference || "";
          aiSessionId = existingBooking?.aiSessionId || null;
          bookingStatus = existingBooking?.status ?? null;
          bookingArchived = Boolean(existingBooking?.isArchived);
          overpaid = Boolean(
            existingBooking &&
              Number(existingBooking.amountPaid) > Number(existingBooking.totalPrice),
          );
          isPartial = Boolean(
            existingBooking &&
              (existingBooking.status !== "confirmed" ||
                Number(existingBooking.amountPaid) < Number(existingBooking.totalPrice)),
          );
        }
        if (payment.status === "verified") {
          paidDisplay = `₦${Number(payment.amount).toLocaleString("en-NG")}`;
          outcome = needsReconciliation(
            bookingStatus,
            bookingArchived,
            Boolean(payment.isArchived),
            overpaid,
          )
            ? "reconciliation"
            : isPartial
              ? "partial"
              : "confirmed";
        } else if (payment.status === "refunded") {
          paidDisplay = `₦${Number(payment.amount).toLocaleString("en-NG")}`;
          outcome = "refunded";
        } else {
          const { secretKey } = await getPaystackKeys();
          const verificationKey = packageVerificationKey(payment, secretKey);
          const mode = paymentMode(verificationKey);
          const gateway = await canonicalOnlinePayment(payment.reference!, verificationKey);
          if (
            gateway.status === "failed" ||
            gateway.status === "abandoned" ||
            gateway.status === "reversed"
          ) {
            outcome = "failed";
          } else if (gateway.status === "success") {
            const result = await settleOnlinePayment(payment, gateway, mode);
            notifyOnlinePayment(result, payment.reference!);
            bookingRef = result.booking?.reference || bookingRef;
            aiSessionId = result.booking?.aiSessionId || aiSessionId;
            bookingStatus = result.booking?.status ?? bookingStatus;
            bookingArchived = result.booking ? Boolean(result.booking.isArchived) : bookingArchived;
            overpaid = result.booking
              ? Number(result.booking.amountPaid) > Number(result.booking.totalPrice)
              : overpaid;
            isPartial = result.booking
              ? result.booking.status !== "confirmed" ||
                Number(result.booking.amountPaid) < Number(result.booking.totalPrice)
              : isPartial;
            paidDisplay = `₦${Number(result.payment.amount).toLocaleString("en-NG")}`;
            if (result.payment.status === "verified") {
              outcome = needsReconciliation(
                bookingStatus,
                bookingArchived,
                Boolean(result.payment.isArchived),
                overpaid,
              )
                ? "reconciliation"
                : isPartial
                  ? "partial"
                  : "confirmed";
            }
          }
        }
      }
    } catch {
      // Webhook will still settle asynchronously if verification timed out
    }
  }
  let channel: "whatsapp" | "telegram" | null = null;
  if (aiSessionId) {
    try {
      const session = await db.query.aiRegistrationSessionsTable.findFirst({
        where: eq(aiRegistrationSessionsTable.id, aiSessionId),
        columns: { channel: true },
      });
      if (session?.channel === "whatsapp" || session?.channel === "telegram") {
        channel = session.channel;
      }
    } catch {
      // Fallback below
    }
  }
  const regConfig = await getRegistrationConfig().catch(() => null);
  const waDigits = regConfig ? getPublicWhatsAppDigits(regConfig).replace(/\D/g, "") : "";
  const tgUsername = regConfig ? getPublicTelegramUsername(regConfig).replace(/[^A-Za-z0-9_]/g, "") : "";
  let returnHref: string | null = null;
  let returnLabel = "";
  let btnBg = "#2D3199";
  if (channel === "whatsapp") {
    if (waDigits) {
      returnHref = `https://wa.me/${waDigits}`;
      returnLabel = "Return to WhatsApp";
      btnBg = "#16A34A";
    }
  } else if (channel === "telegram") {
    returnHref = `https://t.me/${tgUsername || "flyraudah_reg_bot"}`;
    returnLabel = "Return to Telegram";
    btnBg = "#2D3199";
  } else if (waDigits && !tgUsername) {
    returnHref = `https://wa.me/${waDigits}`;
    returnLabel = "Return to WhatsApp";
    btnBg = "#16A34A";
  } else if (tgUsername) {
    returnHref = `https://t.me/${tgUsername}`;
    returnLabel = "Return to Telegram";
    btnBg = "#2D3199";
  }

  const safeRef = ref.replace(/[<>&"']/g, "");
  const safeBookingRef = bookingRef.replace(/[<>&"']/g, "");
  const safePaid = paidDisplay.replace(/[<>&"']/g, "");
  const viewByOutcome: Record<
    ChannelReturnOutcome,
    {
      title: string;
      subtitle: string;
      icon: string;
      iconBg: string;
      iconColor: string;
      iconBorder: string;
      statusLabel: string;
      statusClass: string;
      amountLabel: string;
      amountClass: string;
    }
  > = {
    confirmed: {
      title: "Payment Confirmed",
      subtitle: `Your full payment${safePaid ? ` of ${safePaid}` : ""}${safeBookingRef ? ` for booking ${safeBookingRef}` : ""} has been verified! Your official receipt has been sent straight to your chat.`,
      icon: "✓",
      iconBg: "#ECFDF5",
      iconColor: "#059669",
      iconBorder: "#A7F3D0",
      statusLabel: "Confirmed & Paid",
      statusClass: "val-ok",
      amountLabel: "Amount Paid",
      amountClass: "val-ok",
    },
    partial: {
      title: "Payment Received — Balance Remaining",
      subtitle: `Your payment${safePaid ? ` of ${safePaid}` : ""}${safeBookingRef ? ` for booking ${safeBookingRef}` : ""} has been verified and credited, but a remaining balance is still due before your booking is confirmed. Return to your chat for updated payment details.`,
      icon: "◐",
      iconBg: "#EFF6FF",
      iconColor: "#2D3199",
      iconBorder: "#BFDBFE",
      statusLabel: "Partially Paid — Balance Remaining",
      statusClass: "val-warn",
      amountLabel: "Amount Paid",
      amountClass: "val-ok",
    },
    reconciliation: {
      title: "Payment Recorded — Reconciliation Needed",
      subtitle: `Your payment${safePaid ? ` of ${safePaid}` : ""}${safeBookingRef ? ` for booking ${safeBookingRef}` : ""} was recorded, but this booking or payment record requires review by our team before it can be confirmed. We have alerted support and will follow up in your chat.`,
      icon: "!",
      iconBg: "#FFFBEB",
      iconColor: "#D97706",
      iconBorder: "#FDE68A",
      statusLabel: "Reconciliation Needed",
      statusClass: "val-warn",
      amountLabel: "Amount Recorded",
      amountClass: "val-warn",
    },
    refunded: {
      title: "Payment Refunded",
      subtitle: `Your payment${safePaid ? ` of ${safePaid}` : ""}${safeBookingRef ? ` for booking ${safeBookingRef}` : ""} has been refunded. Please return to your chat if you need assistance with a new booking or payment.`,
      icon: "↩",
      iconBg: "#F1F5F9",
      iconColor: "#475569",
      iconBorder: "#CBD5E1",
      statusLabel: "Refunded",
      statusClass: "val-warn",
      amountLabel: "Amount Refunded",
      amountClass: "",
    },
    failed: {
      title: "Payment Not Completed",
      subtitle: `Your Paystack checkout${safeBookingRef ? ` for booking ${safeBookingRef}` : ""} was not completed or could not be processed. No charge was applied to your booking. Please return to your chat to try again.`,
      icon: "✕",
      iconBg: "#FEF2F2",
      iconColor: "#DC2626",
      iconBorder: "#FECACA",
      statusLabel: "Not Completed",
      statusClass: "val-err",
      amountLabel: "Amount",
      amountClass: "",
    },
    pending: {
      title: "Payment Received",
      subtitle: "Thank you! We are confirming your payment with Paystack and will send your official receipt directly to your chat shortly.",
      icon: "⏳",
      iconBg: "#EFF6FF",
      iconColor: "#2D3199",
      iconBorder: "#BFDBFE",
      statusLabel: "Verifying with Paystack",
      statusClass: "",
      amountLabel: "Amount",
      amountClass: "",
    },
  };
  const view = viewByOutcome[outcome];
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  );
  return res.status(200).send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${view.title} — Raudah Travels</title>
  <style>
    *{box-sizing:border-box;}
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:linear-gradient(160deg,#F5F7FF 0%,#EEF2FF 100%);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#0F172A;padding:20px;}
    .card{max-width:440px;width:100%;background:#fff;border:1px solid #DCE3F0;border-radius:24px;padding:32px 26px;text-align:center;box-shadow:0 18px 42px rgba(28,33,114,.09);}
    .brand{display:inline-block;font-size:11px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:#2D3199;background:#EEF0FF;border:1px solid #C7CCF5;padding:5px 12px;border-radius:999px;margin-bottom:18px;}
    .icon{width:64px;height:64px;border-radius:20px;margin:0 auto 16px;display:flex;align-items:center;justify-content:center;background:${view.iconBg};color:${view.iconColor};font-size:32px;font-weight:800;border:1px solid ${view.iconBorder};}
    h1{margin:0 0 8px;font-size:23px;font-weight:800;letter-spacing:-.02em;}
    p{margin:0 0 20px;font-size:14px;line-height:1.58;color:#475569;}
    .summary{text-align:left;background:#F8FAFC;border:1px solid #E2E8F0;border-radius:14px;padding:12px 14px;margin-bottom:22px;}
    .row{display:flex;justify-content:space-between;gap:12px;padding:6px 0;font-size:12.5px;border-bottom:1px solid #EDF2F7;}
    .row:last-child{border-bottom:none;}
    .label{color:#64748B;font-weight:600;}
    .val{color:#0F172A;font-weight:700;text-align:right;word-break:break-all;}
    .val-ok{color:#059669;}
    .val-warn{color:#D97706;}
    .val-err{color:#DC2626;}
    .btn{display:block;width:100%;background:${btnBg};color:#fff;text-decoration:none;font-weight:700;font-size:14.5px;padding:13px 24px;border-radius:14px;box-shadow:0 6px 16px rgba(15,23,42,.12);}
    .foot{margin-top:14px;font-size:11.5px;color:#94A3B8;}
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">FlyRaudah · Secured by Paystack</div>
    <div class="icon">${view.icon}</div>
    <h1>${view.title}</h1>
    <p>${view.subtitle}</p>
    ${(safeBookingRef || safePaid || safeRef) ? `<div class="summary">
      ${safeBookingRef ? `<div class="row"><span class="label">Booking Ref</span><span class="val">${safeBookingRef}</span></div>` : ""}
      ${safePaid ? `<div class="row"><span class="label">${view.amountLabel}</span><span class="val ${view.amountClass}">${safePaid}</span></div>` : ""}
      ${safeRef ? `<div class="row"><span class="label">Paystack Ref</span><span class="val">${safeRef}</span></div>` : ""}
      <div class="row"><span class="label">Status</span><span class="val ${view.statusClass}">${view.statusLabel}</span></div>
    </div>` : ""}
    ${returnHref ? `<a class="btn" href="${returnHref}">${returnLabel}</a>` : ""}
    <div class="foot">Raudah Travels &amp; Tours · You can safely close this tab after returning to chat.</div>
  </div>
</body>
</html>`);
});

router.get("/payments/wallet/approvals", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  const { userId } = getAuth(req);
  const actor = userId && await activeBookingProfile(userId);
  if (!actor) return res.sendStatus(401);
  try {
    const items = await listWalletApprovalsForActor({ id: actor.id, role: actor.role });
    return res.json({ items });
  } catch (error) {
    if (error instanceof WalletApprovalError) return res.sendStatus(error.status);
    return res.status(503).json({ error: "Could not load wallet approvals." });
  }
});

router.post("/payments/wallet/approvals", async (req, res) => {
  const { userId } = getAuth(req);
  const actor = userId && await activeBookingProfile(userId);
  if (!actor || actor.role !== "agent") return res.sendStatus(403);
  const { bookingId, snapshot, minutes, revokeId } = req.body ?? {};
  if (typeof bookingId !== "string" || (revokeId !== undefined
    ? typeof revokeId !== "string" || !revokeId
    : ![15, 60, 360, 1440].includes(minutes) || typeof snapshot !== "string"))
    return res.status(400).json({ error: "Select a booking and a valid approval duration." });
  try {
    if (revokeId) {
      const result = await revokeWalletBooking({
        bookingId,
        actorProfileId: actor.id,
        revokeId,
      });
      return res.json(result);
    }
    const saved = await approveWalletBooking({
      bookingId,
      actorProfileId: actor.id,
      snapshot,
      minutes,
    });
    return res.json({ id: saved.id, expiresAt: saved.expiresAt });
  } catch (error) {
    if (error instanceof WalletApprovalError) return res.status(error.status).json({ error: error.message });
    return res.status(503).json({ error: "Could not update approval. Refresh your wallet." });
  }
});

// ── Admin: Record top-up payment for a booking ────────────────────────────────

router.post("/payments/admin-record", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const actorProfile = await getProfileByClerkId(clerkUserId);
  if (!actorProfile)
    return res.status(404).json({ error: "Profile not found" });
  const isAdmin = (await hasStaffGrant(actorProfile, "payments"));

  // Also allow agents — they'll be verified against their booking below
  let actorAgent: typeof agentsTable.$inferSelect | null = null;
  if (!isAdmin) {
    actorAgent =
      (await db.query.agentsTable.findFirst({
        where: eq(agentsTable.userId, actorProfile.id),
      })) ?? null;
    if (!actorAgent || actorAgent.status !== "active") {
      return res
        .status(403)
        .json({ error: "Admin or active agent access required" });
    }
  }

  const { bookingId, amount, checkoutId, idempotencyKey } = req.body;
  const delegated = req.body.method === "approved_wallet";
  if (delegated && (!isAdmin || !await hasStaffGrant(actorProfile, "register_pilgrim")))
    return res.status(403).json({ error: "Registration and payment access required." });
  const method = delegated ? "wallet" : req.body.method;
  const { reference, proofUrl, notes, markVerified } = delegated ? { markVerified: true } : req.body;
  if (!bookingId || !amount || !method)
    return res
      .status(400)
      .json({ error: "bookingId, amount, method required" });

  const ALLOWED_METHODS = [
    "bank_transfer",
    "cash",
    "ussd",
    ...(actorAgent || delegated ? ["wallet"] : []),
  ];
  if (!ALLOWED_METHODS.includes(method)) {
    return res.status(400).json({
      error: `Invalid payment method. Must be one of: ${ALLOWED_METHODS.join(", ")}`,
    });
  }

  // Validate proof size: R2 URLs are short paths, but legacy base64 could be huge
  if (
    proofUrl &&
    typeof proofUrl === "string" &&
    proofUrl.startsWith("data:") &&
    proofUrl.length > 300_000
  ) {
    return res.status(400).json({
      error:
        "Payment proof file is too large. Please upload via the file uploader.",
    });
  }

  const parsedAmount = parseFloat(String(amount));
  if (
    !Number.isFinite(parsedAmount) ||
    parsedAmount <= 0 ||
    !/^\d+(\.\d{1,2})?$/.test(String(amount).trim())
  ) {
    return res.status(400).json({ error: "Amount must be a positive number" });
  }

  let payment: typeof paymentsTable.$inferSelect | undefined;
  let updatedBooking: typeof bookingsTable.$inferSelect | undefined;
  let replayed = false;
  let booking: typeof bookingsTable.$inferSelect;
  let outstandingBalance = 0;
  let shouldVerify = isAdmin ? !!markVerified : false;

  if (delegated) {
    shouldVerify = true;
    try {
      const charged = await chargeApprovedWalletBooking({
        bookingId,
        staffProfileId: actorProfile.id,
        staffRole: actorProfile.role,
        approvalId: checkoutId,
        amount: parsedAmount,
      });
      payment = charged.payment;
      updatedBooking = charged.booking;
      booking = charged.booking;
      replayed = charged.replayed;
      outstandingBalance = bookingBalanceNgn(booking);
    } catch (error) {
      if (error instanceof WalletApprovalError) {
        return res.status(error.status).json({ error: error.message });
      }
      logger.warn("Approved wallet payment transaction failed; no credit was committed");
      return res.status(503).json({
        error: "Payment could not be recorded. Refresh before trying again.",
      });
    }
  } else {
    const foundBooking = await db.query.bookingsTable.findFirst({
      where: eq(bookingsTable.id, bookingId),
    });
    if (!foundBooking) return res.status(404).json({ error: "Booking not found" });
    booking = foundBooking;

    // Agent ownership check: agents can only record payments for their own bookings
    if (actorAgent && booking.agentId !== actorAgent.id) {
      return res.status(403).json({
        error: "You can only record payments for your own client bookings",
      });
    }

    const isWalletPayment = method === "wallet" && !!actorAgent;
    shouldVerify = isAdmin ? !!markVerified : isWalletPayment;
    const UUID_REGEX = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    if (
      isWalletPayment &&
      (typeof checkoutId !== "string" || !UUID_REGEX.test(checkoutId))
    )
      return res.status(400).json({ error: "A payment checkout is required for wallet payments" });
    if (!isWalletPayment && typeof reference === "string" && /^WALLET-/i.test(reference.trim()))
      return res.status(400).json({ error: "That reference is reserved for wallet payments" });

    let manualIdempotencyId: string | undefined;
    if (!isWalletPayment && idempotencyKey !== undefined && idempotencyKey !== null && idempotencyKey !== "") {
      if (typeof idempotencyKey !== "string" || !UUID_REGEX.test(idempotencyKey.trim())) {
        return res.status(400).json({ error: "Invalid idempotencyKey (UUID required)" });
      }
      const hex = createHash("sha256")
        .update(JSON.stringify(["manual-admin-record", bookingId, idempotencyKey.trim().toLowerCase()]))
        .digest("hex");
      manualIdempotencyId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
    }

    const walletReference = isWalletPayment
      ? "WALLET-" +
        createHash("sha256")
          .update(JSON.stringify([actorAgent!.id, bookingId, checkoutId.toLowerCase()]))
          .digest("hex")
      : undefined;
    outstandingBalance = bookingBalanceNgn(booking);

    // Pre-probe expired Paystack checkouts OUTSIDE the booking lock transaction.
    const preProbed = shouldVerify
      ? await probeExpiredPackageCheckouts([bookingId])
      : undefined;

    try {
      await db.transaction(async (tx) => {
        // Serialize the outstanding-balance check with every other payment credit.
        const [lockedBooking] = await tx
          .select()
          .from(bookingsTable)
          .where(eq(bookingsTable.id, bookingId))
          .for("update");
        if (walletReference && lockedBooking && lockedBooking.agentId === actorAgent?.id) {
          const saved = await tx.query.paymentsTable.findFirst({
            where: and(
              eq(paymentsTable.bookingId, bookingId),
              eq(paymentsTable.reference, walletReference),
              eq(paymentsTable.method, "wallet"),
            ),
          });
          if (saved) {
            if (Number(saved.amount) !== parsedAmount)
              throw new OnlinePaymentError(
                "This wallet checkout was already used for a different amount.",
                409,
              );
            payment = saved;
            updatedBooking = lockedBooking;
            replayed = true;
            return;
          }
        }
        if (manualIdempotencyId && lockedBooking) {
          const saved = await tx.query.paymentsTable.findFirst({
            where: and(
              eq(paymentsTable.id, manualIdempotencyId),
              eq(paymentsTable.bookingId, bookingId),
            ),
          });
          if (saved) {
            if (Number(saved.amount) !== parsedAmount || saved.method !== method) {
              throw new OnlinePaymentError(
                "This idempotencyKey was already used for a different payment.",
                409,
              );
            }
            payment = saved;
            updatedBooking = lockedBooking;
            replayed = true;
            return;
          }
        }
        if (
          !lockedBooking ||
          !canPayPackage(lockedBooking, { allowExpiredPendingHold: isAdmin }) ||
          Math.round(parsedAmount * 100) > packageBalanceKobo(lockedBooking)
        ) {
          throw new OnlinePaymentError(
            "The outstanding balance changed. Refresh before paying.",
          );
        }
        if (actorAgent && lockedBooking.agentId !== actorAgent.id)
          throw new OnlinePaymentError(
            "You can only record payments for your own client bookings",
            403,
          );
        if (!await creditMatches(tx, lockedBooking)) throw new OnlinePaymentError(balanceReviewMessage, 409);
        if (shouldVerify && await duplicateTransfer(tx, method, reference))
          throw new OnlinePaymentError(duplicateMessage, 409);
        if (shouldVerify && !(await retireExpiredPackageCheckouts(tx, [bookingId], undefined, preProbed)))
          throw new OnlinePaymentError(
            "Resolve the open Paystack payment before recording another credit.",
          );

        let walletBalanceAfter: number | null = null;
        // For wallet payments, lock the wallet row to prevent race conditions
        if (isWalletPayment && actorAgent) {
          const [active] = await tx
            .select({ id: agentsTable.id })
            .from(agentsTable)
            .innerJoin(profilesTable, eq(profilesTable.id, agentsTable.userId))
            .where(
              and(
                eq(agentsTable.id, actorAgent.id),
                eq(agentsTable.userId, actorAgent.userId),
                eq(agentsTable.status, "active"),
                eq(profilesTable.accountStatus, "active"),
              ),
            )
            .for("share");
          if (!active) throw new OnlinePaymentError("Agent unavailable.", 403);
          const lockResult = await tx.execute(
            sql`SELECT * FROM agent_wallets WHERE agent_id = ${actorAgent.id} FOR UPDATE`,
          );
          const walletRow =
            (lockResult as any).rows?.[0] ??
            (Array.isArray(lockResult) ? lockResult[0] : null);
          if (!walletRow) throw new OnlinePaymentError("Wallet not found");
          const currentBalance = Number((walletRow as any).balance);
          if (Math.round(currentBalance * 100) < Math.round(parsedAmount * 100))
            throw new OnlinePaymentError("Insufficient wallet balance");

          // Debit wallet
          const [debitedWallet] = await tx
            .update(agentWalletsTable)
            .set({
              balance: sql`balance - ${parsedAmount}`,
              updatedAt: new Date(),
            })
            .where(eq(agentWalletsTable.agentId, actorAgent.id))
            .returning({ balance: agentWalletsTable.balance });
          walletBalanceAfter = debitedWallet
            ? Number(debitedWallet.balance)
            : Math.max(0, Math.round((currentBalance - parsedAmount) * 100) / 100);

          // Record wallet transaction
          await tx.insert(walletTransactionsTable).values({
            id: randomUUID(),
            agentId: actorAgent.id,
            amount: String(-parsedAmount),
            type: "booking_payment",
            reference: walletReference!,
            description: `Top-up payment for ${lockedBooking.fullName || "Client"} — Ref: ${lockedBooking.reference}`,
          });

          // Revoke any open staff wallet_approvals now that the agent paid directly
          await tx
            .update(walletApprovalsTable)
            .set({ revokedAt: sql`clock_timestamp()` })
            .where(
              and(
                eq(walletApprovalsTable.bookingId, bookingId),
                isNull(walletApprovalsTable.revokedAt),
                isNull(walletApprovalsTable.spentAt),
              ),
            );
        }

        const newPaymentId = manualIdempotencyId ?? randomUUID();
        const [p] = await tx
          .insert(paymentsTable)
          .values({
            id: newPaymentId,
            bookingId,
            userId: booking.userId,
            amount: String(parsedAmount),
            method,
            status: shouldVerify ? "verified" : "pending",
            reference:
              walletReference || reference || `TOPUP-${newPaymentId.slice(0, 8).toUpperCase()}`,
            proofUrl: proofUrl || null,
            notes:
              notes ||
              (isWalletPayment
                ? `Wallet top-up by agent (${actorAgent!.businessName})`
                : "Top-up payment recorded by admin"),
            verifiedBy: shouldVerify ? actorProfile.id : null,
            verifiedAt: shouldVerify ? new Date() : null,
          })
          .returning();
        payment = p;

        if (shouldVerify) {
          const existingCustomData =
            lockedBooking.customData &&
            typeof lockedBooking.customData === "object" &&
            !Array.isArray(lockedBooking.customData)
              ? (lockedBooking.customData as Record<string, unknown>)
              : {};
          // BUG FIX: Recalculate amountPaid from SUM of verified payments (idempotent).
          const [b] = await tx
            .update(bookingsTable)
            .set({
              ...(isWalletPayment && actorAgent && requestedWallet(lockedBooking)
                ? { customData: { ...existingCustomData, walletRequested: false } }
                : {}),
              amountPaid: sql`COALESCE((SELECT SUM(amount::numeric) FROM payments WHERE booking_id = ${bookingId} AND status = 'verified' AND is_archived = false), 0)`,
              status: sql`CASE WHEN COALESCE((SELECT SUM(amount::numeric) FROM payments WHERE booking_id = ${bookingId} AND status = 'verified' AND is_archived = false), 0) >= ${bookingsTable.totalPrice}::numeric AND ${bookingsTable.status} = 'pending' AND ${bookingsTable.isArchived} = false THEN 'confirmed' ELSE ${bookingsTable.status} END`,
              updatedAt: new Date(),
            })
            .where(eq(bookingsTable.id, bookingId))
            .returning();
          if (b) {
            updatedBooking = b;
            await confirmPaidGroup(tx, b);
            const extraRecipients =
              isWalletPayment && actorAgent
                ? (await getLinkedChannelsForProfile(actorAgent.userId, tx)).map((l) => ({
                    ...l,
                    roleTag: "agent" as const,
                  }))
                : undefined;
            await enqueueChannelPaymentReceipt(
              {
                booking: b,
                payment: p,
                walletBalanceAfter,
                extraRecipients,
              },
              tx,
            );
          }
        }
      });
    } catch (error) {
      if (error instanceof OnlinePaymentError)
        return res.status(error.status).json({ error: error.message });
      logger.warn("Manual payment transaction failed; no credit was committed");
      return res.status(503).json({
        error: "Payment could not be recorded. Refresh before trying again.",
      });
    }
  }

  // Notifications
  if (!replayed && payment && booking.userId) {
    const amt = `₦${parsedAmount.toLocaleString()}`;
    const isNowConfirmed =
      updatedBooking &&
      Number(updatedBooking.amountPaid) >= Number(updatedBooking.totalPrice);
    const balance = updatedBooking
      ? bookingBalanceNgn(updatedBooking)
      : Number((Math.max(0, Math.round((outstandingBalance - parsedAmount) * 100)) / 100).toFixed(2));
    if (shouldVerify) {
      setImmediate(() =>
        createNotification(
          booking.userId!,
          "Payment Recorded & Verified ✓",
          `A payment of ${amt} has been recorded and verified. ${isNowConfirmed ? "Your booking is now confirmed!" : balance > 0 ? `Outstanding balance: ₦${balance.toLocaleString()}` : ""}`.trim(),
          "payment",
        ),
      );
    } else {
      setImmediate(() =>
        createNotification(
          booking.userId!,
          "Payment Recorded",
          `A payment of ${amt} has been recorded and is pending verification.`,
          "payment",
        ),
      );
    }
  }

  // Send receipt if verified & confirmed
  if (!replayed && updatedBooking && payment) {
    setImmediate(() =>
      sendBookingReceipt(
        payment!.id,
        updatedBooking!.id,
        parsedAmount,
        payment!.reference ?? undefined,
        method,
        payment!.verifiedAt ?? undefined,
      ),
    );
  }

  // A repeated checkout must not send a second notification or duplicate the audit event.
  if (!replayed) try {
    // Look up agent info if this is an agent-linked booking
    let agentBusinessName: string | null = null;
    let agentRecord: { userId: string; businessName: string } | null = null;
    if (booking.agentId) {
      const agent = await db.query.agentsTable.findFirst({
        where: eq(agentsTable.id, booking.agentId),
      });
      if (agent) {
        agentBusinessName = agent.businessName;
        agentRecord = agent;
      }
    }

    await db.insert(userActivityTable).values({
      id: randomUUID(),
      userId: actorProfile.id,
      eventType: shouldVerify ? "payment_verified" : "payment_recorded",
      bookingId,
      metadata: {
        actorName: actorProfile.fullName,
        actorRole: actorProfile.role,
        amount: parsedAmount,
        reference: payment?.reference,
        targetName: booking.fullName,
        targetPhone: booking.phone,
        isAgentPilgrim: !!booking.agentId,
        agentId: booking.agentId || null,
        agentBusinessName,
      },
    });

    // Enhancement 4: Notify the agent when admin adds payment to their pilgrim
    if (isAdmin && booking.agentId && agentRecord?.userId) {
      const amt = `₦${parsedAmount.toLocaleString()}`;
      const statusText = markVerified
        ? "recorded and verified"
        : "recorded (pending verification)";
      setImmediate(() =>
        createNotification(
          agentRecord!.userId,
          "Payment Added to Your Client",
          `A payment of ${amt} has been ${statusText} for your client ${booking.fullName || "—"} (Ref: ${booking.reference}).`,
          "payment",
        ),
      );
    }
  } catch (_) {
    /* non-blocking */
  }

  return res.status(201).json({
    payment: payment ? toPaymentResponse(payment) : null,
    booking: updatedBooking
      ? {
          id: updatedBooking.id,
          status: updatedBooking.status,
          totalPrice: Number(updatedBooking.totalPrice),
          amountPaid: Number(updatedBooking.amountPaid),
          balance: bookingBalanceNgn(updatedBooking),
        }
      : null,
  });
});

// ── Payment history for a booking ─────────────────────────────────────────────

router.get("/payments/booking/:bookingId", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await getProfileByClerkId(clerkUserId);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const { bookingId } = req.params;
  const booking = await db.query.bookingsTable.findFirst({
    where: eq(bookingsTable.id, bookingId),
  });
  if (!booking) return res.status(404).json({ error: "Booking not found" });

  // Allow admin/staff, booking owner, or booking's active agent
  const isAdmin = (await hasStaffGrant(profile, "payments"));
  const isOwner = booking.userId === profile.id;
  let isAgent = false;
  if (booking.agentId) {
    const agent = await db.query.agentsTable.findFirst({
      where: and(
        eq(agentsTable.userId, profile.id),
        eq(agentsTable.status, "active"),
      ),
    });
    isAgent = agent?.id === booking.agentId;
  }
  if (!isAdmin && !isOwner && !isAgent)
    return res.status(403).json({ error: "Forbidden" });

  const payments = await db
    .select()
    .from(paymentsTable)
    .where(
      and(
        eq(paymentsTable.bookingId, bookingId),
        eq(paymentsTable.isArchived, false),
      ),
    )
    .orderBy(desc(paymentsTable.createdAt));

  return res.json({
    payments: payments.map((p) => ({
      id: p.id,
      amount: Number(p.amount),
      method: p.method,
      status: p.status,
      reference: p.reference,
      proofUrl: p.proofUrl,
      notes: p.notes,
      createdAt: p.createdAt,
      verifiedAt: p.verifiedAt,
    })),
    booking: {
      id: booking.id,
      reference: booking.reference,
      fullName: booking.fullName,
      totalPrice: Number(booking.totalPrice),
      amountPaid: Number(booking.amountPaid),
      balance: bookingBalanceNgn(booking),
      status: booking.status,
    },
  });
});

router.put("/payments/:id/archive", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const actorProfile = await getProfileByClerkId(clerkUserId);
  if (!actorProfile)
    return res.status(404).json({ error: "Profile not found" });
  const isAdmin = (await hasStaffGrant(actorProfile, "payments"));
  if (!isAdmin) return res.status(403).json({ error: "Admin access required" });

  const { archiveReason } = req.body;

  const candidateArchive = await db.query.paymentsTable.findFirst({
    where: eq(paymentsTable.id, req.params.id),
    columns: { bookingId: true, method: true, status: true },
  });
  const preProbedArchive =
    candidateArchive &&
    (candidateArchive.method === "paystack" || candidateArchive.status === "verified")
      ? await probeExpiredPackageCheckouts([candidateArchive.bookingId])
      : undefined;

  let updatedPayment: typeof paymentsTable.$inferSelect | undefined;
  let paymentBlocked = false;

  await db.transaction(async (tx) => {
    const record = await tx.query.paymentsTable.findFirst({ where: eq(paymentsTable.id, req.params.id) });
    if (!record) return;
    const [lockedBooking] = await tx
      .select()
      .from(bookingsTable)
      .where(eq(bookingsTable.id, record.bookingId))
      .for("update");
    const current = await tx.query.paymentsTable.findFirst({ where: eq(paymentsTable.id, record.id) });
    if (!current) return;
    if (current.method === "wallet" && current.status === "verified") {
      paymentBlocked = true;
      return;
    }
    if (current.method === "paystack" &&
        (current.status === "verified" || !await retireExpiredPackageCheckouts(tx, [current.bookingId], undefined, preProbedArchive))) {
      paymentBlocked = true;
      return;
    }
    if (current.status === "verified" && !await retireExpiredPackageCheckouts(tx, [current.bookingId], undefined, preProbedArchive)) {
      paymentBlocked = true;
      return;
    }
    const [payment] = await tx
      .update(paymentsTable)
      .set({ isArchived: true, archivedWithBooking: false, archiveReason: archiveReason || null })
      .where(eq(paymentsTable.id, req.params.id))
      .returning();

    if (!payment) return;
    updatedPayment = payment;

    // BUG FIX: Recalculate amountPaid from SUM of non-archived verified payments (idempotent).
    if (payment.status === "verified" && payment.bookingId && lockedBooking) {
      const [sumRow] = await tx
        .select({
          paid: sql<string>`COALESCE(SUM(${paymentsTable.amount}::numeric), 0)`,
        })
        .from(paymentsTable)
        .where(
          and(
            eq(paymentsTable.bookingId, payment.bookingId),
            eq(paymentsTable.status, "verified"),
            eq(paymentsTable.isArchived, false),
          ),
        );
      const remainingPaidKobo = Math.round(Number(sumRow?.paid ?? 0) * 100);
      const totalPriceKobo = Math.round(Number(lockedBooking.totalPrice) * 100);
      const keepExistingStatus =
        lockedBooking.status === "cancelled" ||
        lockedBooking.status === "completed" ||
        lockedBooking.isArchived;
      const nextStatus: typeof lockedBooking.status = keepExistingStatus
        ? lockedBooking.status
        : remainingPaidKobo >= totalPriceKobo
          ? "confirmed"
          : "pending";
      const now = new Date();
      const shouldRefreshHold =
        nextStatus === "pending" &&
        !lockedBooking.isArchived &&
        lockedBooking.capacityHoldExpiresAt !== null &&
        lockedBooking.capacityHoldExpiresAt.getTime() <= now.getTime();
      const refreshedCustomData = (() => {
        if (!shouldRefreshHold) return undefined;
        const base =
          lockedBooking.customData &&
          typeof lockedBooking.customData === "object" &&
          !Array.isArray(lockedBooking.customData)
            ? { ...(lockedBooking.customData as Record<string, unknown>) }
            : null;
        if (!base) return undefined;
        delete base.unpaidReminderSentAt;
        delete base.autoCancelledAt;
        delete base.cancelReason;
        return base;
      })();

      await tx
        .update(bookingsTable)
        .set({
          amountPaid: sumRow?.paid ?? "0",
          status: nextStatus,
          ...(shouldRefreshHold
            ? { capacityHoldExpiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000) }
            : {}),
          ...(refreshedCustomData !== undefined ? { customData: refreshedCustomData } : {}),
          updatedAt: now,
        })
        .where(eq(bookingsTable.id, payment.bookingId));

      if (
        !lockedBooking.parentBookingId &&
        nextStatus === "pending" &&
        remainingPaidKobo < totalPriceKobo
      ) {
        await tx
          .update(bookingsTable)
          .set({ status: "pending", updatedAt: now })
          .where(
            and(
              packageDependants(lockedBooking),
              eq(bookingsTable.isArchived, false),
              eq(bookingsTable.status, "confirmed"),
              sql`(${bookingsTable.amountPaid}::numeric <= 0 OR ${bookingsTable.amountPaid}::numeric < ${bookingsTable.totalPrice}::numeric)`,
            ),
          );
      }
    }
  });

  if (paymentBlocked)
    return res.status(409).json({ error: "Verified wallet and Paystack payments cannot be archived. Reconcile any open checkout first." });
  if (!updatedPayment)
    return res.status(404).json({ error: "Payment not found" });
  return res.json(toPaymentResponse(updatedPayment));
});

router.put("/payments/:id/restore", async (req, res) => {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const actorProfile = await getProfileByClerkId(clerkUserId);
  if (!actorProfile)
    return res.status(404).json({ error: "Profile not found" });
  const isAdmin = (await hasStaffGrant(actorProfile, "payments"));
  if (!isAdmin) return res.status(403).json({ error: "Admin access required" });

  const candidateRestore = await db.query.paymentsTable.findFirst({
    where: eq(paymentsTable.id, req.params.id),
    columns: { bookingId: true, isArchived: true, status: true },
  });
  const preProbedRestore =
    candidateRestore && candidateRestore.isArchived && candidateRestore.status === "verified"
      ? await probeExpiredPackageCheckouts([candidateRestore.bookingId])
      : undefined;

  let updatedPayment: typeof paymentsTable.$inferSelect | undefined;
  let paymentBlocked = false;

  await db.transaction(async (tx) => {
    const record = await tx.query.paymentsTable.findFirst({ where: eq(paymentsTable.id, req.params.id) });
    if (!record) return;
    await tx.execute(sql`SELECT id FROM bookings WHERE id = ${record.bookingId} FOR UPDATE`);
    const current = await tx.query.paymentsTable.findFirst({ where: eq(paymentsTable.id, record.id) });
    if (!current) return;
    if (current.isArchived && current.status === "verified") {
      const booking = await tx.query.bookingsTable.findFirst({ where: eq(bookingsTable.id, current.bookingId) });
      if (!booking || !canPayPackage(booking, { allowExpiredPendingHold: true }) ||
          Math.round(Number(current.amount) * 100) > packageBalanceKobo(booking) ||
          !await creditMatches(tx, booking) ||
          await duplicateTransfer(tx, current.method, current.reference, current.id) ||
          !await retireExpiredPackageCheckouts(tx, [current.bookingId], undefined, preProbedRestore)) {
        paymentBlocked = true;
        return;
      }
    }
    const [payment] = await tx
      .update(paymentsTable)
      .set({ isArchived: false, archivedWithBooking: false, archiveReason: null })
      .where(eq(paymentsTable.id, req.params.id))
      .returning();

    if (!payment) return;
    updatedPayment = payment;

    // BUG FIX: Recalculate amountPaid from SUM of non-archived verified payments (idempotent).
    if (payment.status === "verified" && payment.bookingId) {
      const [booking] = await tx
        .update(bookingsTable)
        .set({
          amountPaid: sql`COALESCE((SELECT SUM(amount::numeric) FROM payments WHERE booking_id = ${payment.bookingId} AND status = 'verified' AND is_archived = false), 0)`,
          status: sql`CASE WHEN ${bookingsTable.status} IN ('cancelled', 'completed') OR ${bookingsTable.isArchived} THEN ${bookingsTable.status} WHEN COALESCE((SELECT SUM(amount::numeric) FROM payments WHERE booking_id = ${payment.bookingId} AND status = 'verified' AND is_archived = false), 0) >= ${bookingsTable.totalPrice}::numeric THEN 'confirmed'::booking_status ELSE 'pending'::booking_status END`,
          updatedAt: new Date(),
        })
        .where(eq(bookingsTable.id, payment.bookingId))
        .returning();
      if (booking) {
        await confirmPaidGroup(tx, booking);
      }
    }
  });

  if (paymentBlocked)
    return res.status(409).json({ error: "Cannot restore this payment. Check booking status, outstanding balance and any active Paystack checkout." });
  if (!updatedPayment)
    return res.status(404).json({ error: "Payment not found" });
  return res.json(toPaymentResponse(updatedPayment));
});

export default router;
