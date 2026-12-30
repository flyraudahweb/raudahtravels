import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  travelportCredentialsForMode,
  travelportHotelSearchReady,
  type OtaConfig,
} from "./config";
import { OtaError, price, sameSupplierAmount } from "./provider";
import {
  extractTravelportErrors,
  travelportRequest,
  type TravelportMode,
} from "./travelport";
import type { HotelSearch } from "./nuitee";

export const TRAVELPORT_HOTEL_SEARCH_PREFIX = "tps_";
export const TRAVELPORT_HOTEL_RATE_PREFIX = "tpr_";
export const TRAVELPORT_HOTEL_QUOTE_PREFIX = "tpq_";

type Money = { amount: string; currency: string };

type TravelportHotelStay = {
  mode: TravelportMode;
  chainCode: string;
  propertyCode: string;
  name: string;
  address: string;
  photo?: string;
  rating?: number | null;
  checkIn: string;
  checkOut: string;
  rooms: number;
  adults: number;
  childAges: number[];
  expiresAt: number;
};

type TravelportRateSelection = TravelportHotelStay & {
  catalogOfferingId: string;
  catalogAuthority: string;
  bookingCode: string;
  roomName: string;
  boardType: string;
  totalAmount: string;
  totalCurrency: string;
  cancellationSummary: string;
  conditions: { title: string; description: string }[];
};

type TravelportHotelCheckout = TravelportRateSelection & {
  owner: string;
  termsHash: string;
  verifiedAmount: string;
  verifiedCurrency: string;
  verifiedConditions: { title: string; description: string }[];
  verifiedCancellationSummary: string;
};

type Guest = { given_name: string; family_name: string };
type Contact = { email: string; phone?: string; specialRequests?: string };
type SupplierBooking = {
  id: string;
  mode: string;
  reference: string;
  providerOfferId: string;
  providerBookingId: string | null;
  supplierAmount: string;
  supplierCurrency: string;
  offer: unknown;
};

export type TravelportHotelBookingResult = {
  id: string;
  status: "confirmed" | "cancelled" | "requires_review";
  booking_reference: string;
  locator: string;
  hotelConfirmationCode?: string;
  total_amount?: string;
  total_currency?: string;
  issue?: string;
};

function tokenKey() {
  const secret = process.env.SETTINGS_ENCRYPTION_KEY || "";
  if (!/^[a-f0-9]{64}$/i.test(secret))
    throw new OtaError("Travelport hotel search is unavailable.", 503);
  return Buffer.from(secret, "hex");
}

function seal(prefix: string, value: unknown) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", tokenKey(), iv);
  cipher.setAAD(Buffer.from(prefix));
  const body = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
  ]);
  return `${prefix}${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}

function open<T extends { mode: TravelportMode; expiresAt: number }>(
  config: OtaConfig,
  prefix: string,
  token: string,
  requireModeMatch = true,
): T {
  if (!token.startsWith(prefix))
    throw new OtaError("This hotel offer is invalid. Search again.", 400);
  let data: T;
  try {
    const raw = Buffer.from(token.slice(prefix.length), "base64url");
    if (raw.length <= 28) throw new Error("short");
    const cipher = createDecipheriv(
      "aes-256-gcm",
      tokenKey(),
      raw.subarray(0, 12),
    );
    cipher.setAAD(Buffer.from(prefix));
    cipher.setAuthTag(raw.subarray(12, 28));
    data = JSON.parse(
      Buffer.concat([
        cipher.update(raw.subarray(28)),
        cipher.final(),
      ]).toString("utf8"),
    ) as T;
  } catch {
    throw new OtaError("This hotel offer is invalid. Search again.", 400);
  }
  if (data.expiresAt <= Date.now())
    throw new OtaError("This hotel quote has expired. Search again.", 409);
  if (requireModeMatch && data.mode !== config.travelportMode)
    throw new OtaError("This hotel quote is no longer valid. Search again.", 409);
  return data;
}

function clean(value: unknown, limit = 300) {
  return typeof value === "string"
    ? value
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, limit)
    : "";
}

function money(amount: unknown, currency: unknown): Money | undefined {
  const num = Number(amount);
  if (
    !Number.isFinite(num) ||
    num <= 0 ||
    typeof currency !== "string" ||
    !/^[A-Z]{3}$/.test(currency)
  )
    return undefined;
  return { amount: num.toFixed(2), currency };
}

function nightsBetween(checkIn: string, checkOut: string) {
  const diff = Math.round(
    (Date.parse(checkOut) - Date.parse(checkIn)) / 86400000,
  );
  return Math.max(1, Number.isFinite(diff) ? diff : 1);
}

function buildRoomStayCandidates(
  rooms: number,
  adults: number,
  childAges: number[],
) {
  const roomCount = Math.max(1, rooms);
  const perRoomAdults = Math.floor(adults / roomCount);
  let extraAdults = adults % roomCount;
  const childrenPerRoom: number[][] = Array.from({ length: roomCount }, () => []);
  childAges.forEach((age, index) => {
    childrenPerRoom[index % roomCount].push(age);
  });

  return Array.from({ length: roomCount }, (_, idx) => {
    const roomAdults = perRoomAdults + (extraAdults-- > 0 ? 1 : 0);
    const guestCount: Array<Record<string, unknown>> = [
      {
        "@type": "GuestCount",
        count: Math.max(1, roomAdults),
        ageQualifyingCode: "10",
      },
    ];
    for (const age of childrenPerRoom[idx]) {
      guestCount.push({
        "@type": "GuestCount",
        count: 1,
        age,
        ageQualifyingCode: "8",
      });
    }
    return {
      "@type": "RoomStayCandidate",
      GuestCounts: {
        "@type": "GuestCounts",
        GuestCount: guestCount,
      },
    };
  });
}

function travelportHotelPrice(config: OtaConfig, cost: Money) {
  return price(
    { ...config, hotelMarkupPercent: config.travelportHotelMarkupPercent },
    "hotel",
    cost.amount,
    cost.currency,
  );
}

function formatAddress(addr: any) {
  if (!addr || typeof addr !== "object") return "";
  const lines = Array.isArray(addr.AddressLine) ? addr.AddressLine : [];
  const country =
    typeof addr.Country === "string"
      ? addr.Country
      : addr.Country?.value || addr.Country?.name || "";
  return clean(
    [...lines, addr.City, addr.StateProv?.value || addr.StateProv, country]
      .filter(Boolean)
      .join(", "),
    240,
  );
}

function pickPhoto(images: any): string | undefined {
  if (!Array.isArray(images)) return undefined;
  for (const img of images) {
    const url = typeof img === "string" ? img : img?.value || img?.url;
    if (typeof url === "string" && /^https:\/\//i.test(url)) return url;
  }
  return undefined;
}

function pickRating(ratings: any): number | null {
  if (!Array.isArray(ratings)) return null;
  for (const r of ratings) {
    const val = Number(r?.value);
    if (Number.isFinite(val) && val > 0 && val <= 5) return val;
  }
  return null;
}

function hotelInfo(stay: {
  name: string;
  address: string;
  photo?: string;
  rating?: number | null;
}) {
  return {
    name: stay.name,
    location: { address: { line_one: stay.address } },
    photos:
      stay.photo && /^https:\/\//i.test(stay.photo) ? [{ url: stay.photo }] : [],
    rating: typeof stay.rating === "number" ? stay.rating : null,
  };
}

function extractOfferConditions(terms: any, priceDetail?: any) {
  const conditions: { title: string; description: string }[] = [];
  const descriptions = Array.isArray(terms?.Description) ? terms.Description : [];
  const joinedDesc = clean(descriptions.join(" "), 1200);
  if (joinedDesc) {
    conditions.push({ title: "Rate details", description: joinedDesc });
  }
  const guarantees = Array.isArray(terms?.Guarantee) ? terms.Guarantee : [];
  for (const g of guarantees) {
    const gType = clean(g?.guaranteeType || g?.description);
    if (gType) {
      conditions.push({
        title: "Guarantee policy",
        description: gType.replace(/([a-z])([A-Z])/g, "$1 $2"),
      });
    }
  }
  const penalties = Array.isArray(terms?.CancelPenalty)
    ? terms.CancelPenalty
    : [];
  let refundable = true;
  for (const p of penalties) {
    if (p?.nonRefundableInd === true || p?.refundable === "No") {
      refundable = false;
    }
    const deadline = clean(
      p?.Deadline?.SpecificDate ||
        p?.Deadline?.OffsetTimeUnit ||
        p?.deadline ||
        "",
    );
    const percent = p?.Penalty?.Percent?.value ?? p?.percent;
    const amount = p?.Penalty?.Amount?.value ?? p?.amount;
    const currency = p?.Penalty?.Amount?.code ?? p?.currency ?? "";
    const parts = [
      p?.nonRefundableInd ? "Non-refundable" : "",
      deadline ? `Deadline: ${deadline}` : "",
      percent ? `Penalty: ${percent}%` : "",
      amount ? `Penalty: ${currency} ${amount}`.trim() : "",
    ].filter(Boolean);
    if (parts.length) {
      conditions.push({
        title: "Cancellation fee",
        description: parts.join(" · "),
      });
    }
  }
  const taxes = priceDetail?.TotalTaxes;
  const currency = priceDetail?.CurrencyCode?.value;
  if (Number(taxes) > 0 && currency) {
    conditions.push({
      title: "Taxes & fees",
      description: `Included/quoted taxes: ${currency} ${Number(taxes).toFixed(2)}`,
    });
  }
  const cancellationSummary = !refundable
    ? "Non-refundable rate. The hotel may retain the payment if you cancel."
    : penalties.length > 0
      ? "Refundable subject to the hotel’s cancellation deadline and terms."
      : "Confirm cancellation terms with support before cancelling.";
  return { conditions, cancellationSummary };
}

function requireTravelportHotels(config: OtaConfig) {
  if (!travelportHotelSearchReady(config)) {
    throw new OtaError("Travelport hotel search is unavailable.", 503);
  }
}

export async function searchTravelportHotels(
  config: OtaConfig,
  input: HotelSearch,
) {
  requireTravelportHotels(config);
  const mode = config.travelportMode;
  const nights = nightsBetween(input.checkIn, input.checkOut);
  const candidates = buildRoomStayCandidates(
    input.rooms,
    input.adults,
    input.childAges,
  );

  const payload = await travelportRequest(
    config,
    mode,
    "/hotel/search/properties/search",
    {
      method: "POST",
      versionHeaders: "both",
      timeout: 25_000,
      body: {
        PropertiesQuerySearch: {
          "@type": "PropertiesQuerySearch",
          CheckInDate: input.checkIn,
          CheckOutDate: input.checkOut,
          RoomStayCandidate: candidates,
          SearchBy: {
            "@type": "SearchByGeoLocation",
            SearchRadius: { value: 15, unitOfDistance: "Kilometers" },
            Latitude: input.latitude,
            Longitude: input.longitude,
          },
          HotelSearchModifiers: {
            "@type": "HotelSearchModifiers",
            availableHotelsOnlyInd: true,
          },
        },
      },
    },
  );

  const items: any[] =
    payload?.PropertiesResponse?.Properties?.PropertyInfo || [];
  if (!Array.isArray(items)) return [];

  return items
    .flatMap((item) => {
      if (item?.availability !== "Open") return [];
      const prop = item?.Property;
      const pk = prop?.PropertyKey;
      const chainCode = clean(pk?.chainCode, 12);
      const propertyCode = clean(pk?.propertyCode, 32);
      const name = clean(prop?.name, 160);
      if (!chainCode || !propertyCode || !name) return [];

      const lowest = item?.LowestAvailableRate;
      const nightly = money(lowest?.value, lowest?.code);
      if (!nightly || !config.rates[nightly.currency]) return [];

      const stayTotal: Money = {
        amount: (Number(nightly.amount) * nights * input.rooms).toFixed(2),
        currency: nightly.currency,
      };
      const pricing = travelportHotelPrice(config, stayTotal);
      const stay: TravelportHotelStay = {
        mode,
        chainCode,
        propertyCode,
        name,
        address: formatAddress(prop?.Address),
        photo: pickPhoto(prop?.Image),
        rating: pickRating(prop?.Rating),
        checkIn: input.checkIn,
        checkOut: input.checkOut,
        rooms: input.rooms,
        adults: input.adults,
        childAges: input.childAges,
        expiresAt: Date.now() + 15 * 60000,
      };

      return [
        {
          id: seal(TRAVELPORT_HOTEL_SEARCH_PREFIX, stay),
          supplier: "travelport" as const,
          accommodation: hotelInfo(stay),
          check_in_date: input.checkIn,
          check_out_date: input.checkOut,
          rooms: input.rooms,
          pricing,
          cheapest_rate_total_amount: stayTotal.amount,
          cheapest_rate_currency: stayTotal.currency,
        },
      ];
    })
    .sort((a, b) => a.pricing.totalKobo - b.pricing.totalKobo);
}

export async function getTravelportHotelRates(
  config: OtaConfig,
  token: string,
) {
  requireTravelportHotels(config);
  const stay = open<TravelportHotelStay>(
    config,
    TRAVELPORT_HOTEL_SEARCH_PREFIX,
    token,
  );
  const candidates = buildRoomStayCandidates(
    stay.rooms,
    stay.adults,
    stay.childAges,
  );

  const payload = await travelportRequest(
    config,
    stay.mode,
    "/hotel/availability/catalogofferingshospitality",
    {
      method: "POST",
      versionHeaders: "both",
      timeout: 25_000,
      body: {
        CatalogOfferingsQueryRequest: {
          "@type": "CatalogOfferingsQueryRequest",
          CatalogOfferingsRequest: [
            {
              "@type": "CatalogOfferingsRequestHospitality",
              verboseResponseInd: true,
              StayDates: { start: stay.checkIn, end: stay.checkOut },
              HotelSearchCriterion: {
                "@type": "HotelSearchCriterion",
                numberOfRooms: stay.rooms,
                PropertyRequest: [
                  {
                    "@type": "PropertyRequest",
                    PropertyKey: {
                      chainCode: stay.chainCode,
                      propertyCode: stay.propertyCode,
                    },
                  },
                ],
                RoomStayCandidates: { RoomStayCandidate: candidates },
              },
            },
          ],
        },
      },
    },
  );

  const offerings: any[] =
    payload?.CatalogOfferingsHospitalityResponse?.CatalogOfferings
      ?.CatalogOffering || [];

  const rates = (Array.isArray(offerings) ? offerings : [])
    .flatMap((offering, index) => {
      const catalogOfferingId = clean(
        offering?.Identifier?.value || offering?.id,
        240,
      );
      if (!catalogOfferingId) return [];
      const catalogAuthority = clean(offering?.Identifier?.authority, 32) || "TVPT";
      const product = offering?.ProductOptions?.[0]?.Product?.[0];
      const priceDetail = offering?.Price;
      const cost = money(
        priceDetail?.TotalPrice ?? priceDetail?.Base,
        priceDetail?.CurrencyCode?.value,
      );
      if (!cost || !config.rates[cost.currency]) return [];

      const terms = offering?.TermsAndConditions;
      const roomDesc =
        clean(product?.RoomType?.Description?.value, 180) ||
        clean(
          Array.isArray(terms?.Description) ? terms.Description.join(" ") : "",
          180,
        ) ||
        `Room option ${index + 1}`;
      const boardType = terms?.MealsIncluded?.breakfastInd
        ? "Breakfast Included"
        : "Room Only";
      const bookingCode = clean(product?.bookingCode, 64);
      const { conditions, cancellationSummary } = extractOfferConditions(
        terms,
        priceDetail,
      );

      const selection: TravelportRateSelection = {
        ...stay,
        expiresAt: Date.now() + 15 * 60000,
        catalogOfferingId,
        catalogAuthority,
        bookingCode,
        roomName: roomDesc,
        boardType,
        totalAmount: cost.amount,
        totalCurrency: cost.currency,
        cancellationSummary,
        conditions,
      };

      return [
        {
          id: seal(TRAVELPORT_HOTEL_RATE_PREFIX, selection),
          name: roomDesc,
          board_type: boardType,
          conditions,
          cancellation_summary: cancellationSummary,
          total_amount: cost.amount,
          total_currency: cost.currency,
          pricing: travelportHotelPrice(config, cost),
        },
      ];
    })
    .sort((a, b) => a.pricing.totalKobo - b.pricing.totalKobo);

  return {
    id: token,
    supplier: "travelport" as const,
    accommodation: {
      ...hotelInfo(stay),
      description: "",
      rooms: [
        {
          name: "Available rates",
          rates,
        },
      ],
    },
  };
}

function buildQuoteOutput(
  config: OtaConfig,
  checkout: TravelportHotelCheckout,
  token: string,
) {
  const cost: Money = {
    amount: checkout.verifiedAmount,
    currency: checkout.verifiedCurrency,
  };
  return {
    quote: {
      id: token,
      supplier: "travelport" as const,
      mode: checkout.mode,
      expires_at: new Date(checkout.expiresAt).toISOString(),
      total_amount: cost.amount,
      total_currency: cost.currency,
      check_in_date: checkout.checkIn,
      check_out_date: checkout.checkOut,
      rooms: checkout.rooms,
      guests: Array.from({ length: checkout.rooms }, (_, idx) => ({
        id: `room-${idx + 1}`,
      })),
      accommodation: {
        ...hotelInfo(checkout),
        rooms: [
          {
            name: checkout.roomName,
            rates: [
              {
                name: checkout.roomName,
                board_type: checkout.boardType,
                conditions: checkout.verifiedConditions,
                cancellation_summary: checkout.verifiedCancellationSummary,
              },
            ],
          },
        ],
      },
      travelportHotel: {
        chainCode: checkout.chainCode,
        propertyCode: checkout.propertyCode,
        catalogOfferingId: checkout.catalogOfferingId,
        catalogAuthority: checkout.catalogAuthority,
        bookingCode: checkout.bookingCode,
      },
    },
    pricing: travelportHotelPrice(config, cost),
  };
}

export async function createTravelportHotelQuote(
  config: OtaConfig,
  rateToken: string,
  owner: string,
) {
  requireTravelportHotels(config);
  const rate = open<TravelportRateSelection>(
    config,
    TRAVELPORT_HOTEL_RATE_PREFIX,
    rateToken,
  );

  const rulesPayload = await travelportRequest(
    config,
    rate.mode,
    "/hotel/rules/offershospitality/buildfromcatalogoffering",
    {
      method: "POST",
      versionHeaders: "both",
      timeout: 25_000,
      body: {
        OfferQueryBuildFromCatalogOffering: {
          "@type": "OfferQueryBuildFromCatalogOffering",
          BuildFromCatalogOfferingHospitality: {
            "@type": "BuildFromCatalogOfferingHospitality",
            CatalogOfferingIdentifier: {
              value: rate.catalogOfferingId,
              authority: rate.catalogAuthority || "TVPT",
            },
          },
        },
      },
    },
  );

  const rulesErrors = extractTravelportErrors(rulesPayload);
  if (rulesErrors.length > 0) {
    throw new OtaError(
      `Travelport rejected the hotel rate verification: ${rulesErrors[0]}`,
      409,
    );
  }

  const offer = rulesPayload?.OfferHospitalityResponse?.Offer;
  const priceDetail = offer?.Price;
  const verifiedCost = money(
    priceDetail?.TotalPrice ?? priceDetail?.Base,
    priceDetail?.CurrencyCode?.value,
  );
  if (!verifiedCost) {
    throw new OtaError(
      "Travelport did not return a verified hotel price. Search again.",
      502,
    );
  }

  if (!config.rates[verifiedCost.currency]) {
    throw new OtaError(
      `Travelport returned an unsupported hotel currency (${verifiedCost.currency}).`,
      502,
    );
  }

  const offerTerms = offer?.TermsAndConditionsFull?.[0] || offer?.TermsAndConditions;
  const extracted = extractOfferConditions(offerTerms, priceDetail);
  const verifiedConditions = extracted.conditions.length
    ? extracted.conditions
    : rate.conditions;
  const verifiedCancellationSummary =
    extracted.conditions.length > 0
      ? extracted.cancellationSummary
      : rate.cancellationSummary;

  const termsHash = createHash("sha256")
    .update(
      JSON.stringify({
        cost: verifiedCost,
        conditions: verifiedConditions,
        cancellationSummary: verifiedCancellationSummary,
      }),
    )
    .digest("base64url");

  const checkout: TravelportHotelCheckout = {
    ...rate,
    owner,
    termsHash,
    verifiedAmount: verifiedCost.amount,
    verifiedCurrency: verifiedCost.currency,
    verifiedConditions,
    verifiedCancellationSummary,
    expiresAt: Date.now() + 15 * 60000,
  };

  const token = seal(TRAVELPORT_HOTEL_QUOTE_PREFIX, checkout);
  return buildQuoteOutput(config, checkout, token);
}

// Re-prices a saved checkout just before payment so a stale or changed hotel
// rate is never charged. Returns the fresh supplier total.
export async function verifyTravelportHotelBookingOffer(
  config: OtaConfig,
  row: { mode: string; offer: unknown; providerOfferId: string },
) {
  const mode: TravelportMode = row.mode === "live" ? "live" : "test";
  const tp = (row.offer as any)?.travelportHotel || {};
  const catalogOfferingId = clean(
    tp.catalogOfferingId || row.providerOfferId,
    240,
  );
  if (!catalogOfferingId)
    throw new OtaError(
      "This hotel offer is no longer available. Search again before paying.",
      409,
    );
  let payload: any;
  try {
    payload = await travelportRequest(
      config,
      mode,
      "/hotel/rules/offershospitality/buildfromcatalogoffering",
      {
        method: "POST",
        versionHeaders: "both",
        timeout: 25_000,
        body: {
          OfferQueryBuildFromCatalogOffering: {
            "@type": "OfferQueryBuildFromCatalogOffering",
            BuildFromCatalogOfferingHospitality: {
              "@type": "BuildFromCatalogOfferingHospitality",
              CatalogOfferingIdentifier: {
                value: catalogOfferingId,
                authority: clean(tp.catalogAuthority, 32) || "TVPT",
              },
            },
          },
        },
      },
    );
  } catch (error) {
    if (error instanceof OtaError && error.status >= 500)
      throw new OtaError(
        "This hotel offer is no longer available. Search again before paying.",
        409,
      );
    throw error;
  }
  const errors = extractTravelportErrors(payload);
  if (errors.length > 0)
    throw new OtaError(
      "This hotel offer is no longer available. Search again before paying.",
      409,
    );
  const priceDetail = payload?.OfferHospitalityResponse?.Offer?.Price;
  const cost = money(
    priceDetail?.TotalPrice ?? priceDetail?.Base,
    priceDetail?.CurrencyCode?.value,
  );
  if (!cost)
    throw new OtaError(
      "This hotel offer is no longer available. Search again before paying.",
      409,
    );
  return cost;
}

export async function readTravelportHotelQuote(
  config: OtaConfig,
  quoteToken: string,
  owner: string,
) {
  requireTravelportHotels(config);
  const checkout = open<TravelportHotelCheckout>(
    config,
    TRAVELPORT_HOTEL_QUOTE_PREFIX,
    quoteToken,
  );
  if (checkout.owner !== owner) {
    throw new OtaError("This hotel quote belongs to another session.", 403);
  }
  return buildQuoteOutput(config, checkout, quoteToken);
}

export async function verifyTravelportHotelQuote(
  config: OtaConfig,
  quoteToken: string,
  owner: string,
) {
  const { quote, pricing } = await readTravelportHotelQuote(
    config,
    quoteToken,
    owner,
  );
  const checkout = open<TravelportHotelCheckout>(
    config,
    TRAVELPORT_HOTEL_QUOTE_PREFIX,
    quoteToken,
  );
  const liveCost = await verifyTravelportHotelBookingOffer(config, {
    mode: checkout.mode,
    offer: quote,
    providerOfferId: checkout.catalogOfferingId,
  });
  if (
    !sameSupplierAmount(liveCost.amount, checkout.verifiedAmount) ||
    liveCost.currency !== checkout.verifiedCurrency ||
    !sameSupplierAmount(quote.total_amount, checkout.verifiedAmount) ||
    quote.total_currency !== checkout.verifiedCurrency
  ) {
    throw new OtaError(
      "The hotel rate changed. Search again and review the updated offer.",
      409,
    );
  }
  return {
    quote,
    pricing,
    mode: checkout.mode,
    providerOfferId: checkout.catalogOfferingId,
    supplierAmount: liveCost.amount,
    supplierCurrency: liveCost.currency,
    expiresAt: new Date(checkout.expiresAt),
  };
}

export async function bookTravelportHotel(
  config: OtaConfig,
  booking: SupplierBooking,
  guests: Guest[],
  contact: Contact,
): Promise<TravelportHotelBookingResult> {
  const mode: TravelportMode = booking.mode === "live" ? "live" : "test";
  const offer = booking.offer as any;
  const tp = offer?.travelportHotel || {};
  const catalogOfferingId = clean(
    tp.catalogOfferingId || booking.providerOfferId,
    240,
  );
  if (!catalogOfferingId) {
    throw new OtaError(
      "Missing Travelport hotel catalog offering identifier.",
      400,
    );
  }

  const verifiedCost = await verifyTravelportHotelBookingOffer(config, booking);
  if (
    verifiedCost.currency !== booking.supplierCurrency ||
    !sameSupplierAmount(verifiedCost.amount, booking.supplierAmount)
  ) {
    throw new OtaError(
      "The hotel rate changed after payment. Reconciliation is required.",
      409,
    );
  }

  const travelers = (guests.length ? guests : [{ given_name: "Guest", family_name: "Traveler" }]).map(
    (g, idx) => ({
      "@type": "Traveler",
      id: `trav_${idx + 1}`,
      PersonName: {
        "@type": "PersonName",
        Given: clean(g.given_name, 60) || "Guest",
        Surname: clean(g.family_name, 60) || "Traveler",
      },
      ...(contact.email
        ? { Email: [{ "@type": "Email", value: contact.email }] }
        : {}),
      ...(contact.phone
        ? {
            Telephone: [
              {
                "@type": "Telephone",
                phoneNumber: contact.phone.replace(/[^\d]/g, "").slice(-10) || "8000000000",
                countryAccessCode: "234",
              },
            ],
          }
        : {}),
    }),
  );

  const response = await travelportRequest(
    config,
    mode,
    "/hotel/book/reservations/build",
    {
      method: "POST",
      versionHeaders: "both",
      timeout: 35_000,
      body: {
        ReservationQueryBuild: {
          "@type": "ReservationQueryBuild",
          ReservationBuild: {
            "@type": "ReservationBuildFromCatalogOffering",
            BuildFromCatalogOfferingHospitality: {
              "@type": "BuildFromCatalogOfferingHospitality",
              CatalogOfferingIdentifier: {
                value: catalogOfferingId,
                authority: clean(tp.catalogAuthority, 32) || "TVPT",
              },
              NumberOfRooms: Number(offer?.rooms) || 1,
              Traveler: travelers,
            },
          },
        },
      },
    },
  );

  const responseErrors = extractTravelportErrors(response);
  if (responseErrors.length > 0) {
    throw new OtaError(
      `Travelport rejected the hotel reservation: ${responseErrors[0]}`,
      502,
    );
  }

  const reservation = response?.ReservationResponse?.Reservation;
  if (!reservation || typeof reservation !== "object") {
    throw new OtaError(
      "Travelport did not return a hotel reservation record. Reconciliation is required.",
      502,
    );
  }

  const locator = clean(
    reservation?.Identifier?.value ||
      reservation?.Receipt?.[0]?.Confirmation?.Locator?.value,
    64,
  );
  const hotelConfirmationCode = clean(
    reservation?.Receipt?.[0]?.Confirmation?.Locator?.value ||
      reservation?.Offer?.[0]?.Product?.[0]?.confirmationNumber,
    64,
  );

  if (!locator) {
    throw new OtaError(
      "Travelport did not return a hotel reservation locator. Reconciliation is required.",
      502,
    );
  }

  const bookedPriceDetail = reservation?.Offer?.[0]?.Price;
  const bookedCost = money(
    bookedPriceDetail?.TotalPrice ?? bookedPriceDetail?.Base,
    bookedPriceDetail?.CurrencyCode?.value,
  );
  const priceNeedsReview = Boolean(
    bookedCost &&
      (bookedCost.currency !== booking.supplierCurrency ||
        (!sameSupplierAmount(bookedCost.amount, booking.supplierAmount) &&
          Number(bookedCost.amount) > Number(booking.supplierAmount))),
  );

  if (priceNeedsReview || !hotelConfirmationCode) {
    return {
      id: locator,
      status: "requires_review",
      booking_reference: hotelConfirmationCode || locator,
      locator,
      hotelConfirmationCode: hotelConfirmationCode || undefined,
      ...(bookedCost ? { total_amount: bookedCost.amount, total_currency: bookedCost.currency } : {}),
      issue: priceNeedsReview
        ? "The confirmed Travelport hotel total needs review against the paid amount."
        : "Check the hotel confirmation number before issuing a voucher.",
    };
  }

  return {
    id: locator,
    status: "confirmed",
    booking_reference: hotelConfirmationCode || locator,
    locator,
    hotelConfirmationCode: hotelConfirmationCode || undefined,
    ...(bookedCost
      ? { total_amount: bookedCost.amount, total_currency: bookedCost.currency }
      : {}),
  };
}

export async function lookupTravelportHotelBooking(
  config: OtaConfig,
  row: {
    id?: string;
    mode: string;
    providerBookingId: string | null;
    reference: string;
    supplierAmount?: string;
    supplierCurrency?: string;
    travellers?: unknown;
    offer?: unknown;
  },
  options?: { requireMatch?: boolean },
): Promise<TravelportHotelBookingResult | null> {
  if (!row.providerBookingId) return null;
  const mode: TravelportMode = row.mode === "live" ? "live" : "test";
  const response = await travelportRequest(
    config,
    mode,
    `/hotel/book/reservations/${encodeURIComponent(row.providerBookingId)}`,
    {
      method: "GET",
      versionHeaders: "both",
      timeout: 20_000,
    },
  );
  const errors = extractTravelportErrors(response);
  if (errors.length > 0) {
    throw new OtaError(
      `Travelport returned an error looking up the hotel reservation: ${errors[0]}`,
      502,
    );
  }
  const reservation = response?.ReservationResponse?.Reservation;
  if (!reservation || typeof reservation !== "object") {
    throw new OtaError(
      "Travelport returned an incomplete hotel reservation record.",
      502,
    );
  }
  const cancelled = Boolean(
    reservation?.Receipt?.some?.(
      (r: any) =>
        String(r?.["@type"] || "").toLowerCase().includes("cancel") ||
        ["cancelled", "canceled"].includes(
          String(r?.Confirmation?.status || "").toLowerCase(),
        ),
    ),
  );
  const priceDetail = reservation?.Offer?.[0]?.Price;
  const cost = money(
    priceDetail?.TotalPrice ?? priceDetail?.Base,
    priceDetail?.CurrencyCode?.value,
  );
  const hotelConfirmationCode = clean(
    reservation?.Receipt?.[0]?.Confirmation?.Locator?.value ||
      reservation?.Offer?.[0]?.Product?.[0]?.confirmationNumber,
    64,
  );
  const reservationLocator =
    clean(reservation?.Identifier?.value, 64) || row.providerBookingId;

  if (reservationLocator.toUpperCase() !== row.providerBookingId.toUpperCase())
    throw new OtaError("Hotel reservation locator does not match this checkout", 409);
  if (options?.requireMatch) {
    const reservationSurnames = (
      Array.isArray(reservation?.Traveler) ? reservation.Traveler : []
    )
      .map((t: any) =>
        typeof t?.PersonName?.Surname === "string"
          ? t.PersonName.Surname.trim().toUpperCase()
          : "",
      )
      .filter(Boolean);
    const expectedSurnames = (
      Array.isArray(row.travellers) ? (row.travellers as any[]) : []
    )
      .map((t: any) =>
        typeof t?.family_name === "string"
          ? t.family_name.trim().toUpperCase()
          : "",
      )
      .filter(Boolean);
    const surnamesMatched =
      reservationSurnames.length > 0 &&
      expectedSurnames.length > 0 &&
      expectedSurnames.every((surname) => reservationSurnames.includes(surname));
    if (
      reservationSurnames.length > 0 &&
      expectedSurnames.length > 0 &&
      !surnamesMatched
    ) {
      throw new OtaError("Provider hotel guests do not match this checkout", 409);
    }

    const tp = (row.offer as any)?.travelportHotel;
    const product = reservation?.Offer?.[0]?.Product?.[0];
    const pk = product?.PropertyKey;
    const propertyPresent = Boolean(pk?.chainCode || pk?.propertyCode);
    const propertyMatched = Boolean(
      propertyPresent &&
        tp?.chainCode &&
        tp?.propertyCode &&
        String(pk?.chainCode).toUpperCase() === String(tp.chainCode).toUpperCase() &&
        String(pk?.propertyCode).toUpperCase() === String(tp.propertyCode).toUpperCase(),
    );
    if (propertyPresent && tp?.chainCode && tp?.propertyCode && !propertyMatched) {
      throw new OtaError("Provider hotel property does not match this checkout", 409);
    }

    const dateRange = product?.DateRange;
    const expectedCheckIn = (row.offer as any)?.check_in_date;
    const expectedCheckOut = (row.offer as any)?.check_out_date;
    if (
      dateRange &&
      ((dateRange.start && expectedCheckIn && dateRange.start !== expectedCheckIn) ||
        (dateRange.end && expectedCheckOut && dateRange.end !== expectedCheckOut))
    ) {
      throw new OtaError("Provider hotel stay dates do not match this checkout", 409);
    }

    if (!surnamesMatched || !propertyMatched || !expectedCheckIn || !expectedCheckOut ||
        dateRange?.start !== expectedCheckIn || dateRange?.end !== expectedCheckOut) {
      throw new OtaError(
        "Provider hotel record could not be correlated to this checkout",
        409,
      );
    }

    if (
      row.supplierAmount &&
      row.supplierCurrency &&
      (!cost ||
        cost.currency !== row.supplierCurrency ||
        !sameSupplierAmount(cost.amount, row.supplierAmount))
    ) {
      throw new OtaError(
        "Provider hotel record total does not match this checkout",
        409,
      );
    }
  }

  const priceNeedsReview = Boolean(
    !cancelled &&
      cost &&
      row.supplierAmount &&
      row.supplierCurrency &&
      (cost.currency !== row.supplierCurrency ||
        (!sameSupplierAmount(cost.amount, row.supplierAmount) &&
          Number(cost.amount) > Number(row.supplierAmount))),
  );

  return {
    id: reservationLocator,
    status: cancelled
      ? "cancelled"
      : priceNeedsReview || !hotelConfirmationCode
        ? "requires_review"
        : "confirmed",
    booking_reference: hotelConfirmationCode || reservationLocator,
    locator: reservationLocator,
    ...(hotelConfirmationCode ? { hotelConfirmationCode } : {}),
    ...(cost ? { total_amount: cost.amount, total_currency: cost.currency } : {}),
    ...(!cancelled && (priceNeedsReview || !hotelConfirmationCode)
      ? { issue: priceNeedsReview
          ? "The confirmed Travelport hotel total needs review against the paid amount."
          : "Check the hotel confirmation number before issuing a voucher." }
      : {}),
  };
}

export async function cancelTravelportHotelBooking(
  config: OtaConfig,
  row: { mode: string; providerBookingId: string | null; reference: string },
) {
  if (!row.providerBookingId) {
    throw new OtaError("Missing Travelport hotel reservation locator.", 400);
  }
  const mode: TravelportMode = row.mode === "live" ? "live" : "test";
  const response = await travelportRequest(
    config,
    mode,
    `/hotel/book/reservations/${encodeURIComponent(row.providerBookingId)}`,
    {
      method: "DELETE",
      versionHeaders: "both",
      timeout: 25_000,
    },
  );
  const reservation = response?.ReservationResponse?.Reservation;
  if (extractTravelportErrors(response).length ||
      clean(reservation?.Identifier?.value, 64).toUpperCase() !== row.providerBookingId.toUpperCase() ||
      !reservation?.Receipt?.some?.((r: any) => r?.["@type"] === "ReceiptCancellation")) {
    throw new OtaError("Hotel cancellation unconfirmed. Retrieve the reservation before any further action.", 502);
  }
  return {
    id: row.providerBookingId,
    status: "cancelled" as const,
    booking_reference: row.providerBookingId,
    locator: row.providerBookingId,
  };
}

export async function checkTravelportHotelsConnection(
  config: OtaConfig,
  overrideMode?: TravelportMode,
) {
  const mode = overrideMode ?? config.travelportMode;
  const creds = travelportCredentialsForMode(config, mode);
  if (!creds) {
    throw new OtaError(
      `Travelport ${mode === "live" ? "production" : "pre-production"} credentials are not saved.`,
      400,
    );
  }
  const checkIn = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const checkOut = new Date(Date.now() + 32 * 86400000).toISOString().slice(0, 10);
  const payload = await travelportRequest(
    config,
    mode,
    "/hotel/search/properties/search",
    {
      method: "POST",
      versionHeaders: "both",
      timeout: 20_000,
      body: {
        PropertiesQuerySearch: {
          "@type": "PropertiesQuerySearch",
          CheckInDate: checkIn,
          CheckOutDate: checkOut,
          RoomStayCandidate: buildRoomStayCandidates(1, 2, []),
          SearchBy: {
            "@type": "SearchByGeoLocation",
            SearchRadius: { value: 15, unitOfDistance: "Kilometers" },
            Latitude: 21.4225,
            Longitude: 39.8262,
          },
          HotelSearchModifiers: {
            "@type": "HotelSearchModifiers",
            availableHotelsOnlyInd: true,
          },
        },
      },
    },
  );
  const items: any[] =
    payload?.PropertiesResponse?.Properties?.PropertyInfo || [];
  const openCount = Array.isArray(items)
    ? items.filter((p) => p?.availability === "Open").length
    : 0;
  return {
    ok: true,
    mode,
    openPropertiesSampled: openCount,
    totalPropertiesSampled: Array.isArray(items) ? items.length : 0,
  };
}
