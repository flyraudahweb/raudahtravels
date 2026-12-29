import { setTimeout as delay } from "node:timers/promises";
import { workers } from "../services/workerActivity";
import {
  Router,
  type Request,
  type Response,
  type NextFunction,
} from "express";
import { getAuth, clerkClient } from "@clerk/express";
import {
  randomUUID,
  createHash,
} from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  db,
  profilesTable,
  siteSettingsTable,
  otaBookingsTable as bookings,
  otaEventsTable,
  otaPrebookClaimsTable,
  otaFollowupsTable as followups,
  otaDeskTable as desk,
  notificationsTable,
} from "@workspace/db";
import { and, eq, desc, sql, like, isNull, or } from "drizzle-orm";
import { customerTimeline } from "../services/ota/bookingUpdates";
import { followupQueue, followupReasons, trackCheckoutBlocker } from "../services/ota/followups";
import { OTA_WALLET_FUNDING_KEY, readWalletFunding } from "../services/ota/walletFunding";
import { logger } from "../lib/logger";
import { hasStaffGrant } from "../lib/bookingAccess";
import { deskCancellationQuote, deskQuery, reservations, verifyDeskPayment, verifyDeskRefund, verifyDeskSettlement } from "../services/ota/reservationDesk";
import { sendEmail } from "../utils/email";
import {
  getOtaConfig,
  saveOtaConfig,
  safeConfig,
  configSchema,
  travelPublicStatusSchema,
  requireLiveWebhook,
  bilalMode,
  bilalFlightCheckoutReady,
  nuiteeHotelSearchReady,
  nuiteeHotelCheckoutReady,
  nuiteeFlightCheckoutReady,
  travelportFlightCheckoutReady,
  travelportHotelSearchReady,
  travelportHotelCheckoutReady,
  type OtaConfig,
} from "../services/ota/config";
import {
  duffelRequest,
  prepaidRate,
  assertHotelQuote,
  price,
  available,
  expiration,
  OtaError,
  sameSupplierAmount,
  supplierBookingConfirmed,
  supplierBookingTotalMatches,
  validateRefundPayment,
} from "../services/ota/provider";
import {
  audit,
  customerBooking,
  canRefreshNuiteeFlightFare,
  activeOtaPaymentReference,
  otaPaymentReferenceMatches,
  otaPaystackTimeoutSeconds,
  otaPaymentKey,
  bindOtaPaystackKey,
  fulfill,
  paystackKey,
  paystackRequest,
  refreshBooking,
  domesticBookingQuote,
} from "../services/ota/booking";
import { enqueuePayment } from "../services/ota/paymentQueue";
import { referenceRates } from "../services/ota/exchangeRates";
import { otaEarnings } from "../services/ota/earnings";
import {
  receiveDuffel,
  receiverReadiness,
  webhookStatus,
  registerWebhook,
  controlWebhook,
  recentDuffelEvents,
  retryDuffelEvent,
  webhookUrl,
  modeConfig,
} from "../services/ota/duffelWebhooks";
import { DUFFEL_EVENTS } from "../services/ota/duffelWebhookProtocol";
import {
  expiredUnpaidPaystackSession,
  isPaystackReference,
  lookupPaystackTransaction,
  matchesPaystackBinding,
  matchesPaystackSignature,
  providerTransactionId,
} from "../services/payments/paystackProof";
import {
  optionalSearchApiKey,
  listApiKeys,
  createApiKey,
  revokeApiKey,
} from "../services/ota/apiKeys";
import {
  otaOpenApi,
  mobileIntegrationGuide,
} from "../services/ota/apiDocumentation";
import {
  otaPostmanCollection,
  otaPostmanEnvironment,
} from "../services/ota/apiDeveloperTools";
import { MOBILE_CLIENT_FILES } from "../services/ota/mobileClientAssets";
import { checkOtaReadiness } from "../services/ota/readiness";
import { otaAppOrigin } from "../services/ota/appOrigin";
import {
  bilalAirports,
  checkDomesticFare,
  prepareDomesticCheckout,
  refreshDomesticQuote,
  searchFlightPlaces,
  searchFlights,
  flightSearchReady,
  multiCityFlightSearchReady,
} from "../services/ota/flightSuppliers";
import {
  flightLegSchema,
  itineraryLegs,
  MAX_MULTI_CITY_LEGS,
  multiCityLegs,
} from "../services/ota/flightItinerary";
import { getBilalTicket } from "../services/ota/bilalOrders";
import { featuredHotelAvailability } from "../services/ota/featuredHotels";
import { listDomesticFareIncreases } from "../services/ota/domesticFareChecks";
import {
  checkNuiteeConnection,
  searchNuiteeHotels,
  getNuiteeRates,
  createNuiteeQuote,
  readNuiteeQuote,
  verifyNuiteePrebook,
} from "../services/ota/nuitee";
import {
  NUITEE_FLIGHT_PREFIX,
  checkNuiteeFlights,
  matchesNuiteeFlightDraft,
  nuiteeFlightCabin,
  verifyNuiteeFlight,
  refreshNuiteeFlightFare,
  prebookNuiteeFlight,
  verifyNuiteeFlightPrebook,
} from "../services/ota/nuiteeFlights";
import {
  TRAVELPORT_FLIGHT_PREFIX,
  checkTravelportConnection,
  prepareTravelportCheckout,
  verifyTravelportOffer,
} from "../services/ota/travelport";
import {
  TRAVELPORT_HOTEL_QUOTE_PREFIX,
  TRAVELPORT_HOTEL_RATE_PREFIX,
  TRAVELPORT_HOTEL_SEARCH_PREFIX,
  checkTravelportHotelsConnection,
  createTravelportHotelQuote,
  getTravelportHotelRates,
  readTravelportHotelQuote,
  searchTravelportHotels,
  verifyTravelportHotelBookingOffer,
  verifyTravelportHotelQuote,
} from "../services/ota/travelportHotels";

// The existing mobile v1 contract exposes one supplier environment. Keep
// mixed-mode hotel inventory on the web until the mobile contract models it.
const webHotelChannel = (req: Request) =>
  !/^\/api\/ota\/v1(?:\/|$)/i.test(req.originalUrl);

function assertPublicTravelOpen(c: OtaConfig, kind: "flight" | "hotel") {
  const status =
    kind === "flight"
      ? (c.flightsPublicStatus ?? "live")
      : (c.hotelsPublicStatus ?? "live");
  if (status === "coming_soon") {
    throw new OtaError(
      kind === "flight"
        ? "Flight search is coming soon."
        : "Hotel search is coming soon.",
      503,
      undefined,
      "travel_coming_soon",
    );
  }
  if (status === "disabled") {
    throw new OtaError(
      kind === "flight"
        ? "Flight search is currently unavailable."
        : "Hotel search is currently unavailable.",
      503,
      undefined,
      "travel_disabled",
    );
  }
}

const router = Router();
const endpoint =
  (fn: (req: Request, res: Response) => Promise<any>) =>
  async (req: Request, res: Response, _next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({
          error: "Please check your travel details.",
          fields: error.issues.map((i) => i.path.join(".")),
        });
        return;
      }
      res.status(error instanceof OtaError ? error.status : 503).json({
        error:
          error instanceof OtaError
            ? error.message
            : "Travel services are temporarily unavailable. Please contact support.",
        ...(error instanceof OtaError && error.code ? { code: error.code } : {}),
      });
    }
  };
async function identity(req: Request, superOnly = false) {
  const userId = getAuth(req).userId;
  if (!userId) throw new OtaError("Sign in to continue", 401);
  const profile = await db.query.profilesTable.findFirst({
    where: eq(profilesTable.clerkUserId, userId),
  });
  if (
    !profile ||
    profile.accountStatus !== "active" ||
    (superOnly && profile.role !== "super_admin")
  )
    throw new OtaError("Access denied", 403);
  return { userId, profile };
}
async function owned(req: Request) {
  const { userId } = await identity(req);
  const row = await db.query.otaBookingsTable.findFirst({
    where: and(
      eq(bookings.id, String(req.params.id)),
      eq(bookings.clerkUserId, userId),
    ),
  });
  if (!row) throw new OtaError("Booking not found", 404);
  return row;
}
async function followupOperator(req: Request) {
  const actor = await identity(req);
  if (actor.profile.role !== "super_admin" &&
      (actor.profile.role !== "staff" || !await hasStaffGrant(actor.profile, "ota_followups")))
    throw new OtaError("Checkout Follow-up access is required.", 403);
  return actor;
}

async function deskOperator(req: Request, grant: "reservations" | "documents" | "finance" = "reservations") {
  const actor = await identity(req);
  const allowed = async (permission: string) => actor.profile.role === "super_admin" ||
    (actor.profile.role === "staff" && await hasStaffGrant(actor.profile, `ota_${permission}`));
  if (!await allowed("reservations") || (grant !== "reservations" && !await allowed(grant)))
    throw new OtaError("You need the appropriate Reservations Desk permission.", 403);
  return { ...actor, allowed };
}

async function deskBooking(id: unknown) {
  const bookingId = z.string().uuid().parse(id);
  const row = await db.query.otaBookingsTable.findFirst({ where: eq(bookings.id, bookingId) });
  if (!row) throw new OtaError("Reservation not found.", 404);
  return row;
}

const deskRevision = z.number().int().nonnegative();
type DeskPatch = Partial<typeof desk.$inferInsert>;
async function updateDesk(
  row: typeof bookings.$inferSelect, profileId: string, revision: number, action: string, patch: DeskPatch,
  guard?: ReturnType<typeof and>,
  options?: { customerMessage?: string; previousService?: unknown },
) {
  await db.transaction(async (tx) => {
    const [current] = await tx.select({ revision: bookings.revision }).from(bookings)
      .where(eq(bookings.id, row.id)).for("update");
    if (current?.revision !== row.revision) throw new OtaError("The booking changed. Reload and review its current status.", 409);
    await tx.insert(desk).values({ bookingId: row.id }).onConflictDoNothing();
    const [saved] = await tx.update(desk).set({ ...patch, revision: sql`${desk.revision} + 1`, updatedAt: new Date() })
      .where(and(eq(desk.bookingId, row.id), eq(desk.revision, revision), guard)).returning({ bookingId: desk.bookingId });
    if (!saved) throw new OtaError("This case changed or is assigned to another operator. Reload it before trying again.", 409);
    await tx.insert(otaEventsTable).values({ id: randomUUID(), bookingId: row.id, actor: profileId, action,
      ...(options?.previousService ? { details: { previousService: options.previousService } } : {}) });
    if (options?.customerMessage) {
      if (!row.serviceRequest) throw new OtaError("The customer request has already been closed.", 409);
      await tx.update(bookings).set({ serviceRequest: null, revision: sql`${bookings.revision} + 1`,
        updatedAt: patch.resolvedAt ?? new Date() }).where(eq(bookings.id, row.id));
      await tx.insert(otaEventsTable).values({ id: randomUUID(), bookingId: row.id, actor: profileId,
        action: "service_request_resolved", details: { message: row.serviceRequest, customerMessage: options.customerMessage } });
    }
  });
}
// Bounded in-memory burst control; production multi-instance deployments should
// additionally apply a shared rate limit at their reverse proxy.
const bursts = new Map<string, { count: number; reset: number }>();
// Isolates in-memory state between integration cases; this has no HTTP route.
export function resetOtaBurstState() {
  bursts.clear();
}
router.use("/ota", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  if (
    req.path === "/payments/webhook" ||
    req.path.startsWith("/duffel/webhook/")
  ) {
    next();
    return;
  }
  const origin = req.get("origin");
  if (origin && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    const allowed = [
      process.env.APP_URL,
      ...(process.env.CORS_ORIGIN || "")
        .split(",")
        .map((value) => value.trim()),
      ...(process.env.NODE_ENV !== "production"
        ? ["http://localhost:5173", "http://127.0.0.1:5173"]
        : []),
    ]
      .filter(Boolean)
      .flatMap((value) => {
        try {
          return [new URL(value!).origin];
        } catch {
          return [];
        }
      });
    if (!allowed.includes(origin)) {
      res.status(403).json({ error: "Untrusted request origin" });
      return;
    }
  }
  let authenticatedUser: string | null = null;
  try {
    authenticatedUser = getAuth(req).userId;
  } catch {
    /* Public request without an attached session. */
  }
  const key = authenticatedUser
      ? `user:${authenticatedUser}`
      : `ip:${req.ip || "unknown"}`,
    now = Date.now();
  if (bursts.size >= 10000)
    for (const [k, v] of bursts) if (v.reset < now) bursts.delete(k);
  const entry = bursts.get(key);
  if (entry && entry.reset > now) {
    if (++entry.count > 60) {
      res
        .status(429)
        .setHeader(
          "Retry-After",
          String(Math.max(1, Math.ceil((entry.reset - now) / 1000))),
        )
        .json({ error: "Please wait a minute before trying again." });
      return;
    }
  } else {
    if (!bursts.has(key) && bursts.size >= 10000) {
      res
        .status(429)
        .setHeader("Retry-After", "60")
        .json({ error: "Travel services are busy. Please try again shortly." });
      return;
    }
    bursts.set(key, { count: 1, reset: now + 60000 });
  }
  next();
});
// Public data only. Supplier credentials, markups and payment settings stay private.
router.use("/ota", optionalSearchApiKey);
router.get(
  "/ota/capabilities",
  endpoint(async (_req, res) => {
    const c = await getOtaConfig();
    const flightsLive = (c.flightsPublicStatus ?? "live") === "live";
    const hotelsLive = (c.hotelsPublicStatus ?? "live") === "live";
    const onlineCheckout =
      flightsLive && hotelsLive
        ? c.salesEnabled ||
          nuiteeFlightCheckoutReady(c) ||
          travelportFlightCheckoutReady(c)
        : flightsLive
          ? (c.salesEnabled && c.flightsEnabled) ||
            nuiteeFlightCheckoutReady(c) ||
            travelportFlightCheckoutReady(c)
          : hotelsLive
            ? c.salesEnabled && c.hotelsEnabled
            : false;
    res.json({
      apiVersion: "1",
      mode: c.mode,
      currency: "NGN",
      features: {
        flightSearch: flightSearchReady(c),
        hotelSearch: hotelsLive && c.hotelsEnabled,
        onlineCheckout,
        bookingHistory: true,
        bookingUpdates: true,
        supportRequests: true,
        selfServiceCancellation: false,
        selfServiceExchange: false,
        multiCity: multiCityFlightSearchReady(c),
        infants: false,
        ancillaries: false,
      },
      limits: {
        flightPassengers: 9,
        multiCityLegs: MAX_MULTI_CITY_LEGS,
        flightChildAgeMin: 2,
        flightChildAgeMax: 11,
        hotelAdults: 16,
        hotelChildren: 8,
        hotelRooms: 8,
        hotelNights: 99,
      },
      polling: { processingSeconds: 5, settledSeconds: 30 },
      support: { email: c.supportEmail, phone: c.supportPhone },
    });
  }),
);
router.get(
  "/ota/me",
  endpoint(async (req, res) => {
    const { profile } = await identity(req);
    res.json({
      profile: {
        id: profile.id,
        email: profile.email,
        fullName: profile.fullName,
        phone: profile.phone,
        role: profile.role,
      },
    });
  }),
);
router.post(
  "/ota/me/bootstrap",
  endpoint(async (req, res) => {
    const userId = getAuth(req).userId;
    if (!userId) throw new OtaError("Sign in to continue", 401);
    const existing = await db.query.profilesTable.findFirst({
      where: eq(profilesTable.clerkUserId, userId),
    });
    if (!existing) {
      const user = await clerkClient.users.getUser(userId);
      const email = user.primaryEmailAddress;
      if (!email || email.verification?.status !== "verified")
        throw new OtaError(
          "Add and verify an email address in your account before creating a travel profile",
          400,
        );
      await db
        .insert(profilesTable)
        .values({
          id: randomUUID(),
          clerkUserId: userId,
          email: email.emailAddress,
          fullName:
            [user.firstName, user.lastName].filter(Boolean).join(" ") ||
            user.username ||
            "Traveller",
          role: "user",
        })
        .onConflictDoNothing({ target: profilesTable.clerkUserId });
    }
    const { profile } = await identity(req);
    res.json({
      profile: {
        id: profile.id,
        email: profile.email,
        fullName: profile.fullName,
        phone: profile.phone,
        role: profile.role,
      },
    });
  }),
);
router.get(
  "/ota/exchange-rates",
  endpoint(async (_req, res) => {
    const config = await getOtaConfig();
    res.json({
      sellingRates: config.rates,
      reference: await referenceRates(Object.keys(config.rates)),
    });
  }),
);
const id = (value: unknown, prefix: string) =>
  z
    .string()
    .regex(new RegExp(`^${prefix}_[A-Za-z0-9]+$`))
    .max(128)
    .parse(value);
router.get(
  "/ota/duffel/webhook/:mode",
  endpoint(async (req, res) => {
    const ready = await receiverReadiness(
      z.enum(["test", "live"]).parse(req.params.mode),
    );
    res.status(ready.storageReady ? 200 : 503).json(ready);
  }),
);
router.post(
  "/ota/duffel/webhook/:mode",
  endpoint(async (req, res) => {
    const mode = z.enum(["test", "live"]).parse(req.params.mode);
    res.json(
      await receiveDuffel(
        (req as any).rawBody || Buffer.alloc(0),
        req.get("x-duffel-signature") || "",
        mode,
      ),
    );
  }),
);
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (v) =>
      !isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v,
  );
const future = date.refine(
  (v) => v >= new Date().toISOString().slice(0, 10),
  "Choose today or a future date",
);
const contactSchema = z.object({
  email: z.string().email().max(254),
  phone: z.string().regex(/^\+[1-9]\d{6,14}$/),
  phoneCountryCode: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .optional(),
  specialRequests: z.string().max(1000).optional(),
});
const name = z.string().trim().min(1).max(100);
const guestSchema = z.object({
  given_name: name,
  family_name: name,
  born_on: date.optional(),
});
const passengerSchema = guestSchema.extend({
  id: z.string().regex(/^pas_[A-Za-z0-9]+$/),
  born_on: date,
  title: z.enum(["mr", "ms", "mrs", "miss", "dr"]),
  gender: z.enum(["m", "f"]),
  email: z.string().email(),
  phone_number: z.string().regex(/^\+[1-9]\d{6,14}$/),
  identity_documents: z
    .array(
      z.object({
        type: z.literal("passport"),
        unique_identifier: z.string().min(4).max(30),
        expires_on: future,
        issuing_country_code: z.string().regex(/^[A-Z]{2}$/),
        issued_on: date.optional(),
        nationality: z
          .string()
          .regex(/^[A-Z]{2}$/)
          .optional(),
      }),
    )
    .max(1)
    .optional(),
});
const nPassengerSchema = passengerSchema.extend({
  nationality: z.string().regex(/^[A-Z]{2}$/),
});

router.get(
  "/ota/config",
  endpoint(async (req, res) => {
    const c = await getOtaConfig();
    const flightsLive = (c.flightsPublicStatus ?? "live") === "live";
    const hotelsLive = (c.hotelsPublicStatus ?? "live") === "live";
    res.json({
      flightsPublicStatus: c.flightsPublicStatus,
      hotelsPublicStatus: c.hotelsPublicStatus,
      travelComingSoonMessage: c.travelComingSoonMessage,
      flightsEnabled: flightsLive && flightSearchReady(c),
      multiCityFlightSearchEnabled: flightsLive && multiCityFlightSearchReady(c),
      hotelsEnabled:
        hotelsLive &&
        (c.hotelsEnabled ||
          (webHotelChannel(req) &&
            (nuiteeHotelSearchReady(c) || travelportHotelSearchReady(c)))),
      ...(webHotelChannel(req)
        ? {
            nuiteeCheckoutEnabled: hotelsLive && nuiteeHotelCheckoutReady(c),
            nuiteeMode: c.nuiteeMode,
            travelportHotelCheckoutEnabled:
              hotelsLive && travelportHotelCheckoutReady(c),
          }
        : {}),
      salesEnabled: c.salesEnabled && (flightsLive || hotelsLive),
      bilalCheckoutEnabled: flightsLive && bilalFlightCheckoutReady(c),
      nuiteeFlightCheckoutEnabled: flightsLive && nuiteeFlightCheckoutReady(c),
      nuiteeFlightMode: c.nuiteeFlightMode,
      travelportFlightCheckoutEnabled:
        flightsLive && travelportFlightCheckoutReady(c),
      travelportMode: c.travelportMode,
      bilalMode: bilalMode(c),
      mode: c.mode,
      supportEmail: c.supportEmail,
      supportPhone: c.supportPhone,
    });
  }),
);
router.get(
  "/ota/places",
  endpoint(async (req, res) => {
    const c = await getOtaConfig();
    assertPublicTravelOpen(c, "flight");
    const q = z.string().trim().min(2).max(80).parse(req.query.q);
    if (!c.flightsEnabled)
      throw new OtaError("Flight search is not enabled", 503);
    res.json({
      places: await searchFlightPlaces(c, q),
    });
  }),
);
router.post(
  "/ota/flights/search",
  endpoint(async (req, res) => {
    const c = await getOtaConfig();
    assertPublicTravelOpen(c, "flight");
    const travellers = z.object({
      adults: z.number().int().min(1).max(9),
      childAges: z.array(z.number().int().min(2).max(11)).max(8).default([]),
      cabinClass: z
        .enum(["economy", "premium_economy", "business", "first"])
        .default("economy"),
    });
    const payload = z.union([
      travellers.extend({
        legs: multiCityLegs,
        origin: z.never().optional(),
        destination: z.never().optional(),
        departureDate: z.never().optional(),
        returnDate: z.never().optional(),
      }),
      travellers.extend({
        ...flightLegSchema.shape,
        returnDate: future.optional(),
        legs: z.never().optional(),
      }),
    ]).parse(req.body);
    const input = payload.legs ? { ...payload, ...payload.legs[0] } : payload;
    const legs = itineraryLegs(input);
    if (
      input.adults + input.childAges.length > 9 ||
      legs.some(
        (leg, index) =>
          leg.origin === leg.destination ||
          !future.safeParse(leg.departureDate).success ||
          (index > 0 && leg.departureDate < legs[index - 1].departureDate),
      )
    )
      throw new OtaError(
        "Choose different airports for each leg, put travel dates in order and check the traveller count.",
      );
    if (!c.flightsEnabled)
      throw new OtaError("Flight search is not enabled", 503);
    res.json(
      await searchFlights(
        c,
        input,
        !req.originalUrl.startsWith("/api/ota/v1/"),
      ),
    );
  }),
);
router.get(
  "/ota/flights/offers/:id",
  endpoint(async (req, res) => {
    const c = await getOtaConfig();
    assertPublicTravelOpen(c, "flight");
    const offerId = String(req.params.id);
    if (offerId.startsWith(NUITEE_FLIGHT_PREFIX)) {
      const { offer, pricing } = await verifyNuiteeFlight(c, offerId);
      res.json({ offer, pricing });
      return;
    }
    if (offerId.startsWith(TRAVELPORT_FLIGHT_PREFIX)) {
      const { offer, pricing } = await verifyTravelportOffer(c, offerId);
      res.json({ offer, pricing });
      return;
    }
    if (
      offerId.startsWith("bilal_") &&
      !/^\/api\/ota\/v1\//i.test(req.originalUrl)
    ) {
      const { offer, pricing } = await prepareDomesticCheckout(c, offerId);
      res.json({ offer, pricing });
      return;
    }
    if (!c.flightsEnabled || !c.primaryFlightsEnabled)
      throw new OtaError("Online flight offers are not enabled", 503);
    const offer = await duffelRequest(
      c,
      `/air/offers/${id(req.params.id, "off")}`,
    );
    available(offer);
    res.json({
      offer,
      pricing: price(c, "flight", offer.total_amount, offer.total_currency),
    });
  }),
);
router.post(
  "/ota/flights/estimates/check",
  endpoint(async (req, res) => {
    const c = await getOtaConfig();
    assertPublicTravelOpen(c, "flight");
    const { token } = z
      .object({ token: z.string().min(39).max(4096) })
      .strict()
      .parse(req.body);
    res.json(await checkDomesticFare(c, token));
  }),
);
router.post(
  "/ota/hotels/search",
  endpoint(async (req, res) => {
    const c = await getOtaConfig();
    assertPublicTravelOpen(c, "hotel");
    const input = z
      .object({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        checkIn: future,
        checkOut: future,
        rooms: z.number().int().min(1).max(8),
        adults: z.number().int().min(1).max(16),
        childAges: z.array(z.number().int().min(0).max(17)).max(8).default([]),
        guestNationality: z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[A-Z]{2}$/)
          .default("NG"),
      })
      .parse(req.body);
    const nights =
      (Date.parse(input.checkOut) - Date.parse(input.checkIn)) / 86400000;
    if (
      nights < 1 ||
      nights > 99 ||
      input.adults < input.rooms ||
      Date.parse(input.checkIn) > Date.now() + 330 * 86400000
    )
      throw new OtaError(
        "Choose 1–99 nights, a check-in within 330 days, and at least one adult per room",
      );
    if (
      webHotelChannel(req) &&
      (nuiteeHotelSearchReady(c) || travelportHotelSearchReady(c))
    ) {
      const tasks: Promise<any[]>[] = [];
      if (nuiteeHotelSearchReady(c)) tasks.push(searchNuiteeHotels(c, input));
      if (travelportHotelSearchReady(c))
        tasks.push(searchTravelportHotels(c, input));
      const settled = await Promise.allSettled(tasks);
      const fulfilled = settled.filter(
        (item): item is PromiseFulfilledResult<any[]> =>
          item.status === "fulfilled",
      );
      if (!fulfilled.length) {
        const firstError = settled.find(
          (item): item is PromiseRejectedResult => item.status === "rejected",
        )?.reason;
        throw firstError instanceof OtaError
          ? firstError
          : new OtaError(
              "Hotel availability could not be checked right now. Please try again.",
              502,
            );
      }
      const results = fulfilled
        .flatMap((item) => item.value)
        .sort(
          (a, b) =>
            (a?.pricing?.totalKobo ?? Number.MAX_SAFE_INTEGER) -
            (b?.pricing?.totalKobo ?? Number.MAX_SAFE_INTEGER),
        );
      res.json({ results });
      return;
    }
    if (!c.hotelsEnabled)
      throw new OtaError("Hotel search is not enabled", 503);
    const data = await duffelRequest(c, "/stays/search", "POST", {
      check_in_date: input.checkIn,
      check_out_date: input.checkOut,
      rooms: input.rooms,
      location: {
        radius: 10,
        geographic_coordinates: {
          latitude: input.latitude,
          longitude: input.longitude,
        },
      },
      instant_payment: true,
      guests: [
        ...Array.from({ length: input.adults }, () => ({ type: "adult" })),
        ...input.childAges.map((age) => ({ type: "child", age })),
      ],
    });
    res.json({
      results: (data.results || []).map((r: any) => ({
        ...r,
        pricing: price(
          c,
          "hotel",
          r.cheapest_rate_total_amount,
          r.cheapest_rate_currency,
        ),
      })),
    });
  }),
);
router.get(
  "/ota/hotels/featured-destinations",
  endpoint(async (_req, res) => {
    res.json({
      availability: await featuredHotelAvailability(await getOtaConfig()),
    });
  }),
);
router.post(
  "/ota/hotels/rates/:id",
  endpoint(async (req, res) => {
    const c = await getOtaConfig();
    assertPublicTravelOpen(c, "hotel");
    const resultId = String(req.params.id);
    if (webHotelChannel(req) && resultId.startsWith("nst_")) {
      res.json({ result: await getNuiteeRates(c, resultId) });
      return;
    }
    if (
      webHotelChannel(req) &&
      resultId.startsWith(TRAVELPORT_HOTEL_SEARCH_PREFIX)
    ) {
      res.json({ result: await getTravelportHotelRates(c, resultId) });
      return;
    }
    if (!c.hotelsEnabled)
      throw new OtaError("Hotel search is not enabled", 503);
    const result = await duffelRequest(
      c,
      `/stays/search_results/${id(req.params.id, "srr")}/actions/fetch_all_rates`,
      "POST",
    );
    const rooms = (result.accommodation?.rooms || []).map((room: any) => ({
      ...room,
      rates: (room.rates || []).filter(prepaidRate).map((r: any) => ({
        ...r,
        pricing: price(c, "hotel", r.total_amount, r.total_currency),
      })),
    }));
    res.json({
      result: { ...result, accommodation: { ...result.accommodation, rooms } },
    });
  }),
);
router.post(
  "/ota/hotels/quotes",
  endpoint(async (req, res) => {
    const { userId } = await identity(req);
    const c = await getOtaConfig();
    assertPublicTravelOpen(c, "hotel");
    const input = z.object({ rateId: z.string() }).parse(req.body);
    if (webHotelChannel(req) && input.rateId.startsWith("nrt_")) {
      res.json(await createNuiteeQuote(c, input.rateId, userId));
      return;
    }
    if (
      webHotelChannel(req) &&
      input.rateId.startsWith(TRAVELPORT_HOTEL_RATE_PREFIX)
    ) {
      res.json(await createTravelportHotelQuote(c, input.rateId, userId));
      return;
    }
    if (!c.hotelsEnabled)
      throw new OtaError("Hotel search is not enabled", 503);
    const quote = await duffelRequest(c, "/stays/quotes", "POST", {
      rate_id: id(input.rateId, "rat"),
    });
    available(quote);
    assertHotelQuote(quote);
    res.json({
      quote,
      pricing: price(c, "hotel", quote.total_amount, quote.total_currency),
    });
  }),
);
router.get(
  "/ota/hotels/quotes/:id",
  endpoint(async (req, res) => {
    const { userId } = await identity(req);
    const c = await getOtaConfig();
    assertPublicTravelOpen(c, "hotel");
    const quoteId = String(req.params.id);
    if (webHotelChannel(req) && quoteId.startsWith("nqt_")) {
      const { quote, pricing } = await readNuiteeQuote(c, quoteId, userId);
      res.json({ quote, pricing });
      return;
    }
    if (
      webHotelChannel(req) &&
      quoteId.startsWith(TRAVELPORT_HOTEL_QUOTE_PREFIX)
    ) {
      const { quote, pricing } = await readTravelportHotelQuote(
        c,
        quoteId,
        userId,
      );
      res.json({ quote, pricing });
      return;
    }
    if (!c.hotelsEnabled) {
      throw new OtaError("Hotel bookings are currently unavailable", 503);
    }
    const quote = await duffelRequest(
      c,
      `/stays/quotes/${id(req.params.id, "quo")}`,
    );
    available(quote);
    assertHotelQuote(quote);
    res.json({
      quote,
      pricing: price(c, "hotel", quote.total_amount, quote.total_currency),
    });
  }),
);

router.post(
  "/ota/bookings",
  endpoint(async (req, res) => {
    const { userId } = await identity(req);
    const input = z
      .object({
        kind: z.enum(["flight", "hotel"]),
        offerId: z.string(),
        editBookingId: z.string().uuid().optional(),
        editRevision: z.number().int().nonnegative().optional(),
        refreshFlightFare: z.literal(true).optional(),
        contact: contactSchema,
        travellers: z.array(z.unknown()).min(1).max(24),
        acceptedTerms: z.literal(true),
        expectedTotalKobo: z.number().int().positive(),
      })
      .refine(
        (payload) =>
          (payload.editBookingId === undefined) ===
          (payload.editRevision === undefined) &&
          (!payload.refreshFlightFare || payload.editBookingId !== undefined),
      )
      .parse(req.body);
    const c = await getOtaConfig();
    assertPublicTravelOpen(c, input.kind);
    const domestic =
      input.kind === "flight" &&
      input.offerId.startsWith("bilal_") &&
      !/^\/api\/ota\/v1\//i.test(req.originalUrl);
    const nuitee =
      input.kind === "hotel" &&
      webHotelChannel(req) &&
      input.offerId.startsWith("nqt_");
    const nFlight =
      input.kind === "flight" && input.offerId.startsWith(NUITEE_FLIGHT_PREFIX);
    const travelport =
      input.kind === "flight" &&
      input.offerId.startsWith(TRAVELPORT_FLIGHT_PREFIX);
    const travelportHotel =
      input.kind === "hotel" &&
      webHotelChannel(req) &&
      input.offerId.startsWith(TRAVELPORT_HOTEL_QUOTE_PREFIX);
    if (input.refreshFlightFare && (!nFlight || !webHotelChannel(req)))
      throw new OtaError("This fare cannot be refreshed here.", 409);
    if (input.editBookingId && !nuitee && !nFlight)
      throw new OtaError("This checkout cannot be edited.", 409);
    if (
      nFlight
        ? !nuiteeFlightCheckoutReady(c)
        : travelport
          ? !travelportFlightCheckoutReady(c)
          : travelportHotel
            ? !travelportHotelCheckoutReady(c)
            : nuitee
              ? !nuiteeHotelCheckoutReady(c)
              : domestic
                ? !bilalFlightCheckoutReady(c)
                : !c.salesEnabled ||
                  !(input.kind === "flight"
                    ? c.flightsEnabled && c.primaryFlightsEnabled
                    : c.hotelsEnabled)
    )
      throw new OtaError(
        "Online booking is not enabled. Please contact support.",
        503,
      );
    const mode = nFlight
      ? c.nuiteeFlightMode
      : travelport || travelportHotel
        ? c.travelportMode
        : nuitee
          ? c.nuiteeMode
          : domestic
            ? bilalMode(c)
            : c.mode;
    const supplier =
      nFlight || nuitee
        ? "nuitee"
        : travelport || travelportHotel
          ? "travelport"
          : domestic
            ? "bilalsadasub"
            : "duffel";
    await paystackKey(mode, supplier);
    if (supplier === "duffel") requireLiveWebhook(c);
    if (!otaAppOrigin())
      throw new OtaError("Secure payment callback URL is not configured", 503);
    const domesticCheckout = domestic
      ? await prepareDomesticCheckout(c, input.offerId)
      : null;
    const nuiteeCheckout = nuitee
      ? await readNuiteeQuote(c, input.offerId, userId)
      : null;
    const nFlightQuote = nFlight
      ? await verifyNuiteeFlight(c, input.offerId)
      : null;
    const travelportCheckout = travelport
      ? await prepareTravelportCheckout(c, input.offerId)
      : null;
    const travelportHotelCheckout = travelportHotel
      ? await verifyTravelportHotelQuote(c, input.offerId, userId)
      : null;
    let offerId =
      nFlightQuote?.selection.offerId ??
      travelportCheckout?.sourceOfferId ??
      travelportHotelCheckout?.providerOfferId ??
      nuiteeCheckout?.checkout.prebookId ??
      domesticCheckout?.quote.fare.supplierId ??
      id(input.offerId, input.kind === "flight" ? "off" : "quo");
    const offer =
      nFlightQuote?.offer ??
      travelportCheckout?.offer ??
      travelportHotelCheckout?.quote ??
      nuiteeCheckout?.quote ??
      domesticCheckout?.offer ??
      (await duffelRequest(
        c,
        input.kind === "flight"
          ? `/air/offers/${offerId}`
          : `/stays/quotes/${offerId}`,
      ));
    available(offer);
    let travellers: any[];
    if (input.kind === "flight") {
      travellers = z
        .array(nFlight ? nPassengerSchema : passengerSchema)
        .parse(input.travellers);
      const required = offer.passengers || [];
      if (
        travellers.length !== required.length ||
        new Set(travellers.map((p) => p.id)).size !== required.length ||
        travellers.some((p) => !required.some((r: any) => r.id === p.id))
      )
        throw new OtaError(
          "Traveller details must match every passenger on this offer",
        );
      if (
        offer.passenger_identity_documents_required &&
        travellers.some((p) => !p.identity_documents?.length)
      )
        throw new OtaError("Passport details are required for this flight");
      for (const p of travellers) {
        if (
          domestic &&
          (p.title === "dr" ||
            p.identity_documents?.some(
              (d: any) =>
                !d.issued_on ||
                !d.nationality ||
                d.issued_on >= d.expires_on ||
                d.issued_on > new Date().toISOString().slice(0, 10),
            ))
        )
          throw new OtaError(
            "Choose a supported title and complete the issue date and nationality for any passport supplied.",
          );
        const lastTravelDate = (offer.slices || [])
          .flatMap((slice: any) =>
            (slice.segments || []).map((segment: any) =>
              String(segment.arriving_at || segment.departing_at).slice(0, 10),
            ),
          )
          .sort()
          .at(-1);
        if (
          lastTravelDate &&
          p.identity_documents?.some(
            (document: any) => document.expires_on < lastTravelDate,
          )
        )
          throw new OtaError(
            "Passports must remain valid through the last flight in this itinerary. Check any additional destination validity requirements before booking.",
          );
        const departure = String(
          offer.slices?.[0]?.segments?.[0]?.departing_at ||
            new Date().toISOString(),
        ).slice(0, 10);
        const age =
          Number(departure.slice(0, 4)) -
          Number(p.born_on.slice(0, 4)) -
          (departure.slice(5) < p.born_on.slice(5) ? 1 : 0);
        const expected = required.find((r: any) => r.id === p.id);
        if (
          age < 0 ||
          age > 120 ||
          (expected?.type === "adult" && age < 12) ||
          (expected?.type === "child" && (age < 2 || age > 11)) ||
          (expected?.age != null && age !== expected.age)
        )
          throw new OtaError(
            "Traveller birth dates must match the selected passenger ages",
          );
      }
    } else {
      travellers = z.array(guestSchema).parse(input.travellers);
      if (travellers.length !== offer.guests?.length)
        throw new OtaError("Provide details for every guest in the quote");
      if (!nuitee && !travelportHotel) assertHotelQuote(offer);
    }
    const pricing =
      nFlightQuote?.pricing ??
      travelportCheckout?.pricing ??
      travelportHotelCheckout?.pricing ??
      nuiteeCheckout?.pricing ??
      domesticCheckout?.pricing ??
      price(c, input.kind, offer.total_amount, offer.total_currency);
    if (pricing.totalKobo !== input.expectedTotalKobo)
      throw new OtaError(
        "The price has changed. Refresh the offer and review the new total before paying.",
        409,
        undefined,
        nFlight || travelport ? "flight_fare_changed" : undefined,
      );
    const nuiteeSourceKey =
      nFlightQuote?.selection.offerId ??
      nuiteeCheckout?.checkout.sourceKey ??
      nuiteeCheckout?.checkout.prebookId;
    const checkoutKey = createHash("sha256").update(JSON.stringify(nuiteeSourceKey
      ? [userId, input.kind, mode, nuiteeSourceKey]
      : [userId, input.kind, mode, supplier, travelportCheckout ? input.offerId : domesticCheckout?.sourceOfferId ?? offerId])).digest("hex");
    // Previously saved drafts included traveller identity in this key.
    const legacyCheckoutKey = nuiteeSourceKey
      ? createHash("sha256")
          .update(
            JSON.stringify([
              userId,
              input.kind,
              mode,
              nuiteeSourceKey,
              travellers
                .map((person) =>
                  JSON.stringify([
                    person.given_name.normalize("NFKC").toLowerCase(),
                    person.family_name.normalize("NFKC").toLowerCase(),
                    input.kind === "flight" ? person.born_on : null,
                  ]),
                )
                .sort(),
            ]),
          )
          .digest("hex")
      : null;
    const lockedCheckout = () =>
      new OtaError(
        "Payment may already be in progress, or this checkout changed. Open My Trips to review the saved booking.",
        409,
      );
    const sameOffer = (row: typeof bookings.$inferSelect) =>
      (row.offer as { checkoutSelectionId?: string }).checkoutSelectionId === input.offerId;
    const noPaymentAttempt = input.refreshFlightFare ? and(
      isNull(bookings.paymentReference),
      isNull(bookings.paidPaymentReference),
      sql`${bookings.previousPaymentReferences} = '[]'::jsonb`,
    ) : undefined;
    const reusable = (existing: typeof bookings.$inferSelect | undefined) =>
      existing?.clerkUserId === userId &&
      existing.status === "payment_pending" &&
      !existing.paidAt &&
      existing.supplier === supplier &&
      existing.mode === mode &&
      existing.kind === input.kind &&
      (!input.refreshFlightFare || sameOffer(existing)) &&
      existing.expiresAt.getTime() > Date.now() + 60000 &&
      existing.amountKobo === pricing.totalKobo &&
      isDeepStrictEqual(existing.travellers, travellers) &&
      isDeepStrictEqual(existing.contact, input.contact);
    const checkoutOwner = and(eq(bookings.clerkUserId, userId),
      eq(bookings.kind, input.kind), eq(bookings.mode, mode), eq(bookings.supplier, supplier));
    const lookup = (executor: typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0] = db) =>
      executor.query.otaBookingsTable.findFirst({
        where: and(checkoutOwner, input.editBookingId
          ? eq(bookings.id, input.editBookingId)
          : or(eq(bookings.checkoutKey, checkoutKey),
              legacyCheckoutKey ? eq(bookings.checkoutKey, legacyCheckoutKey) : undefined,
              !nuiteeSourceKey ? and(isNull(bookings.checkoutKey), eq(bookings.providerOfferId, offerId)) : undefined)),
        orderBy: [sql`${bookings.paidAt} DESC NULLS LAST`, desc(bookings.createdAt)],
      });
    const existing = await lookup();
    if (
      input.editBookingId &&
      (!existing ||
        existing.kind !== input.kind ||
        existing.supplier !== supplier ||
        existing.mode !== mode ||
        (!input.refreshFlightFare && !sameOffer(existing)))
    )
      throw new OtaError("Editable checkout not found.", 404);
    if (input.refreshFlightFare && existing) {
      if (!canRefreshNuiteeFlightFare(existing)) throw lockedCheckout();
      if (!matchesNuiteeFlightDraft(existing.offer, offer))
        throw new OtaError("The saved flights are no longer available at this fare. Check current flights.",
          409, undefined, "flight_offer_unavailable");
      if (!isDeepStrictEqual(existing.contact, input.contact) || !isDeepStrictEqual(existing.travellers, travellers))
        throw lockedCheckout();
    }
    if (existing && reusable(existing) && !existing.checkoutEditClaim) {
      res.status(201).json({ booking: customerBooking(existing) });
      return;
    }
    if (
      existing &&
      (existing.status !== "payment_pending" ||
        existing.paidAt ||
        (!nuitee && !nFlight) ||
        existing.authorizationUrl ||
        existing.paymentInitializationAt ||
        (input.editRevision !== undefined &&
          input.editRevision !== existing.revision))
    )
      throw lockedCheckout();
    let flightClaim: string | null = null;
    if (nFlightQuote) {
      // Commit the claim before contacting the supplier. A concurrent payment
      // cannot claim an existing checkout while its supplier offer is changing.
      flightClaim = randomUUID();
      const claimId = flightClaim;
      const acquired = await db.transaction(async (tx) => {
        const [claim] = await tx.insert(otaPrebookClaimsTable).values({
          key: checkoutKey, attemptId: claimId,
        }).onConflictDoNothing().returning();
        if (!claim) return false;
        const latest = await lookup(tx);
        if (latest?.id !== existing?.id || latest?.revision !== existing?.revision) {
          await tx.delete(otaPrebookClaimsTable).where(eq(otaPrebookClaimsTable.attemptId, claimId));
          return false;
        }
        if (existing) {
          const [locked] = await tx.update(bookings).set({ checkoutEditClaim: claimId })
            .where(and(eq(bookings.id, existing.id), eq(bookings.revision, existing.revision),
              eq(bookings.status, "payment_pending"), isNull(bookings.paidAt), isNull(bookings.authorizationUrl),
              isNull(bookings.paymentInitializationAt), isNull(bookings.checkoutEditClaim), noPaymentAttempt))
            .returning({ id: bookings.id });
          if (!locked) throw lockedCheckout();
        }
        return true;
      });
      if (!acquired) {
        for (let i = 0; i < 20; i++) {
          const latest = await lookup();
          if (latest && reusable(latest) && !latest.checkoutEditClaim &&
              (!input.refreshFlightFare || canRefreshNuiteeFlightFare(latest))) {
            res.status(201).json({ booking: customerBooking(latest) });
            return;
          }
          await delay(100);
        }
        throw lockedCheckout();
      }
      // The claim has committed independently. Even a later 409 must leave
      // cleanup awake until this lease expires or is explicitly released.
      workers.wakeMaintenance();
      try {
        offerId = await prebookNuiteeFlight(c, nFlightQuote, input.contact, travellers);
      } catch (error) {
        // Local validation or a rejected quote can be corrected immediately.
        // Ambiguous supplier responses keep the claim until its lease expires.
        if (error instanceof OtaError && [400, 409].includes(error.status))
          await db.transaction(async (tx) => {
            await tx.delete(otaPrebookClaimsTable).where(eq(otaPrebookClaimsTable.attemptId, claimId));
            if (existing) await tx.update(bookings).set({ checkoutEditClaim: null })
              .where(and(eq(bookings.id, existing.id), eq(bookings.checkoutEditClaim, claimId)));
          });
        throw error;
      }
    }
    const bookingId = randomUUID(),
      reference = `OTA-${randomUUID()}`;
    const expiresAt = new Date(expiration(offer));
    const row = await db
      .transaction(async (tx) => {
        if (flightClaim) {
          const [claim] = await tx.select().from(otaPrebookClaimsTable)
            .where(and(eq(otaPrebookClaimsTable.key, checkoutKey), eq(otaPrebookClaimsTable.attemptId, flightClaim)))
            .for("update");
          if (!claim) throw lockedCheckout();
        }
        const release = async () => {
          if (flightClaim) await tx.delete(otaPrebookClaimsTable)
            .where(and(eq(otaPrebookClaimsTable.key, checkoutKey), eq(otaPrebookClaimsTable.attemptId, flightClaim)));
        };
        const values = {
          id: bookingId,
          clerkUserId: userId,
          kind: input.kind,
          mode,
          supplier,
          reference,
          checkoutKey,
          providerOfferId: offerId,
          supplierAmount: offer.total_amount,
          supplierCurrency: offer.total_currency,
          amountKobo: pricing.totalKobo,
          pricing,
          offer: nFlightQuote
            ? {
                ...offer,
                id: undefined,
                checkoutSelectionId: input.offerId,
                nuiteeFlightJourneyKey: nFlightQuote.selection.journeyKey,
              }
            : travelportCheckout
              ? {
                  ...offer,
                  id: undefined,
                }
              : nuiteeCheckout
              ? {
                  ...offer,
                  id: undefined,
                  checkoutSelectionId: input.offerId,
                  nuiteeStay: {
                    mode,
                    hotelId: nuiteeCheckout.checkout.hotelId,
                    checkIn: nuiteeCheckout.checkout.checkIn,
                    checkOut: nuiteeCheckout.checkout.checkOut,
                    rooms: nuiteeCheckout.checkout.rooms,
                    termsHash: nuiteeCheckout.checkout.termsHash,
                  },
                }
              : domesticCheckout
                ? {
                    ...offer,
                    id: undefined,
                    domesticQuote: domesticCheckout.quote,
                  }
                : offer,
          travellers,
          contact: input.contact,
          expiresAt,
        };
        if (existing) {
          const { id: _id, reference: _reference, ...details } = values;
          const [updated] = await tx
            .update(bookings)
            .set({
              ...details,
              checkoutEditClaim: null,
              revision: sql`${bookings.revision} + 1`,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(bookings.id, existing.id),
                eq(bookings.clerkUserId, userId),
                eq(bookings.revision, existing.revision),
                eq(bookings.status, "payment_pending"),
                isNull(bookings.paidAt),
                isNull(bookings.authorizationUrl),
                isNull(bookings.paymentInitializationAt),
                noPaymentAttempt,
                flightClaim ? eq(bookings.checkoutEditClaim, flightClaim) : isNull(bookings.checkoutEditClaim),
              ),
            )
            .returning();
          if (!updated) throw lockedCheckout();
          await tx.insert(otaEventsTable).values({
            id: randomUUID(),
            bookingId: updated.id,
            actor: userId,
            action: "checkout_updated",
            details: {
              termsAccepted: true,
              ...(input.refreshFlightFare ? { previousAmountKobo: existing.amountKobo, amountKobo: updated.amountKobo } : {}),
            },
          });
          await release();
          return updated;
        }
        const [saved] = await tx.insert(bookings).values(values).onConflictDoNothing().returning();
        if (!saved) {
          const existing = await tx.query.otaBookingsTable.findFirst({
            where: or(
              checkoutKey ? eq(bookings.checkoutKey, checkoutKey) : undefined,
              and(
                eq(bookings.providerOfferId, offerId),
                eq(bookings.mode, mode),
                eq(bookings.supplier, supplier),
              ),
            ),
          });
          if (!existing || !reusable(existing)) throw lockedCheckout();
          await release();
          return existing;
        }
        await tx.insert(otaEventsTable).values({
          id: randomUUID(),
          bookingId,
          actor: userId,
          action: "checkout_created",
          details: { termsAccepted: true },
        });
        await release();
        return saved;
      })
      .catch((error) => {
        if (
          supplier === "nuitee" &&
          (error.cause?.code ?? error.code) === "23505"
        )
          throw lockedCheckout();
        throw error;
      });
    res.status(201).json({ booking: customerBooking(row) });
  }),
);
router.post("/ota/callbacks", endpoint(async (req, res) => {
  const { userId, profile } = await identity(req);
  const input = z.discriminatedUnion("source", [
    z.object({ source: z.literal("booking"), bookingId: z.string().uuid() }),
    z.object({ source: z.literal("checkout"), kind: z.enum(["flight", "hotel"]),
      offerId: z.string().min(1).max(8000), trip: z.string().trim().min(1).max(150),
      phone: z.string().regex(/^\+[1-9]\d{6,14}$/) }),
  ]).parse(req.body);
  const booking = input.source === "booking" ? await db.query.otaBookingsTable.findFirst({
    where: and(eq(bookings.id, input.bookingId), eq(bookings.clerkUserId, userId)),
  }) : undefined;
  if (input.source === "booking" && !booking) throw new OtaError("Booking not found", 404);
  const id = input.source === "booking" ? input.bookingId : `callback-${createHash("sha256")
    .update(JSON.stringify([userId, input.kind, input.offerId])).digest("hex")}`;
  const values = {
    id, bookingId: booking?.id, clerkUserId: userId,
    kind: input.source === "checkout" ? input.kind : booking!.kind,
    trip: input.source === "checkout" ? input.trip : "Saved travel checkout",
    phone: input.source === "checkout" ? input.phone : null,
    email: input.source === "checkout" ? profile.email : null,
    requestedAt: new Date(),
  };
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ota-callback:${userId}`}, 0))`);
    if (booking) await tx.select({ id: bookings.id }).from(bookings)
      .where(eq(bookings.id, booking.id)).for("update");
    const existing = await tx.query.otaFollowupsTable.findFirst({ where: eq(followups.id, id) });
    if (existing?.requestedAt && existing.outcome !== "resolved") return;
    const [recent] = await tx.select({ count: sql<number>`count(*)::int` }).from(followups)
      .where(and(eq(followups.clerkUserId, userId), sql`${followups.requestedAt} > now() - interval '1 hour'`));
    if (recent.count >= 5) throw new OtaError("You have already requested several calls. Please wait for our team.", 429);
    await tx.insert(followups).values(values).onConflictDoUpdate({
      target: followups.id,
      set: { requestedAt: values.requestedAt, updatedAt: values.requestedAt,
        revision: sql`${followups.revision} + 1`,
        outcome: sql`CASE WHEN ${followups.outcome} = 'resolved' THEN NULL ELSE ${followups.outcome} END`,
        assignedTo: sql`CASE WHEN ${followups.outcome} = 'resolved' THEN NULL ELSE ${followups.assignedTo} END`,
        assignedName: sql`CASE WHEN ${followups.outcome} = 'resolved' THEN NULL ELSE ${followups.assignedName} END`,
        note: sql`CASE WHEN ${followups.outcome} = 'resolved' THEN NULL ELSE ${followups.note} END`,
      },
      setWhere: eq(followups.clerkUserId, userId),
    });
  });
  res.json({ requested: true });
}));

router.post(
  "/ota/bookings/:id/flight-fare",
  endpoint(async (req, res) => {
    if (!webHotelChannel(req)) throw new OtaError("Booking not found", 404);
    const row = await owned(req);
    if (row.kind !== "flight" || row.supplier !== "nuitee")
      throw new OtaError("Flight fare refresh is unavailable for this booking.", 409);
    if (!canRefreshNuiteeFlightFare(row))
      throw new OtaError("Open this booking in My Trips to check its payment status before refreshing the fare.", 409);
    const { cabinClass } = z.object({ cabinClass: nuiteeFlightCabin.optional() }).parse(req.body);
    const config = await getOtaConfig();
    assertPublicTravelOpen(config, "flight");
    if (!nuiteeFlightCheckoutReady(config) || config.nuiteeFlightMode !== row.mode)
      throw new OtaError("Online payment is unavailable for this flight. Try again later.", 503);
    const { offer, pricing } = await refreshNuiteeFlightFare(config, row.offer, cabinClass);
    res.json({ offer, pricing, revision: row.revision });
  }),
);
router.post(
  "/ota/bookings/:id/pay",
  endpoint(async (req, res) => {
    const row = await owned(req),
      c = await getOtaConfig();
    assertPublicTravelOpen(c, row.kind === "hotel" ? "hotel" : "flight");
    const domestic = row.supplier === "bilalsadasub";
    const nuitee = row.supplier === "nuitee";
    const nFlight = nuitee && row.kind === "flight";
    const travelport = row.supplier === "travelport";
    const travelportHotel = travelport && row.kind === "hotel";
    if (
      nFlight
        ? !nuiteeFlightCheckoutReady(c) || c.nuiteeFlightMode !== row.mode
        : travelportHotel
          ? !travelportHotelCheckoutReady(c) || c.travelportMode !== row.mode
          : travelport
            ? !travelportFlightCheckoutReady(c) || c.travelportMode !== row.mode
            : nuitee
              ? !nuiteeHotelCheckoutReady(c) || c.nuiteeMode !== row.mode
              : domestic
                ? !bilalFlightCheckoutReady(c) || bilalMode(c) !== row.mode
                : !c.salesEnabled || c.mode !== row.mode
    )
      throw new OtaError("Online payments are unavailable", 503);
    if (row.supplier === "duffel") requireLiveWebhook(c);
    if (row.status !== "payment_pending")
      throw new OtaError(
        "This booking cannot accept another payment. Check its current status in My Trips.",
        409,
      );
    if (row.expiresAt.getTime() <= Date.now() + 60000)
      throw new OtaError("This offer has expired. Search again for current prices.", 409, undefined, "checkout_expired");
    if (
      !nuitee &&
      !travelportHotel &&
      !(row.kind === "flight" ? c.flightsEnabled : c.hotelsEnabled)
    )
      throw new OtaError("This booking channel is currently unavailable", 503);
    const appOrigin = otaAppOrigin();
    if (!appOrigin)
      throw new OtaError("Secure payment callback URL is not configured", 503);
    try {
      if (nFlight) {
        await verifyNuiteeFlightPrebook(c, row);
      } else if (travelport && row.kind === "flight") {
        const offerToken = (
          row.offer as { _travelport?: { offerToken?: string } } | null
        )?._travelport?.offerToken;
        if (!offerToken)
          throw new OtaError(
            "This flight offer is no longer available. Search again before paying.",
            409,
            undefined,
            "flight_offer_unavailable",
          );
        const fresh = await verifyTravelportOffer(c, offerToken);
        if (
          !sameSupplierAmount(fresh.offer.total_amount, row.supplierAmount) ||
          fresh.offer.total_currency !== row.supplierCurrency
        )
          throw new OtaError(
            "Supplier pricing has changed. Please start a new search before paying.",
            409,
            undefined,
            "flight_fare_changed",
          );
      } else if (travelport && row.kind === "hotel") {
        const fresh = await verifyTravelportHotelBookingOffer(c, row);
        if (
          !sameSupplierAmount(fresh.amount, row.supplierAmount) ||
          fresh.currency !== row.supplierCurrency
        )
          throw new OtaError(
            "Supplier pricing has changed. Please start a new search before paying.",
            409,
          );
      } else if (nuitee) {
        await verifyNuiteePrebook(c, row);
      } else if (domestic) {
        if (!(await refreshDomesticQuote(c, domesticBookingQuote(row))))
          throw new OtaError(
            "This itinerary is no longer available. Search again before paying.",
            409, undefined, "flight_offer_unavailable",
          );
      } else {
        const fresh = await duffelRequest(
          c,
          row.kind === "flight" ? `/air/offers/${row.providerOfferId}` : `/stays/quotes/${row.providerOfferId}`,
        );
        available(fresh);
        if (row.kind === "hotel") assertHotelQuote(fresh);
        if (!sameSupplierAmount(fresh.total_amount, row.supplierAmount) || fresh.total_currency !== row.supplierCurrency)
          throw new OtaError("Supplier pricing has changed. Please start a new search before paying.",
            409, undefined, row.kind === "flight" ? "flight_fare_changed" : undefined);
      }
    } catch (error) {
      if (error instanceof OtaError && error.status === 409 && row.mode === "live") {
        await trackCheckoutBlocker(row.id, row.revision, error.code === "flight_fare_changed" ? "fare_changed" : "unavailable")
          .catch(() => logger.warn({ bookingId: row.id }, "Could not record checkout follow-up"));
      }
      throw error;
    }
    const sameCheckout = and(
      eq(bookings.id, row.id),
      eq(bookings.status, "payment_pending"),
      eq(bookings.providerOfferId, row.providerOfferId),
      isNull(bookings.checkoutEditClaim),
      eq(bookings.amountKobo, row.amountKobo),
      eq(bookings.supplierAmount, row.supplierAmount),
      eq(bookings.supplierCurrency, row.supplierCurrency),
      sql`${bookings.contact} = ${JSON.stringify(row.contact)}::jsonb`,
      sql`${bookings.travellers} = ${JSON.stringify(row.travellers)}::jsonb`,
      sql`${bookings.expiresAt} > now()`,
    );
    const readCheckout = () => db.query.otaBookingsTable.findFirst({ where: sameCheckout });
    const current = await readCheckout();
    if (!current) throw new OtaError("Checkout changed. Refresh before paying.", 409);

    const existingReference = activeOtaPaymentReference(current);
    const configuredKey = await paystackKey(current.mode, current.supplier);
    const previousKey = current.authorizationUrl || current.paymentInitializationAt
      ? await otaPaymentKey(current, existingReference)
      : configuredKey;
    const previousTimeout = await otaPaystackTimeoutSeconds(current.mode, current.supplier, previousKey);
    const publishedUrl = current.authorizationUrl;
    const checkPreviousPayment = async () => {
      const gateway = await lookupPaystackTransaction(existingReference, previousKey);
      if (!gateway) return null;
      if (!matchesPaystackBinding(gateway, {
        mode: current.mode, amountKobo: current.amountKobo, reference: existingReference,
        purpose: "ota", bookingId: current.id,
      })) throw new OtaError("The previous payment could not be verified. Check this booking before paying again.", 409);
      if (gateway?.status === "success") {
        await enqueuePayment(existingReference, current.id);
        throw new OtaError("Payment is being verified. Check the booking status before paying again.", 409);
      }
      return gateway;
    };
    if (publishedUrl) {
      const gateway = await checkPreviousPayment();
      if (!gateway) throw new OtaError("The previous payment could not be verified. Check this booking before paying again.", 409);
      if (!expiredUnpaidPaystackSession(gateway, current.mode, previousTimeout, current.paymentSessionExpiresAt)) {
        const createdAt = Date.parse(gateway?.created_at ?? gateway?.createdAt);
        const deadline = current.paymentSessionExpiresAt?.getTime() ?? createdAt + previousTimeout * 1000;
        if (deadline > Date.now() && ["abandoned", "failed"].includes(gateway.status)) {
          const latest = await readCheckout();
          if (latest?.authorizationUrl === publishedUrl &&
              activeOtaPaymentReference(latest) === existingReference) {
            res.json({ authorizationUrl: publishedUrl });
            return;
          }
        }
        throw new OtaError("The previous payment may still be processing. Check this booking before paying again.", 409);
      }
    }

    // A new session must leave time for both initialization and fulfillment.
    const timeout = configuredKey === previousKey
      ? previousTimeout
      : await otaPaystackTimeoutSeconds(current.mode, current.supplier, configuredKey);
    const paymentWindow = timeout + 90;
    if (current.expiresAt.getTime() <= Date.now() + paymentWindow * 1000)
      throw new OtaError("There is not enough time left to pay for this offer. Please search again.", 409, undefined, "checkout_expired");

    const canPreparePayment = and(
      sameCheckout,
      sql`${bookings.expiresAt} > now() + ${paymentWindow} * interval '1 second'`,
    );
    const startedAt = new Date();
    let reference = publishedUrl ? "OTA-" + randomUUID() : existingReference;
    const claim = await db.transaction(async (tx) => {
      const [prepared] = await tx.update(bookings)
        .set({
          paymentInitializationAt: startedAt,
          ...(publishedUrl ? {
            paymentReference: reference,
            previousPaymentReferences: [...current.previousPaymentReferences, existingReference],
            authorizationUrl: null,
            paymentSessionExpiresAt: null,
          } : {}),
        })
        .where(and(
          canPreparePayment,
          publishedUrl ? eq(bookings.authorizationUrl, publishedUrl) : isNull(bookings.authorizationUrl),
          current.paymentReference ? eq(bookings.paymentReference, current.paymentReference) : isNull(bookings.paymentReference),
          current.paymentInitializationAt
            ? and(
                eq(bookings.paymentInitializationAt, current.paymentInitializationAt),
                sql`${bookings.paymentInitializationAt} < now() - interval '45 seconds'`,
              )
            : isNull(bookings.paymentInitializationAt),
        ))
        .returning({ id: bookings.id });
      if (prepared) await bindOtaPaystackKey(tx, current.id, reference, publishedUrl ? configuredKey : previousKey);
      return prepared;
    });
    if (!claim)
      throw new OtaError("A payment session is being prepared. Refresh the booking before trying again.", 409);
    let initializationKey = publishedUrl ? configuredKey : previousKey;
    let initializationTimeout = publishedUrl ? timeout : previousTimeout;
    if (!publishedUrl && current.paymentInitializationAt) {
      const gateway = await checkPreviousPayment();
      if (gateway || previousKey !== configuredKey) {
        if (gateway && !expiredUnpaidPaystackSession(gateway, current.mode, previousTimeout, null, current.paymentInitializationAt))
          throw new OtaError("The previous payment may still be processing. Check this booking before paying again.", 409);
        // This link was never published. Keep its reference for late callbacks.
        const nextReference = "OTA-" + randomUUID();
        const rotated = await db.transaction(async (tx) => {
          const [prepared] = await tx.update(bookings)
            .set({
              paymentReference: nextReference,
              previousPaymentReferences: [...current.previousPaymentReferences, reference],
            }).where(and(canPreparePayment, isNull(bookings.authorizationUrl),
              eq(bookings.paymentInitializationAt, startedAt)))
            .returning({ id: bookings.id });
          if (prepared) await bindOtaPaystackKey(tx, current.id, nextReference, configuredKey);
          return prepared;
        });
        if (!rotated) throw new OtaError("Booking changed while preparing payment.", 409);
        reference = nextReference;
        initializationKey = configuredKey;
        initializationTimeout = timeout;
      }
    }

    const leadTraveller = Array.isArray(row.travellers)
      ? (row.travellers as any[])[0]
      : null;
    const leadName = [leadTraveller?.given_name, leadTraveller?.family_name]
      .filter(
        (part): part is string => typeof part === "string" && part.trim().length > 0,
      )
      .map((part) => part.trim())
      .join(" ");
    const serviceLabel =
      row.kind === "hotel" ? "Hotel Booking" : "Flight Booking";
    const data = await paystackRequest(
      "/transaction/initialize",
      row.mode,
      {
        email: (row.contact as any).email,
        amount: row.amountKobo,
        currency: "NGN",
        reference,
        callback_url: `${appOrigin}/travel/bookings/${row.id}`,
        metadata: {
          otaBookingId: row.id,
          type: "ota_booking",
          merchantName: "Raudah Travels & Tours",
          custom_fields: [
            {
              display_name: "Merchant",
              variable_name: "merchant_name",
              value: "Raudah Travels & Tours",
            },
            {
              display_name: "Booking Reference",
              variable_name: "booking_reference",
              value: row.reference || row.id,
            },
            {
              display_name: "Service",
              variable_name: "service_type",
              value: serviceLabel,
            },
            ...(leadName
              ? [
                  {
                    display_name: "Traveller",
                    variable_name: "traveller_name",
                    value: leadName,
                  },
                ]
              : []),
          ],
        },
      },
      row.supplier,
      initializationKey,
    );
    if (
      data?.reference !== reference ||
      !/^https:\/\/checkout\.paystack\.com\//.test(data.authorization_url || "")
    )
      throw new OtaError("Invalid payment redirect", 502);
    const [initialized] = await db
      .update(bookings)
      .set({
        revision: sql`${bookings.revision}+1`,
        authorizationUrl: data.authorization_url,
        paymentSessionExpiresAt: new Date(Date.now() + initializationTimeout * 1000),
        paymentInitializationAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          canPreparePayment,
          isNull(bookings.authorizationUrl),
          eq(bookings.paymentInitializationAt, startedAt),
        ),
      )
      .returning({ id: bookings.id });
    if (!initialized)
      throw new OtaError(
        "Booking changed while preparing payment. Refresh to see its current status.",
        409,
      );
    res.json({ authorizationUrl: data.authorization_url });
  }),
);
router.get(
  "/ota/bookings",
  endpoint(async (req, res) => {
    const { userId } = await identity(req);
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(100000)
      .default(0)
      .parse(req.query.offset);
    const rows = await db.query.otaBookingsTable.findMany({
      where: eq(bookings.clerkUserId, userId),
      orderBy: [desc(bookings.createdAt), desc(bookings.id)],
      limit: 51,
      offset,
    });
    const summary =
      await db.execute(sql`SELECT count(*) FILTER (WHERE status = 'confirmed')::int AS confirmed,
      count(*) FILTER (WHERE status = 'payment_pending' AND expires_at > now())::int AS pending,
      count(*) FILTER (WHERE status IN ('processing','requires_review') OR provider_notice IS NOT NULL)::int AS attention
      FROM ota_bookings WHERE clerk_user_id = ${userId}`);
    res.json({
      bookings: rows.slice(0, 50).map(customerBooking),
      nextOffset: rows.length > 50 ? offset + 50 : null,
      summary: summary.rows[0],
    });
  }),
);
router.get(
  "/ota/updates",
  endpoint(async (req, res) => {
    const { profile } = await identity(req);
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(100000)
      .default(0)
      .parse(req.query.offset);
    const updates = await db.query.notificationsTable.findMany({
      where: and(
        eq(notificationsTable.userId, profile.id),
        like(notificationsTable.id, "ota:%"),
      ),
      orderBy: [
        desc(notificationsTable.createdAt),
        desc(notificationsTable.id),
      ],
      limit: 21,
      offset,
    });
    const [count] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(notificationsTable)
      .where(
        and(
          eq(notificationsTable.userId, profile.id),
          like(notificationsTable.id, "ota:%"),
          eq(notificationsTable.isRead, false),
        ),
      );
    res.json({
      updates: updates.slice(0, 20),
      nextOffset: updates.length > 20 ? offset + 20 : null,
      unreadCount: count.count,
    });
  }),
);
router.post(
  "/ota/updates/read-all",
  endpoint(async (req, res) => {
    const { profile } = await identity(req);
    await db
      .update(notificationsTable)
      .set({ isRead: true })
      .where(
        and(
          eq(notificationsTable.userId, profile.id),
          like(notificationsTable.id, "ota:%"),
          eq(notificationsTable.isRead, false),
        ),
      );
    res.json({ success: true });
  }),
);
router.post(
  "/ota/updates/:id/read",
  endpoint(async (req, res) => {
    const { profile } = await identity(req);
    const updateId = z
      .string()
      .startsWith("ota:")
      .max(250)
      .parse(req.params.id);
    const [updated] = await db
      .update(notificationsTable)
      .set({ isRead: true })
      .where(
        and(
          eq(notificationsTable.id, updateId),
          eq(notificationsTable.userId, profile.id),
        ),
      )
      .returning({ id: notificationsTable.id });
    if (!updated) throw new OtaError("Travel update not found", 404);
    res.json({ success: true });
  }),
);
router.get(
  "/ota/bookings/:id/timeline",
  endpoint(async (req, res) => {
    const row = await owned(req);
    const events = await db.query.otaEventsTable.findMany({
      where: eq(otaEventsTable.bookingId, row.id),
      orderBy: desc(otaEventsTable.createdAt),
      limit: 100,
    });
    res.json({ events: customerTimeline(events) });
  }),
);
router.get(
  "/ota/bookings/:id",
  endpoint(async (req, res) => {
    res.json({ booking: customerBooking(await owned(req)) });
  }),
);
router.get(
  "/ota/bookings/:id/ticket",
  endpoint(async (req, res) => {
    const row = await owned(req);
    if (
      row.supplier !== "bilalsadasub" ||
      row.status !== "confirmed" ||
      !row.providerBookingId ||
      !(row.providerResult as any)?.ticketPdfAvailable
    )
      throw new OtaError("The ticket is not available yet.", 404);
    const file = await getBilalTicket(
      await getOtaConfig(),
      z.enum(["test", "live"]).parse(row.mode),
      row.providerBookingId,
    );
    const current = await owned(req);
    if (
      current.status !== "confirmed" ||
      current.providerBookingId !== row.providerBookingId
    )
      throw new OtaError(
        "The ticket is not available for the current booking status.",
        409,
      );
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="FlyRaudah-e-ticket.pdf"',
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(file);
  }),
);
router.post(
  "/ota/bookings/:id/complete",
  endpoint(async (req, res) => {
    const row = await owned(req);
    res.json({
      booking: customerBooking(row.status === "payment_pending"
        ? await fulfill(activeOtaPaymentReference(row), row.id) : row),
    });
  }),
);
router.post(
  "/ota/bookings/:id/refresh",
  endpoint(async (req, res) => {
    res.json({
      booking: customerBooking(await refreshBooking(await owned(req))),
    });
  }),
);
router.post(
  "/ota/bookings/:id/service-request",
  endpoint(async (req, res) => {
    const row = await owned(req);
    const { message } = z
      .object({ message: z.string().trim().min(10).max(2000) })
      .parse(req.body);
    await db.transaction(async (tx) => {
      await tx
        .update(bookings)
        .set({
          revision: sql`${bookings.revision}+1`,
          serviceRequest: message,
          updatedAt: new Date(),
        })
        .where(eq(bookings.id, row.id));
      await tx.insert(otaEventsTable).values({
        id: randomUUID(),
        bookingId: row.id,
        actor: row.clerkUserId,
        action: "service_requested",
        details: { message },
      });
    });
    res.json({ success: true });
  }),
);

// This is also used by the application's existing Paystack webhook URL.
export async function otaPaymentWebhook(req: Request, res: Response) {
  try {
    const raw = (req as any).rawBody as Buffer;
    const signature = req.get("x-paystack-signature") || "";
    if (!raw || raw.length > 131072 || !/^[a-fA-F0-9]{128}$/.test(signature))
      return res.status(401).json({ error: "Invalid signature" });
    const reference = req.body?.data?.reference;
    const bookingId = req.body?.data?.metadata?.otaBookingId;
    const booking =
      isPaystackReference(reference) && z.string().uuid().safeParse(bookingId).success
        ? await db.query.otaBookingsTable.findFirst({
            columns: { id: true, mode: true, supplier: true },
            where: and(
              otaPaymentReferenceMatches(reference),
              eq(bookings.id, bookingId),
            ),
          })
        : undefined;
    if (!matchesPaystackSignature(raw, signature, booking ? await otaPaymentKey(booking, reference) : await paystackKey()))
      return res.status(401).json({ error: "Invalid signature" });
    if (
      req.body.event === "charge.success" && booking
    )
      await enqueuePayment(
        String(req.body.data.reference),
        String(req.body.data.metadata.otaBookingId),
      );
    // Acknowledge after the durable inbox write; the worker verifies/fulfills.
    return res.json({ received: true });
  } catch {
    return res.status(503).json({ error: "Payment processing unavailable" });
  }
}
router.post("/ota/payments/webhook", otaPaymentWebhook);

router.get(
  "/ota/admin/developer/openapi",
  endpoint(async (req, res) => {
    await identity(req, true);
    res.json(otaOpenApi());
  }),
);
router.get(
  "/ota/admin/developer/guide",
  endpoint(async (req, res) => {
    await identity(req, true);
    res.type("text/markdown").send(mobileIntegrationGuide());
  }),
);
router.get(
  "/ota/admin/developer/downloads/:asset",
  endpoint(async (req, res) => {
    await identity(req, true);
    const asset = String(req.params.asset);
    if (asset === "postman-collection" || asset === "postman-environment") {
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="flyraudah-ota.${asset === "postman-collection" ? "postman_collection" : "postman_environment"}.json"`,
      );
      res.json(
        asset === "postman-collection"
          ? otaPostmanCollection()
          : otaPostmanEnvironment(),
      );
      return;
    }
    if (!Object.hasOwn(MOBILE_CLIENT_FILES, asset))
      throw new OtaError("Developer download not found", 404);
    res.setHeader("Content-Disposition", `attachment; filename="${asset}"`);
    res
      .type("text/plain")
      .send(MOBILE_CLIENT_FILES[asset as keyof typeof MOBILE_CLIENT_FILES]);
  }),
);
router.get(
  "/ota/admin/developer/keys",
  endpoint(async (req, res) => {
    await identity(req, true);
    res.json(await listApiKeys());
  }),
);
router.post(
  "/ota/admin/developer/keys",
  endpoint(async (req, res) => {
    const { profile } = await identity(req, true);
    res.status(201).json(await createApiKey(req.body, profile.id));
  }),
);
router.post(
  "/ota/admin/developer/keys/:id/revoke",
  endpoint(async (req, res) => {
    const { profile } = await identity(req, true);
    res.json(await revokeApiKey(String(req.params.id), profile.id));
  }),
);
router.get(
  "/ota/admin/overview",
  endpoint(async (req, res) => {
    await identity(req, true);
    const totals = await db.execute(sql`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE status = 'confirmed')::int AS confirmed,
      count(*) FILTER (WHERE status = 'requires_review' OR service_request IS NOT NULL)::int AS attention,
      count(*) FILTER (WHERE status = 'processing')::int AS processing FROM ota_bookings`);
    const queues = await db.execute(sql`SELECT
      (SELECT count(*)::int FROM ota_duffel_events WHERE issue IS NOT NULL) AS supplier_issues,
      (SELECT count(*)::int FROM ota_payment_jobs WHERE completed_at IS NULL AND attempts >= 10) AS payment_issues,
      (SELECT max(created_at) FROM ota_duffel_events) AS last_supplier_event`);
    res.json({ totals: totals.rows[0], queues: queues.rows[0] });
  }),
);
router.get(
  "/ota/admin/wallet-funding",
  endpoint(async (req, res) => {
    await identity(req, true);
    const setting = await db.query.siteSettingsTable.findFirst({
      where: eq(siteSettingsTable.key, OTA_WALLET_FUNDING_KEY),
    });
    if (!setting) throw new OtaError("Wallet funding details have not been configured.", 503);
    try {
      res.json(readWalletFunding(setting.value));
    } catch {
      throw new OtaError("Saved wallet funding details could not be read.", 503);
    }
  }),
);
router.get(
  "/ota/admin/settings",
  endpoint(async (req, res) => {
    await identity(req, true);
    let paystackMode = "not_configured";
    try {
      const key = await paystackKey();
      paystackMode = key.startsWith("sk_live_")
        ? "live"
        : key.startsWith("sk_test_")
          ? "test"
          : "not_configured";
    } catch {
      /* Expose presence/mode only. */
    }
    res.json({
      settings: safeConfig(await getOtaConfig()),
      paystackMode,
      webhookUrls: { test: webhookUrl("test"), live: webhookUrl("live") },
      recommendedWebhookEvents: [...DUFFEL_EVENTS],
    });
  }),
);
router.put(
  "/ota/admin/settings",
  endpoint(async (req, res) => {
    const { profile, userId } = await identity(req, true);
    const settings = await saveOtaConfig(req.body, profile.id);
    await audit(null, userId, "settings_updated", {
      fields: Object.keys(req.body).filter(
        (k) => !/Token|Secret|Password/.test(k),
      ),
    });
    res.json({ settings });
  }),
);
router.put(
  "/ota/admin/visibility",
  endpoint(async (req, res) => {
    const { profile, userId } = await identity(req, true);
    const parsed = z
      .object({
        flightsPublicStatus: travelPublicStatusSchema.optional(),
        hotelsPublicStatus: travelPublicStatusSchema.optional(),
        travelComingSoonMessage: z.string().trim().max(320).optional(),
      })
      .strict()
      .refine(
        (value) =>
          value.flightsPublicStatus !== undefined ||
          value.hotelsPublicStatus !== undefined ||
          value.travelComingSoonMessage !== undefined,
        "Choose at least one travel visibility setting to update.",
      )
      .parse(req.body);
    const settings = await saveOtaConfig(parsed, profile.id);
    await audit(null, userId, "visibility_updated", {
      fields: Object.keys(parsed),
      flightsPublicStatus: settings.flightsPublicStatus,
      hotelsPublicStatus: settings.hotelsPublicStatus,
    });
    res.json({ settings });
  }),
);
router.post(
  "/ota/admin/suppliers/nuitee/flights/check",
  endpoint(async (req, res) => {
    await identity(req, true);
    const { mode } = z
      .object({ mode: z.enum(["test", "live"]) })
      .parse(req.body);
    await checkNuiteeFlights(await getOtaConfig(), mode);
    res.json({ connected: true });
  }),
);
router.post(
  "/ota/admin/suppliers/nuitee/check",
  endpoint(async (req, res) => {
    await identity(req, true);
    const { mode } = z
      .object({ mode: z.enum(["test", "live"]) })
      .parse(req.body);
    await checkNuiteeConnection(await getOtaConfig(), mode);
    res.json({ connected: true });
  }),
);
router.post(
  "/ota/admin/suppliers/bilalsadasub/check",
  endpoint(async (req, res) => {
    await identity(req, true);
    const { mode } = z
      .object({ mode: z.enum(["test", "live"]) })
      .parse(req.body);
    const config = { ...(await getOtaConfig()), mode, bilalMode: mode };
    await bilalAirports(config, "Lagos");
    res.json({ connected: true });
  }),
);
router.post(
  "/ota/admin/suppliers/travelport/check",
  endpoint(async (req, res) => {
    await identity(req, true);
    const parsed = z
      .object({ mode: z.enum(["test", "live"]).optional() })
      .parse(req.body ?? {});
    const result = await checkTravelportConnection(
      await getOtaConfig(),
      parsed.mode,
    );
    res.json(result);
  }),
);
router.post(
  "/ota/admin/suppliers/travelport/hotels/check",
  endpoint(async (req, res) => {
    await identity(req, true);
    const parsed = z
      .object({ mode: z.enum(["test", "live"]).optional() })
      .parse(req.body ?? {});
    const result = await checkTravelportHotelsConnection(
      await getOtaConfig(),
      parsed.mode,
    );
    res.json(result);
  }),
);
router.post(
  "/ota/admin/price-preview",
  endpoint(async (req, res) => {
    await identity(req, true);
    const input = z
      .object({
        kind: z.enum(["flight", "hotel", "bilalsadasub", "travelport"]),
        amount: z.string().regex(/^\d{1,12}(?:\.\d{1,6})?$/),
        currency: z.string().regex(/^[A-Z]{3}$/),
        pricing: configSchema
          .pick({
            rates: true,
            flightMarkupPercent: true,
            hotelMarkupPercent: true,
            serviceFeeNgn: true,
          })
          .extend({
            bilalMarkupPercent:
              configSchema.shape.bilalMarkupPercent.optional(),
            travelportMarkupPercent:
              configSchema.shape.travelportMarkupPercent.optional(),
          }),
      })
      .parse(req.body);
    if (input.pricing.rates.NGN !== 1)
      throw new OtaError("NGN rate must equal 1", 400);
    const c = { ...(await getOtaConfig()), ...input.pricing };
    res.json({ pricing: price(c, input.kind, input.amount, input.currency) });
  }),
);
router.post(
  "/ota/admin/check",
  endpoint(async (req, res) => {
    await identity(req, true);
    res.json({ results: await checkOtaReadiness() });
  }),
);
router.get(
  "/ota/admin/earnings",
  endpoint(async (req, res) => {
    await identity(req, true);
    const { mode, offset } = z
      .object({
        mode: z.enum(["live", "test"]).default("live"),
        offset: z.coerce.number().int().min(0).max(100000).default(0),
      })
      .parse(req.query);
    res.json(await otaEarnings(mode, offset));
  }),
);
router.get(
  "/ota/admin/fare-changes",
  endpoint(async (req, res) => {
    await identity(req, true);
    const { mode, offset } = z
      .object({
        mode: z.enum(["live", "test"]).default("live"),
        offset: z.coerce.number().int().min(0).max(100000).default(0),
      })
      .parse(req.query);
    res.json(await listDomesticFareIncreases(mode, offset));
  }),
);
router.get(
  "/ota/admin/duffel/webhook",
  endpoint(async (req, res) => {
    await identity(req, true);
    res.json(
      await webhookStatus(z.enum(["test", "live"]).parse(req.query.mode)),
    );
  }),
);
router.post(
  "/ota/admin/duffel/webhook/register",
  endpoint(async (req, res) => {
    const { profile, userId } = await identity(req, true);
    const mode = z.enum(["test", "live"]).parse(req.body.mode);
    const result = await registerWebhook(mode, profile.id);
    await audit(null, userId, "duffel_webhook_registered", {
      mode,
      id: result.id,
    });
    res.json(result);
  }),
);
router.post(
  "/ota/admin/duffel/webhook/:action",
  endpoint(async (req, res) => {
    const { userId } = await identity(req, true);
    const mode = z.enum(["test", "live"]).parse(req.body.mode),
      action = z
        .enum(["activate", "deactivate", "ping"])
        .parse(req.params.action);
    const result = await controlWebhook(mode, action);
    await audit(null, userId, `duffel_webhook_${action}`, { mode });
    res.json(result);
  }),
);
router.post(
  "/ota/admin/duffel/events/:id/retry",
  endpoint(async (req, res) => {
    const { userId } = await identity(req, true);
    const id = z.string().min(1).max(256).parse(req.params.id);
    const result = await retryDuffelEvent(id);
    await audit(null, userId, "duffel_event_retry_requested", { eventId: id });
    res.json(result);
  }),
);
router.get(
  "/ota/admin/duffel/events",
  endpoint(async (req, res) => {
    await identity(req, true);
    res.json({ events: await recentDuffelEvents() });
  }),
);
router.get("/ota/admin/reservations", endpoint(async (req, res) => {
  await deskOperator(req);
  const filters = deskQuery.parse(req.query);
  if (filters.from && filters.to && filters.from > filters.to)
    throw new OtaError("The travel end date must follow the start date.", 400);
  res.json(await reservations(filters));
}));

router.get("/ota/admin/reservations/:id", endpoint(async (req, res) => {
  const actor = await deskOperator(req);
  const row = await deskBooking(req.params.id);
  const [record, documents, finance, events] = await Promise.all([
    db.query.otaDeskTable.findFirst({ where: eq(desk.bookingId, row.id) }),
    actor.allowed("documents"), actor.allowed("finance"),
    db.select({ action: otaEventsTable.action, createdAt: otaEventsTable.createdAt }).from(otaEventsTable)
      .where(eq(otaEventsTable.bookingId, row.id)).orderBy(desc(otaEventsTable.createdAt)).limit(30),
  ]);
  const { offer, providerResult } = customerBooking(row);
  const result = providerResult as any;
  const details = offer as any;
  const quote = row.pricing as { supplierKobo?: number };
  res.json({
    permissions: { documents, finance, supervisor: actor.profile.role === "super_admin" },
    booking: {
      id: row.id, kind: row.kind, supplier: row.supplier, mode: row.mode, status: row.status,
      reference: row.reference, paidAt: row.paidAt, serviceRequest: row.serviceRequest, providerNotice: row.providerNotice,
      contact: { email: (row.contact as any)?.email, phone: (row.contact as any)?.phone },
      providerBookingId: row.providerBookingId, locator: result?.booking_reference || result?.reference || null,
      offer: { slices: result?.slices ?? details?.slices, accommodation: { name: details?.accommodation?.name,
        address: details?.accommodation?.location?.address?.line_one },
        check_in_date: result?.check_in_date || details?.check_in_date, check_out_date: result?.check_out_date || details?.check_out_date,
        check_in_instructions: result?.check_in_instructions,
        conditions: details?.conditions, cancellation_summary: details?.cancellation_summary,
        fare_terms: details?.fare_terms,
        rates: details?.accommodation?.rooms?.flatMap((room: any) => (room.rates ?? []).map((rate: any) => ({
          cancellation_summary: rate.cancellation_summary, cancellation_timeline: rate.cancellation_timeline, conditions: rate.conditions,
        }))),
      },
      ...(documents && row.status === "confirmed" ? { travellers: (Array.isArray(row.travellers) ? row.travellers : []).map((traveller) =>
        [traveller.given_name, traveller.family_name].filter(Boolean).join(" ")) } : {}),
      ticket: row.status === "confirmed" && row.supplier === "bilalsadasub" && result?.ticketPdfAvailable === true,
      ticketed: row.status === "confirmed" && Boolean(result?.ticketed_at || result?.ticketPdfAvailable || result?.documents?.length),
      itineraryReview: result?.itineraryReview === true,
      ...(finance ? { amountKobo: row.amountKobo, quotedSupplierKobo: quote?.supplierKobo, recordedRefund: row.refund, paymentIssue: row.paymentIssue } : {}),
    },
    case: { revision: record?.revision ?? 0, assigned: !!record?.assignedTo, assignedToMe: record?.assignedTo === actor.profile.id,
      assignedName: record?.assignedName, resolvedAt: record?.resolvedAt, note: record?.note, service: record?.service,
      ...(documents ? { documentSentAt: record?.documentSentAt } : {}), ...(finance ? { finance: record?.finance } : {}),
    },
    events,
  });
}));

router.post("/ota/admin/reservations/:id/refresh", endpoint(async (req, res) => {
  const actor = await deskOperator(req);
  const row = await deskBooking(req.params.id);
  if (!row.paidAt || row.status === "refunded") throw new OtaError("Supplier lookup is unavailable for this reservation status.", 409);
  if (!row.providerBookingId && row.supplier === "duffel")
    throw new OtaError("No supplier booking ID is saved. Match the reservation in OTA operations first.", 409);
  const updated = await refreshBooking(row);
  if (!updated.providerBookingId) throw new OtaError("The supplier has not returned a matching reservation yet. Keep this booking under review.", 409);
  await audit(row.id, actor.profile.id, "desk_supplier_checked");
  res.json({ updated: true });
}));

router.post("/ota/admin/reservations/:id/case", endpoint(async (req, res) => {
  const { profile } = await deskOperator(req);
  const row = await deskBooking(req.params.id);
  const input = z.discriminatedUnion("action", [
    z.object({ action: z.literal("claim"), revision: deskRevision }),
    z.object({ action: z.literal("release"), revision: deskRevision }),
    z.object({ action: z.literal("resolve"), revision: deskRevision, note: z.string().trim().min(3).max(1000),
      customerMessage: z.string().trim().min(10).max(1000).optional() }),
    z.object({ action: z.literal("reopen"), revision: deskRevision }),
  ]).parse(req.body);
  const canEdit = profile.role === "super_admin" ? undefined : eq(desk.assignedTo, profile.id);
  const patch = input.action === "claim" ? { assignedTo: profile.id, assignedName: profile.fullName } :
    input.action === "release" ? { assignedTo: null, assignedName: null } :
    input.action === "resolve" ? { resolvedAt: new Date(), note: input.note } : { resolvedAt: null };
  await updateDesk(row, profile.id, input.revision, `desk_case_${input.action}`, patch,
    input.action === "claim" ? isNull(desk.assignedTo) : canEdit,
    input.action === "resolve" ? { customerMessage: input.customerMessage } : undefined);
  res.json({ updated: true });
}));

router.get("/ota/admin/reservations/:id/cancellation-quote", endpoint(async (req, res) => {
  await deskOperator(req);
  res.json({ quote: await deskCancellationQuote(await deskBooking(req.params.id)) });
}));

router.post("/ota/admin/reservations/:id/service", endpoint(async (req, res) => {
  const { profile } = await deskOperator(req);
  const row = await deskBooking(req.params.id);
  const base = z.object({ revision: deskRevision, note: z.string().trim().min(3).max(1000) });
  const input = z.discriminatedUnion("stage", [
    base.extend({ stage: z.literal("proposed"), kind: z.enum(["change", "cancellation"]),
      fee: z.number().finite().nonnegative().max(10_000_000).nullable(),
      refund: z.number().finite().nonnegative().max(10_000_000).nullable(), currency: z.string().regex(/^[A-Z]{3}$/) }),
    base.extend({ stage: z.literal("approved"), customerApproved: z.literal(true) }),
    base.extend({ stage: z.literal("supplier_submitted"), supplierReference: z.string().trim().min(2).max(128) }),
  ]).parse(req.body);
  if (!row.paidAt) throw new OtaError("A verified payment is required before recording servicing.", 409);
  const previous = await db.query.otaDeskTable.findFirst({ where: eq(desk.bookingId, row.id) });
  const current = previous?.service as { stage?: string; bookingRevision?: number } | undefined;
  if ((input.stage === "proposed" && (row.status === "cancelled" || row.status === "refunded" ||
      (["approved", "supplier_submitted"].includes(current?.stage ?? "") && !previous?.resolvedAt))) ||
      (input.stage === "approved" && (current?.stage !== "proposed" || current.bookingRevision !== row.revision)) ||
      (input.stage === "supplier_submitted" && current?.stage !== "approved"))
    throw new OtaError("Review the current servicing stage before continuing.", 409);
  const { revision, ...values } = input;
  const service = { ...(input.stage === "proposed" ? { bookingRevision: row.revision } : current), ...values, updatedAt: new Date().toISOString() };
  await updateDesk(row, profile.id, revision, `desk_service_${input.stage}`, { service, resolvedAt: null },
    profile.role === "super_admin" ? undefined : eq(desk.assignedTo, profile.id),
    input.stage === "proposed" && previous?.resolvedAt ? { previousService: current } : undefined);
  res.json({ updated: true });
}));

router.get("/ota/admin/reservations/:id/ticket", endpoint(async (req, res) => {
  await deskOperator(req, "documents");
  const row = await deskBooking(req.params.id);
  if (row.status !== "confirmed" || row.supplier !== "bilalsadasub" || !row.providerBookingId || !(row.providerResult as any)?.ticketPdfAvailable)
    throw new OtaError("An airline ticket PDF is unavailable for this booking.", 404);
  const file = await getBilalTicket(await getOtaConfig(), z.enum(["test", "live"]).parse(row.mode), row.providerBookingId);
  const current = await deskBooking(req.params.id);
  if (current.status !== "confirmed" || current.providerBookingId !== row.providerBookingId)
    throw new OtaError("The reservation changed. Reload before opening the ticket.", 409);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", 'attachment; filename="FlyRaudah-e-ticket.pdf"');
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(file);
}));

router.post("/ota/admin/reservations/:id/send-documents", endpoint(async (req, res) => {
  const { profile } = await deskOperator(req, "documents");
  const row = await deskBooking(req.params.id);
  const to = z.string().email().safeParse((row.contact as any)?.email);
  const origin = otaAppOrigin();
  if ((row.providerResult as { itineraryReview?: boolean } | null)?.itineraryReview === true)
    throw new OtaError("Confirm the updated flight schedule before sending documents.", 409);
  if (row.status !== "confirmed" || row.mode !== "live" || !row.paidAt || !to.success || !origin)
    throw new OtaError("Document delivery requires a confirmed live booking and a saved customer email.", 409);
  const attempt = new Date();
  const claimed = await db.transaction(async (tx) => {
    const [current] = await tx.select({ revision: bookings.revision }).from(bookings).where(eq(bookings.id, row.id)).for("update");
    if (current?.revision !== row.revision) return false;
    await tx.insert(desk).values({ bookingId: row.id }).onConflictDoNothing();
    const [entry] = await tx.update(desk).set({ documentAttemptAt: attempt }).where(and(eq(desk.bookingId, row.id),
      or(isNull(desk.documentAttemptAt), sql`${desk.documentAttemptAt} < now() - interval '5 minutes'`)))
      .returning({ bookingId: desk.bookingId });
    return !!entry;
  });
  if (!claimed) throw new OtaError("A delivery was just attempted or the booking changed. Check the record before retrying.", 409);
  const link = `${origin}/travel/bookings/${row.id}`;
  const sent = await sendEmail({ to: to.data, subject: `Travel documents · ${row.reference}`,
    text: `Sign in to your FlyRaudah account to view and print the latest documents for ${row.reference}.\n${link}`,
    html: `<p>Sign in to view and print your latest travel documents.</p><p><a href="${link}">Open your booking</a></p>`,
  });
  if (!sent) throw new OtaError("The email service could not confirm delivery. Check the delivery record before retrying.", 502);
  await db.transaction(async (tx) => {
    // Match the claim's booking -> desk lock order. The audit insert needs a
    // booking key-share lock, which can otherwise deadlock with a second claim.
    await tx.select({ id: bookings.id }).from(bookings).where(eq(bookings.id, row.id)).for("key share");
    await tx.update(desk).set({ documentSentAt: new Date() }).where(and(eq(desk.bookingId, row.id), eq(desk.documentAttemptAt, attempt)));
    await tx.insert(otaEventsTable).values({ id: randomUUID(), bookingId: row.id, actor: profile.id, action: "desk_document_link_sent" });
  });
  res.json({ sent: true });
}));

const deskKobo = deskRevision.max(1_000_000_000_000_000);
const deskEvidence = z.object({
  reference: z.string().optional(), transactionId: z.string().optional(),
  supplierKobo: deskKobo.optional(), supplierInvoice: z.string().max(128).optional(),
  refunds: z.array(z.object({ id: z.string(), amountKobo: deskKobo })).max(50).default([]),
  settlement: z.object({ id: z.string(), date: z.string() }).optional(),
});
router.post("/ota/admin/reservations/:id/finance", endpoint(async (req, res) => {
  const { profile } = await deskOperator(req, "finance");
  const row = await deskBooking(req.params.id);
  const id = z.string().regex(/^[1-9]\d{0,19}$/);
  const input = z.discriminatedUnion("action", [
    z.object({ action: z.literal("refresh"), revision: deskRevision }),
    z.object({ action: z.literal("supplier_cost"), revision: deskRevision, supplierKobo: deskKobo,
      invoice: z.string().trim().min(3).max(128) }),
    z.object({ action: z.literal("refund"), revision: deskRevision, refundId: id }),
    z.object({ action: z.literal("settlement"), revision: deskRevision, settlementId: id,
      date: z.string().date(), page: z.number().int().min(1).max(1000).default(1) }),
  ]).parse(req.body);
  const record = await db.query.otaDeskTable.findFirst({ where: eq(desk.bookingId, row.id) });
  if ((record?.revision ?? 0) !== input.revision) throw new OtaError("Reload the reservation before reconciling it.", 409);
  const previous = deskEvidence.parse(record?.finance ?? {});
  const { key: _key, ...verified } = await verifyDeskPayment(row);
  const pay = { ...verified, key: _key };
  const samePayment = previous.reference === pay.reference && previous.transactionId === pay.transactionId;
  const refunds = new Map((samePayment ? previous.refunds : []).map((entry) => [entry.id, entry]));
  const existingRefund = (row.refund ?? {}) as { id?: string | number; amount?: number; status?: string };
  if (existingRefund.id != null && existingRefund.status === "processed" && existingRefund.amount === pay.amountKobo)
    refunds.set(String(existingRefund.id), { id: String(existingRefund.id), amountKobo: pay.amountKobo });
  if (input.action === "refund") {
    const verifiedRefund = await verifyDeskRefund(row, pay, input.refundId);
    refunds.set(verifiedRefund.id, verifiedRefund);
  }
  const refundedKobo = [...refunds.values()].reduce((total, entry) => total + entry.amountKobo, 0);
  if (refunds.size > 50 || refundedKobo > pay.amountKobo)
    throw new OtaError("Recorded refunds exceed the paid total. Review the original transaction and refund records.", 409);
  const settled = input.action === "settlement"
    ? await verifyDeskSettlement(row, pay, input.settlementId, input.date, input.page) : samePayment ? previous.settlement : undefined;
  const supplierKobo = input.action === "supplier_cost" ? input.supplierKobo : previous.supplierKobo;
  const quoted = deskKobo.safeParse((row.pricing as any)?.supplierKobo);
  const differenceKobo = quoted.success && supplierKobo != null ? supplierKobo - quoted.data : null;
  const complete = verified.feesKobo != null && supplierKobo != null &&
    (verified.gatewayStatus === "success" || refundedKobo === pay.amountKobo);
  await updateDesk(row, profile.id, input.revision, `desk_finance_${input.action}`, { finance: {
    ...verified, supplierKobo, supplierInvoice: input.action === "supplier_cost" ? input.invoice : previous.supplierInvoice,
    differenceKobo, settlement: settled, refunds: [...refunds.values()], refundedKobo,
    marginKobo: complete ? pay.amountKobo - supplierKobo! - verified.feesKobo! - refundedKobo : null,
    checkedAt: new Date().toISOString(),
  } });
  res.json({ updated: true });
}));

router.get("/ota/admin/follow-ups", endpoint(async (req, res) => {
  const actor = await followupOperator(req);
  const input = z.object({
    offset: z.coerce.number().int().min(0).max(10000).default(0),
    kind: z.enum(["flight", "hotel"]).optional(), reason: z.enum(followupReasons).optional(),
    supplier: z.enum(["nuitee", "bilalsadasub", "duffel", "travelport"]).optional(),
    search: z.string().trim().max(100).optional(), state: z.enum(["open", "resolved"]).default("open"),
  }).parse(req.query);
  const rows = await followupQueue({ ...input, resolved: input.state === "resolved" });
  const canManage = actor.profile.role === "super_admin";
  res.json({ canManage, canOpenDesk: canManage || await hasStaffGrant(actor.profile, "ota_reservations"),
    nextOffset: rows.length > 50 ? input.offset + 50 : null,
    cases: rows.slice(0, 50).map(({ ownerId, savedCase, assignedTo, ...row }) => ({
      ...row, assigned: Boolean(assignedTo), assignedToMe: assignedTo === actor.profile.id,
    })),
  });
}));

router.post("/ota/admin/follow-ups/:id", endpoint(async (req, res) => {
  const { profile } = await followupOperator(req);
  const id = z.string().regex(/^(?:[a-f0-9-]{36}|callback-[a-f0-9]{64})$/i).parse(req.params.id);
  const input = z.discriminatedUnion("action", [
    z.object({ action: z.literal("claim"), revision: z.number().int().nonnegative() }),
    z.object({ action: z.literal("release"), revision: z.number().int().nonnegative() }),
    z.object({ action: z.literal("outcome"), outcome: z.enum(["reached", "no_answer", "resolved"]),
      revision: z.number().int().nonnegative(),
      note: z.string().trim().max(500).default("") }),
  ]).parse(req.body);
  const [row] = await followupQueue({ id, offset: 0 });
  if (!row) throw new OtaError("This case is no longer open. Refresh the queue.", 409);
  const changed = await db.transaction(async (tx) => {
    if (row.bookingId) await tx.select({ id: bookings.id }).from(bookings)
      .where(eq(bookings.id, row.bookingId)).for("update");
    if (input.action === "claim" && !row.savedCase) await tx.insert(followups).values({
      id, bookingId: row.bookingId, clerkUserId: row.ownerId, kind: row.kind, trip: row.trip,
    }).onConflictDoNothing();
    const [updated] = await tx.update(followups).set({
      updatedAt: new Date(),
      revision: sql`${followups.revision} + 1`,
      ...(input.action === "claim" ? { assignedTo: profile.id, assignedName: profile.fullName } :
        input.action === "release" ? { assignedTo: null, assignedName: null } :
        { outcome: input.outcome, note: input.note }),
    }).where(and(eq(followups.id, id), eq(followups.revision, input.revision), sql`${followups.outcome} IS DISTINCT FROM 'resolved'`,
      input.action === "claim" ? isNull(followups.assignedTo) :
        profile.role === "super_admin" ? undefined : eq(followups.assignedTo, profile.id),
    )).returning({ id: followups.id });
    return updated;
  });
  if (!changed) throw new OtaError("This case changed. Refresh the queue before trying again.", 409);
  res.json({ updated: true });
}));

router.get(
  "/ota/admin/bookings",
  endpoint(async (req, res) => {
    await identity(req, true);
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(100000)
      .default(0)
      .parse(req.query.offset);
    const rows = await db.query.otaBookingsTable.findMany({
      orderBy: [desc(bookings.createdAt), desc(bookings.id)],
      limit: 100,
      offset,
    });
    res.json({ bookings: rows });
  }),
);
router.get(
  "/ota/admin/bookings/:id",
  endpoint(async (req, res) => {
    await identity(req, true);
    const row = await db.query.otaBookingsTable.findFirst({
      where: eq(bookings.id, String(req.params.id)),
    });
    if (!row) throw new OtaError("Booking not found", 404);
    res.json({ booking: row });
  }),
);
router.get(
  "/ota/admin/bookings/:id/events",
  endpoint(async (req, res) => {
    await identity(req, true);
    res.json({
      events: await db.query.otaEventsTable.findMany({
        where: eq(otaEventsTable.bookingId, String(req.params.id)),
        orderBy: desc(otaEventsTable.createdAt),
        limit: 100,
      }),
    });
  }),
);
router.post(
  "/ota/admin/bookings/:id/reconcile",
  endpoint(async (req, res) => {
    const { userId } = await identity(req, true);
    const row = await db.query.otaBookingsTable.findFirst({
      where: eq(bookings.id, String(req.params.id)),
    });
    if (!row || !row.paidAt) throw new OtaError("Paid booking not found", 404);
    if (row.supplier === "bilalsadasub" || row.supplier === "nuitee") {
      const updated = await refreshBooking(row);
      if (updated.revision === row.revision)
        throw new OtaError(
          "No matching supplier update was found. Review the booking by its transaction reference.",
          409,
        );
      res.json({ success: true });
      return;
    }
    if (row.supplier === "travelport") {
      if (row.status === "refunded")
        throw new OtaError("This booking has already been fully refunded", 409);
      const rawProviderId =
        typeof req.body?.providerId === "string"
          ? req.body.providerId.trim()
          : "";
      const validatedProviderId = rawProviderId
        ? z
            .string()
            .regex(
              /^[A-Za-z0-9-]{4,32}$/,
              "Invalid Travelport reservation locator",
            )
            .parse(rawProviderId)
            .toUpperCase()
        : undefined;
      if (
        row.providerBookingId &&
        validatedProviderId &&
        validatedProviderId !== row.providerBookingId
      )
        throw new OtaError(
          "Checkout is already linked to another supplier reservation",
          409,
        );
      if (!row.providerBookingId && !validatedProviderId)
        throw new OtaError(
          "Enter the verified Travelport reservation locator to reconcile this booking.",
          400,
        );
      const updated = await refreshBooking(row, {
        providerBookingId: validatedProviderId,
      });
      if (updated.revision === row.revision)
        throw new OtaError(
          "No matching supplier update was found. Review the booking by its transaction reference.",
          409,
        );
      await audit(row.id, userId, "booking_reconciled", {
        providerId: updated.providerBookingId,
      });
      res.json({ success: true });
      return;
    }
    const c = modeConfig(
      await getOtaConfig(),
      z.enum(["test", "live"]).parse(row.mode),
    );
    const providerId = id(
      req.body.providerId || row.providerBookingId,
      row.kind === "flight" ? "ord" : "bok",
    );
    if (row.providerBookingId && providerId !== row.providerBookingId)
      throw new OtaError(
        "Checkout is already linked to another supplier reservation",
        409,
      );
    const result = await duffelRequest(
      c,
      row.kind === "flight"
        ? `/air/orders/${providerId}`
        : `/stays/bookings/${providerId}`,
    );
    if (
      result.id !== providerId ||
      (result.live_mode !== undefined &&
        result.live_mode !== (row.mode === "live")) ||
      result.metadata?.ota_booking_id !== row.id ||
      !supplierBookingTotalMatches(result, row)
    )
      throw new OtaError("Provider record does not match this checkout", 409);
    if (row.status === "refunded")
      throw new OtaError("This booking has already been fully refunded", 409);
    const cancelled = !!result.cancelled_at || result.status === "cancelled";
    if (!cancelled && row.status === "cancelled")
      throw new OtaError(
        "This booking already has a recorded cancellation",
        409,
      );
    if (!cancelled && !supplierBookingConfirmed(row.kind, result))
      throw new OtaError("Provider confirmation is incomplete", 409);
    await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(bookings)
        .set({
          revision: sql`${bookings.revision}+1`,
          providerBookingId: result.id,
          providerResult: result,
          status: cancelled ? "cancelled" : "confirmed",
          issue: null,
          notificationSentAt: null,
          notificationAttemptAt: null,
          ...(cancelled
            ? {
                providerNotice:
                  "The supplier has cancelled this reservation. Contact support to review refund options.",
              }
            : {}),
          syncedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(bookings.id, row.id),
            eq(bookings.status, row.status),
            eq(bookings.revision, row.revision),
          ),
        )
        .returning();
      if (!updated)
        throw new OtaError(
          "Booking status changed during verification. Refresh and review the latest status.",
          409,
        );
      await tx.insert(otaEventsTable).values({
        id: randomUUID(),
        bookingId: row.id,
        actor: userId,
        action: "booking_reconciled",
        details: { providerId },
      });
    });
    res.json({ success: true });
  }),
);
router.post(
  "/ota/admin/bookings/:id/refund-record",
  endpoint(async (req, res) => {
    const { userId } = await identity(req, true);
    const input = z
      .object({
        refundId: z.string().regex(/^\d+$/),
        supplierResolved: z.literal(true),
        note: z.string().trim().min(10).max(1000),
      })
      .parse(req.body);
    const row = await db.query.otaBookingsTable.findFirst({
      where: eq(bookings.id, String(req.params.id)),
    });
    if (!row?.paidAt || !["requires_review", "cancelled"].includes(row.status))
      throw new OtaError(
        "Reconcile supplier cancellation/non-booking before recording a refund",
        409,
      );
    const paymentReference = row.paidPaymentReference || row.reference;
    const secret = await otaPaymentKey(row, paymentReference);
    const refund = await paystackRequest(
      `/refund/${input.refundId}`,
      row.mode,
      undefined,
      row.supplier,
      secret,
    );
    const payment = await paystackRequest(
      `/transaction/verify/${encodeURIComponent(paymentReference)}`,
      row.mode,
      undefined,
      row.supplier,
      secret,
    );
    validateRefundPayment(payment, { ...row, reference: paymentReference });
    if (
      String(refund.id) !== input.refundId ||
      refund.status !== "processed" ||
      refund.domain !== row.mode ||
      refund.currency !== "NGN" ||
      Number(refund.amount) !== row.amountKobo ||
      !providerTransactionId(payment.id) ||
      providerTransactionId(refund.transaction?.id ?? refund.transaction) !==
        providerTransactionId(payment.id) ||
      payment.reference !== paymentReference ||
      payment.metadata?.otaBookingId !== row.id
    )
      throw new OtaError(
        "Only a completed full Paystack refund for this transaction can be recorded",
        409,
      );
    await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(bookings)
        .set({
          revision: sql`${bookings.revision}+1`,
          status: "refunded",
          notificationSentAt: null,
          notificationAttemptAt: null,
          refund: {
            id: refund.id,
            amount: refund.amount,
            status: refund.status,
          },
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(bookings.id, row.id),
            eq(bookings.status, row.status),
            eq(bookings.revision, row.revision),
          ),
        )
        .returning();
      if (!updated)
        throw new OtaError(
          "Booking status changed during refund verification. Refresh and reconcile the supplier outcome.",
          409,
        );
      await tx.insert(otaEventsTable).values({
        id: randomUUID(),
        bookingId: row.id,
        actor: userId,
        action: "full_refund_verified",
        details: {
          refundId: refund.id,
          note: input.note,
          supplierResolved: true,
        },
      });
    });
    res.json({ success: true });
  }),
);
router.post(
  "/ota/admin/bookings/:id/check-payment",
  endpoint(async (req, res) => {
    const { userId } = await identity(req, true);
    const row = await db.query.otaBookingsTable.findFirst({
      where: eq(bookings.id, String(req.params.id)),
    });
    if (!row) throw new OtaError("Booking not found", 404);
    const selected = z.string().max(128).optional().parse(req.body?.reference);
    const active = activeOtaPaymentReference(row);
    if (selected && selected !== active && !row.previousPaymentReferences.includes(selected))
      throw new OtaError("This payment reference does not belong to the booking.", 404);
    const reference = selected ?? active;
    const updated = row.status === "payment_pending" || selected
      ? await fulfill(reference, row.id) : row;
    await audit(row.id, userId, "operator_payment_checked", { reference });
    res.json({ booking: updated });
  }),
);
router.post(
  "/ota/admin/bookings/:id/resolve-request",
  endpoint(async (req, res) => {
    const { userId } = await identity(req, true);
    const note = z.string().trim().min(10).max(2000).parse(req.body.note);
    const row = await db.query.otaBookingsTable.findFirst({
      where: eq(bookings.id, String(req.params.id)),
    });
    if (!row?.serviceRequest)
      throw new OtaError("Open service request not found", 404);
    const originalRequest = row.serviceRequest;
    await db.transaction(async (tx) => {
      const [resolved] = await tx
        .update(bookings)
        .set({
          revision: sql`${bookings.revision}+1`,
          serviceRequest: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(bookings.id, row.id),
            eq(bookings.serviceRequest, originalRequest),
          ),
        )
        .returning();
      if (!resolved)
        throw new OtaError(
          "This request changed. Refresh before responding.",
          409,
        );
      await tx.insert(otaEventsTable).values({
        id: randomUUID(),
        bookingId: row.id,
        actor: userId,
        action: "service_request_resolved",
        details: { message: row.serviceRequest, note, customerMessage: note },
      });
    });
    res.json({ success: true });
  }),
);
export default router;
