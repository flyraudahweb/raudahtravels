import {
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useRef,
  type ReactNode,
} from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { Link, useSearch, useLocation } from "wouter";
import { SignInButton, useUser } from "@clerk/react";
import {
  Plane,
  Building2,
  ArrowRight,
  ShieldCheck,
  Loader2,
  SlidersHorizontal,
  ChevronDown,
  Clock3,
} from "lucide-react";
import { Navbar } from "@/components/layout/Navbar";
import { Footer } from "@/components/layout/Footer";
import { CancellationPolicy } from "@/components/CancellationPolicy";
import TravelSearchForm from "./TravelSearchForm";
import TravelComingSoonCard from "./TravelComingSoonCard";
import ExchangeRates from "./ExchangeRates";
import FlightResults, { SearchLoading } from "./FlightResults";
import {
  HotelRateCancellation,
  isCancellationCondition,
} from "./TravelPolicies";
import { flightDurationLabel, flightLegLabel, hasTravelSearch, moveDate, readMultiCityLegs } from "@/lib/travelSearch";
import { destinations, money, ota, travelButton, travelInput } from "@/lib/ota";
import {
  normalizeTravelPublicStatus,
  useOtaVisibility,
  type PublicOtaConfig,
} from "@/lib/otaVisibility";

export function TravelShell({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  useLayoutEffect(() => {
    // Wouter preserves document scroll between pages. A long results list must
    // not leave the next checkout at its footer (or a payment page halfway down).
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  }, [location]);
  return (
    <div className="raudah-surface min-h-[100dvh] bg-[#F6F8FE] print:bg-white">
      <div className="print:hidden">
        <Navbar />
      </div>
      <main className="mx-auto max-w-7xl px-4 pb-[calc(7rem+var(--raudah-safe-bottom))] pt-20 md:px-8 md:pt-24 lg:pb-16 print:m-0 print:max-w-none print:p-0 raudah-page-width">
        {children}
      </main>
      <div className="print:hidden">
        <Footer />
      </div>
    </div>
  );
}
export function ErrorMessage({ message }: { message: string }) {
  return (
    <div
      role="alert"
      className="my-4 rounded-2xl border border-red-200 bg-red-50 p-5 text-sm text-red-800 print:hidden"
    >
      {message}
    </div>
  );
}
export function Loading({
  label = "Loading your travel details…",
}: {
  label?: string;
}) {
  return (
    <div
      role="status"
      className="flex items-center justify-center gap-3 p-16 text-indigo-800"
    >
      <Loader2 className="animate-spin" />
      {label}
    </div>
  );
}
function flightDate(value?: string) {
  const date = value?.slice(0, 10);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return "Date pending";
  return new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
}
export function FlightItinerary({
  offer,
  compact = false,
}: {
  offer: any;
  compact?: boolean;
}) {
  const baggage = offer.baggage_allowances;
  const bagTypes: Record<string, string> = {
    checked: "checked bag",
    cabin: "carry-on bag",
    personal: "personal item",
    equipment: "equipment bag",
  };
  const passengerTypes: Record<string, string> = {
    ADT: "Adult",
    CHD: "Child",
    INF: "Infant",
    ALL: "All travellers",
  };
  return (
    <div className="space-y-4">
      {(offer.slices || []).map((slice: any, i: number) => {
        const segments = slice.segments || [],
          first = segments[0],
          last = segments[segments.length - 1];
        const duration = flightDurationLabel(slice.duration);
        const stops =
          Math.max(0, segments.length - 1) +
          segments.reduce(
            (n: number, segment: any) =>
              n + (segment.technical_stop_count ?? segment.stops?.length ?? 0),
            0,
          );
        return (
          <div
            key={slice.id || i}
            className="min-w-0 rounded-2xl border border-slate-100 bg-slate-50/60 p-4"
          >
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-indigo-700">
                {flightLegLabel(offer, i)}{" "}
                · {flightDate(first?.departing_at)}
              </span>
              <span className="inline-flex items-center gap-1.5 text-slate-500">
                <Clock3 size={12} />
                {duration && `${duration} · `}
                {segments.length
                  ? stops === 0
                    ? "Non-stop"
                    : `${stops} stop${stops > 1 ? "s" : ""}`
                  : "Route details pending"}
              </span>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)_48px_minmax(0,1fr)] items-center gap-2 tabular-nums sm:grid-cols-[minmax(0,1fr)_64px_minmax(0,1fr)]">
              <div>
                <p className="text-2xl font-semibold tracking-tight text-slate-950">
                  {first?.departing_at?.slice(11, 16) || "—"}
                </p>
                <p className="mt-1 text-sm font-bold text-slate-700">
                  {slice.origin?.iata_code || first?.origin?.iata_code}
                </p>
                <p className="mt-1 truncate text-xs text-slate-500">
                  {slice.origin?.city_name || first?.origin?.name}
                </p>
              </div>
              <div className="relative h-px bg-slate-300">
                <Plane
                  size={19}
                  className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 bg-slate-50 px-0.5 text-indigo-500"
                />
              </div>
              <div className="text-right">
                <p className="text-2xl font-semibold tracking-tight text-slate-950">
                  {last?.arriving_at?.slice(11, 16) || "—"}
                </p>
                <p className="mt-1 text-sm font-bold text-slate-700">
                  {slice.destination?.iata_code || last?.destination?.iata_code}
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  {flightDate(last?.arriving_at)}
                </p>
              </div>
            </div>
            {segments.length > 0 && (
              <details
                open={!compact}
                className="mt-4 border-t border-slate-200/70 pt-3"
              >
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-semibold text-indigo-700">
                  Flight details & baggage
                  <ChevronDown size={14} />
                </summary>
                {segments.map((s: any, j: number) => (
                  <div
                    key={s.id || j}
                    className="mt-2 border-l-2 border-indigo-100 pl-4 text-sm"
                  >
                    <p className="font-semibold">
                      {s.marketing_carrier?.name} ·{" "}
                      {s.marketing_carrier_flight_number || ""}
                    </p>
                    {s.operating_carrier?.name &&
                      s.operating_carrier.name !==
                        s.marketing_carrier?.name && (
                        <p className="text-xs text-slate-500">
                          Operated by {s.operating_carrier.name}
                        </p>
                      )}
                    <p>
                      {s.departing_at?.replace("T", " ")} {s.origin?.iata_code}{" "}
                      → {s.arriving_at?.replace("T", " ")}{" "}
                      {s.destination?.iata_code}
                    </p>
                    {(s.origin_terminal || s.destination_terminal) && (
                      <p className="mt-1 text-xs text-slate-500">
                        Departure terminal{" "}
                        {s.origin_terminal || "to be confirmed"} · Arrival
                        terminal {s.destination_terminal || "to be confirmed"}
                      </p>
                    )}
                    {!baggage && (
                      <p className="text-xs text-slate-500">
                        {s.passengers?.[0]?.cabin_class?.replace("_", " ")} ·
                        Baggage:{" "}
                        {(s.passengers?.[0]?.baggages || [])
                          .map(
                            (b: any) =>
                              `${b.quantity} ${(b.type || "bag").replace(/_/g, " ")}`,
                          )
                          .join(", ") || "See fare conditions"}
                      </p>
                    )}
                  </div>
                ))}
                <p className="mt-3 text-[11px] text-slate-500">
                  Times are local to each airport. Check the latest itinerary
                  before travel.
                </p>
              </details>
            )}
          </div>
        );
      })}
      {baggage && (
        <div className="rounded-xl border border-slate-100 p-3 text-sm text-slate-600">
          <h3 className="font-semibold text-slate-900">Included baggage</h3>
          {baggage.included?.length ? (
            <ul className="mt-1 space-y-1">
              {baggage.included.map((item: any, index: number) => {
                const description =
                  item.description ||
                  [
                    item.pieces,
                    bagTypes[item.bagType],
                    item.weightKg == null ? null : `up to ${item.weightKg} kg`,
                  ]
                    .filter((value) => value !== null && value !== undefined)
                    .join(" ");
                return (
                  <li key={index}>
                    {passengerTypes[item.passengerType]} · {description}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-1">
              {[
                baggage.has_carry_on && "Carry-on included",
                baggage.has_checked_bag && "Checked baggage included",
              ]
                .filter(Boolean)
                .join(" · ") ||
                (baggage.has_carry_on === false &&
                baggage.has_checked_bag === false
                  ? "No carry-on or checked baggage is listed as included."
                  : "Check baggage allowances with travel support.")}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
export function RateConditions({
  rate,
  showCancellation = false,
}: {
  rate: any;
  showCancellation?: boolean;
}) {
  const conditions = (rate.conditions || []).filter(
    (condition: { title: string; description: string }) =>
      !isCancellationCondition(condition),
  );
  return (
    <div className="space-y-2 text-sm text-slate-600">
      {rate.board_type && <p>Board: {rate.board_type.replace(/_/g, " ")}</p>}
      {rate.description && <p>{rate.description}</p>}
      {conditions.map(
        (c: { title: string; description: string }, i: number) => (
          <p key={i}>
            <strong>{c.title}</strong> {c.description}
          </p>
        ),
      )}
      {rate.due_at_accommodation_amount &&
        Number(rate.due_at_accommodation_amount) > 0 && (
          <p className="font-semibold text-amber-800">
            Pay separately at the property: {rate.due_at_accommodation_currency}{" "}
            {rate.due_at_accommodation_amount}. This is in addition to the
            online total.
          </p>
        )}
      {showCancellation && (
        <CancellationPolicy>
          <HotelRateCancellation rate={rate} />
        </CancellationPolicy>
      )}
    </div>
  );
}
export default function TravelSearchPage({
  kind,
}: {
  kind: "flight" | "hotel";
}) {
  const search = useSearch(),
    [, navigate] = useLocation(),
    { isSignedIn } = useUser();
  const queryClient = useContext(QueryClientContext);
  const {
    flightsStatus,
    hotelsStatus,
    comingSoonMessage,
    isLoading: visibilityLoading,
  } = useOtaVisibility();
  const cachedConfig = queryClient?.getQueryData<PublicOtaConfig>([
    "ota",
    "public-config",
  ]);
  const resolvedComingSoonMessage =
    typeof cachedConfig?.travelComingSoonMessage === "string" &&
    cachedConfig.travelComingSoonMessage.trim()
      ? cachedConfig.travelComingSoonMessage.trim()
      : comingSoonMessage;
  const activeStatus = kind === "flight" ? flightsStatus : hotelsStatus;
  const [blockedStatus, setBlockedStatus] = useState<
    "coming_soon" | "disabled" | null
  >(null);
  const effectiveStatus =
    activeStatus !== "live" ? activeStatus : (blockedStatus ?? "live");
  const [data, setData] = useState<any[]>([]),
    [loading, setLoading] = useState(() =>
      hasTravelSearch(kind, new URLSearchParams(search)),
    ),
    [error, setError] = useState("");
  const [sort, setSort] = useState("price");
  const [partialAvailability, setPartialAvailability] = useState(false);
  const [rates, setRates] = useState<any>(null),
    [busy, setBusy] = useState("");
  const ratesSection = useRef<HTMLElement>(null);
  const resultsSection = useRef<HTMLElement>(null);
  const revealResults = useRef(false);
  const roomRequest = useRef<AbortController | null>(null);
  const searchRequest = useRef<AbortController | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (loading || !revealResults.current) return;
    revealResults.current = false;
    const frame = requestAnimationFrame(() => {
      resultsSection.current?.focus({ preventScroll: true });
      resultsSection.current?.scrollIntoView({
        block: "start",
        behavior: "instant",
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [loading]);
  useEffect(() => () => roomRequest.current?.abort(), []);
  useEffect(() => {
    if (rates)
      ratesSection.current?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      });
  }, [rates]);
  const query = new URLSearchParams(search),
    hasSearch = hasTravelSearch(kind, query);
  useEffect(() => {
    setBlockedStatus(null);
  }, [kind, search, activeStatus]);
  useEffect(() => {
    roomRequest.current?.abort();
    setRates(null);
    setBusy("");
    setPartialAvailability(false);
    revealResults.current = false;
    if (effectiveStatus !== "live") {
      searchRequest.current?.abort();
      setError("");
      setData([]);
      setLoading(false);
      return;
    }
    if (!hasSearch) {
      setLoading(false);
      setData([]);
      return;
    }
    const abort = new AbortController();
    searchRequest.current = abort;
    setLoading(true);
    setError("");
    setData([]);
    setRates(null);
    const runSearch = async () => {
      if (visibilityLoading && queryClient) {
        const cfg = await queryClient
          .ensureQueryData({
            queryKey: ["ota", "public-config"],
            queryFn: () => ota<PublicOtaConfig>("/config"),
            staleTime: 30_000,
            retry: false,
          })
          .catch(() => undefined);
        if (abort.signal.aborted) return;
        const resolvedStatus = normalizeTravelPublicStatus(
          kind === "flight"
            ? cfg?.flightsPublicStatus
            : cfg?.hotelsPublicStatus,
        );
        if (resolvedStatus !== "live") {
          setBlockedStatus(resolvedStatus);
          setError("");
          return;
        }
      }
      const q = new URLSearchParams(search),
        childAges = q.get("childAges")
          ? q.get("childAges")!.split(",").map(Number)
          : [];
      const city = destinations[Number(q.get("city") || 0)];
      const body =
        kind === "flight"
          ? {
              ...(q.has("leg")
                ? { legs: readMultiCityLegs(q) }
                : {
                    origin: q.get("origin"),
                    destination: q.get("destination"),
                    departureDate: q.get("departureDate"),
                    ...(q.get("returnDate")
                      ? { returnDate: q.get("returnDate") }
                      : {}),
                  }),
              cabinClass: q.get("cabinClass") || "economy",
              adults: Number(q.get("adults") || 1),
              childAges,
            }
          : {
              latitude: city?.lat,
              longitude: city?.lng,
              checkIn: q.get("checkIn"),
              checkOut: q.get("checkOut"),
              rooms: Number(q.get("rooms") || 1),
              adults: Number(q.get("adults") || 1),
              childAges,
              guestNationality: q.get("guestNationality") || "NG",
            };
      const result = await ota(
        `/${kind === "flight" ? "flights" : "hotels"}/search`,
        body,
        undefined,
        abort.signal,
      );
      if (!abort.signal.aborted) {
        revealResults.current = true;
        setPartialAvailability(
          kind === "flight" && result.partialAvailability === true,
        );
        setData(
          kind === "flight"
            ? [
                ...(result.offers || []),
                ...(result.estimatedFares || []).map(
                  (estimate: any, index: number) => ({
                    id: `estimate-${index}`,
                    owner: { name: estimate.airline },
                    pricing: { totalKobo: estimate.estimatedTotalKobo },
                    estimate,
                  }),
                ),
              ]
            : result.results || [],
        );
      }
    };
    runSearch()
      .catch((e: any) => {
        if (!abort.signal.aborted) {
          if (e?.code === "travel_coming_soon") {
            setBlockedStatus("coming_soon");
            setError("");
            return;
          }
          if (e?.code === "travel_disabled") {
            setBlockedStatus("disabled");
            setError("");
            return;
          }
          revealResults.current = true;
          setError(e.message);
        }
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [search, kind, hasSearch, attempt, effectiveStatus]);
  async function viewRates(resultId: string) {
    roomRequest.current?.abort();
    const controller = new AbortController();
    roomRequest.current = controller;
    setBusy(resultId);
    setError("");
    try {
      const data = await ota(
        `/hotels/rates/${resultId}`,
        {},
        undefined,
        controller.signal,
      );
      if (!controller.signal.aborted) setRates(data.result);
    } catch (e: any) {
      if (!controller.signal.aborted) {
        if (e?.code === "travel_coming_soon") {
          setBlockedStatus("coming_soon");
          setError("");
        } else if (e?.code === "travel_disabled") {
          setBlockedStatus("disabled");
          setError("");
        } else {
          setError(e.message);
        }
      }
    } finally {
      if (!controller.signal.aborted) setBusy("");
    }
  }
  async function quote(rateId: string) {
    roomRequest.current?.abort();
    const controller = new AbortController();
    roomRequest.current = controller;
    setBusy(rateId);
    setError("");
    try {
      const { quote } = await ota(
        "/hotels/quotes",
        { rateId },
        undefined,
        controller.signal,
      );
      if (!controller.signal.aborted) navigate(`/hotels/checkout/${quote.id}`);
    } catch (e: any) {
      if (!controller.signal.aborted) {
        if (e?.code === "travel_coming_soon") {
          setBlockedStatus("coming_soon");
          setError("");
        } else if (e?.code === "travel_disabled") {
          setBlockedStatus("disabled");
          setError("");
        } else {
          setError(e.message);
        }
      }
    } finally {
      if (!controller.signal.aborted) setBusy("");
    }
  }
  const results = [...data].sort((a, b) =>
    sort === "price"
      ? a.pricing.totalKobo - b.pricing.totalKobo
      : (b.accommodation?.rating || 0) - (a.accommodation?.rating || 0),
  );
  if (effectiveStatus !== "live") {
    return (
      <TravelShell>
        <div className="mb-7 flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="mb-2 flex items-center gap-2 text-xs font-bold uppercase tracking-[.14em] text-[#2D3199] before:h-0.5 before:w-4 before:bg-[#F46421]">
              Raudah / {kind === "flight" ? "Flights" : "Hotels"}
            </p>
            <h1 className="text-3xl font-bold tracking-tight text-[#1C1F66] md:text-4xl">
              {kind === "flight" ? "Raudah Flights" : "Raudah Hotels"}
            </h1>
          </div>
          <Link
            href="/dashboard/my-trips"
            className="inline-flex min-h-11 items-center rounded-full border border-[#DCE3F0] bg-white px-4 text-sm font-bold text-[#2D3199] hover:border-[#2D3199]"
          >
            Manage my trips →
          </Link>
        </div>
        <TravelComingSoonCard
          kind={kind}
          status={effectiveStatus}
          message={resolvedComingSoonMessage}
        />
      </TravelShell>
    );
  }
  return (
    <TravelShell>
      <div
        className={`${hasSearch ? "mb-4" : "mb-7"} flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-3xl border border-[#DCE3F0] bg-[#F8F9FF] px-5 py-4 sm:px-7 sm:py-6`}
      >
        <div>
          <p className="mb-2 flex items-center gap-2 text-xs font-bold uppercase tracking-[.14em] text-[#2D3199] before:h-0.5 before:w-4 before:bg-[#F46421]">
            Raudah / Explore
          </p>
          <h1
            className={`${hasSearch ? "text-xl md:text-2xl" : "text-3xl md:text-4xl"} font-bold tracking-tight text-[#1C1F66]`}
          >
            {hasSearch
              ? kind === "flight"
                ? "Compare your flight options"
                : "Choose your stay"
              : kind === "flight"
                ? "Your next journey starts here."
                : "Find your place to unwind."}
          </h1>
          {!hasSearch && (
            <p className="mt-3 text-slate-500">
              {kind === "flight"
                ? "Compare available flights and travel with confidence."
                : "Explore available stays, room options and booking conditions."}
            </p>
          )}
        </div>
        <Link
          href="/dashboard/my-trips"
          className="inline-flex min-h-11 items-center rounded-full border border-[#DCE3F0] bg-white px-4 text-sm font-bold text-[#2D3199] hover:border-[#2D3199]"
        >
          Manage my trips →
        </Link>
      </div>
      <TravelSearchForm
        key={`${kind}:${search}`}
        initialKind={kind}
        initial={query}
        compact
        onSearchAgain={() => setAttempt((value) => value + 1)}
      />
      <details className="mt-3 rounded-2xl border border-[#DCE3F0] bg-white px-4">
        <summary className="min-h-11 cursor-pointer py-3 text-sm font-semibold text-slate-600">
          Currency reference rates
        </summary>
        <div className="pb-4">
          <ExchangeRates />
        </div>
      </details>
      <section
        ref={resultsSection}
        tabIndex={-1}
        aria-label={
          kind === "flight" ? "Flight search results" : "Hotel search results"
        }
        className="scroll-mt-[calc(5rem+var(--raudah-safe-top))] outline-none"
      >
        {error && <ErrorMessage message={error} />}
        {partialAvailability && !loading && (
          <p
            role="status"
            className="mt-4 rounded-xl border border-indigo-100 bg-indigo-50 px-4 py-3 text-sm text-slate-700"
          >
            Some fares could not be checked. You can browse the results that
            came through or search again.
          </p>
        )}
        {loading ? (
          <SearchLoading
            query={query}
            kind={kind}
            returnFocusRef={resultsSection}
            onCancel={() => {
              searchRequest.current?.abort();
              revealResults.current = true;
              setLoading(false);
              setError(
                "Search cancelled. You can search again whenever you’re ready.",
              );
            }}
          />
        ) : (
          hasSearch &&
          !error &&
          (kind === "flight" ? (
            <FlightResults
              key={search + attempt}
              offers={data}
              query={query}
              details={(offer) => <FlightItinerary offer={offer} />}
              onDate={(offset) => {
                const next = new URLSearchParams(search);
                next.set(
                  "departureDate",
                  moveDate(query.get("departureDate") || "", offset),
                );
                if (query.get("returnDate"))
                  next.set(
                    "returnDate",
                    moveDate(query.get("returnDate")!, offset),
                  );
                navigate(`/flights/search?${next}`);
              }}
            />
          ) : (
            <>
              <div className="my-6 flex flex-wrap items-center justify-between gap-3">
                <h2 className="font-bold text-slate-800">
                  {results.length} available stays
                </h2>
                <label className="flex items-center gap-3 text-sm">
                  <SlidersHorizontal size={17} />
                  <span className="sr-only">Sort hotels</span>
                  <select
                    aria-label="Sort hotels"
                    className={travelInput}
                    value={sort}
                    onChange={(e) => setSort(e.target.value)}
                  >
                    <option value="price">Lowest price</option>
                    <option value="rating">Highest star rating</option>
                  </select>
                </label>
              </div>
              {!results.length && (
                <div className="rounded-2xl border bg-white p-12 text-center text-slate-500">
                  No available stays for this search. Try different dates or a
                  nearby destination.
                </div>
              )}
              <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
                {results.map((result) => (
                  <article
                    key={result.id}
                    className="flex min-w-0 flex-col overflow-hidden rounded-3xl border border-[#DCE3F0] bg-white shadow-sm transition-shadow hover:shadow-md"
                  >
                    {result.accommodation?.photos?.[0]?.url ? (
                      <img
                        src={result.accommodation.photos[0].url}
                        alt={result.accommodation.name}
                        className="aspect-[16/10] w-full object-cover"
                        loading="lazy"
                      />
                    ) : (
                      <div className="flex aspect-[16/10] items-center justify-center bg-[#EEF0FF]">
                        <Building2 size={48} className="text-indigo-300" />
                      </div>
                    )}
                    <div className="flex flex-1 flex-col gap-3 p-5 wrap-anywhere">
                      <p className="text-sm text-amber-600">
                        {"★".repeat(
                          Math.min(
                            5,
                            Math.floor(result.accommodation?.rating || 0),
                          ),
                        )}
                      </p>
                      <h3 className="text-lg font-bold text-[#1C1F66]">
                        {result.accommodation?.name}
                      </h3>
                      <p className="text-sm text-slate-500">
                        {[
                          result.accommodation?.location?.address?.line_one,
                          result.accommodation?.location?.address?.city_name,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                      <p className="text-xs text-slate-500">
                        {result.check_in_date} → {result.check_out_date} ·{" "}
                        {result.rooms} room(s)
                      </p>
                      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t pt-4">
                        <div>
                          <p className="text-xs text-slate-500">
                            Stay total from
                          </p>
                          <p className="text-xl font-bold text-[#1C1F66] tabular-nums">
                            {money(result.pricing.totalKobo)}
                          </p>
                        </div>
                        <button
                          disabled={!!busy}
                          onClick={() => viewRates(result.id)}
                          className={travelButton}
                        >
                          {busy === result.id ? "Loading…" : "View rooms"}
                        </button>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            </>
          ))
        )}
      </section>
      {rates && (
        <section
          ref={ratesSection}
          className="mt-8 scroll-mt-[calc(5rem+var(--raudah-safe-top))] rounded-3xl border border-[#DCE3F0] bg-white p-4 wrap-anywhere md:p-6"
        >
          {error && <ErrorMessage message={error} />}
          <div className="mb-5 flex items-start justify-between gap-3">
            <div className="min-w-0 wrap-anywhere">
              <p className="text-xs font-bold uppercase tracking-widest text-[#2D3199]">
                Choose your room
              </p>
              <h2 className="text-2xl font-black">
                {rates.accommodation.name}
              </h2>
            </div>
            <button
              onClick={() => {
                roomRequest.current?.abort();
                setBusy("");
                setRates(null);
              }}
              className="min-h-11 shrink-0 whitespace-nowrap rounded-xl border px-4 py-2 text-sm font-semibold text-[#2D3199]"
            >
              Close
            </button>
          </div>
          <p className="mb-5 text-sm text-slate-500">
            {rates.accommodation.description}
          </p>
          {!(rates.accommodation.rooms || []).some(
            (r: any) => r.rates.length,
          ) && (
            <p>
              No supported prepaid rooms remain. Please try another property.
            </p>
          )}
          {rates.accommodation.rooms.map((room: any, i: number) => (
            <div key={i} className="mb-6">
              <h3 className="mb-3 text-lg font-bold">{room.name}</h3>
              {room.rates.map((rate: any) => (
                <div
                  key={rate.id}
                  className="mb-3 grid gap-4 rounded-2xl border border-[#DCE3F0] bg-[#F8F9FF] p-4 sm:p-5 md:grid-cols-[minmax(0,1fr)_auto]"
                >
                  <div>
                    <h4 className="mb-2 font-bold">{rate.name || room.name}</h4>
                    <RateConditions rate={rate} showCancellation />
                  </div>
                  <div>
                    <p className="mb-3 text-xl font-black">
                      {money(rate.pricing.totalKobo)}
                    </p>
                    {isSignedIn ? (
                      <button
                        className={travelButton}
                        disabled={!!busy}
                        onClick={() => quote(rate.id)}
                      >
                        {busy === rate.id ? "Checking…" : "Get final quote"}
                      </button>
                    ) : (
                      <SignInButton mode="modal">
                        <button className={travelButton}>
                          Sign in to continue
                        </button>
                      </SignInButton>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ))}
        </section>
      )}
      <div className="mt-10 flex items-center gap-3 text-sm text-slate-500">
        <ShieldCheck className="shrink-0 text-indigo-500" size={20} />
        Review supplier conditions before payment. Our team can help with
        changes and cancellation requests.
      </div>
    </TravelShell>
  );
}
