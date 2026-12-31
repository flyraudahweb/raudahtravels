import { needsFlightReview } from "@/lib/package-registration";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { ArrowRight, CalendarDays, IdCard, QrCode, UserRound } from "lucide-react";
import { useGetDashboardSummary, useGetProfile, useListBookings, type Booking } from "@workspace/api-client-react";
import { DigitalPilgrimCard } from "@/components/nusuk/DigitalPilgrimCard";
import { JourneyStepper } from "@/components/nusuk/JourneyStepper";
import { portraitUrl } from "@/lib/portrait";
import { usePilgrimVisas } from "./DashboardVisa";
import LoadError from "./LoadError";

// The summary includes the portrait and passport state; the booking list includes the selected flight.
type Trip = Booking & {
  reference?: string;
  fullName?: string;
  nationality?: string;
  profilePhotoUrl?: string;
  passportCopyUrl?: string;
  passportStatus?: string;
  ticketDocumentUrl?: string;
  packageDateId?: string;
  packageDate?: { outbound?: string; returnDate?: string; airline?: string | null };
};

const steps = ["Booking", "Payment", "Passport", "Visa", "Ticket", "Final check"].map(label => ({ label }));
const cardPath = (id: string) => "/dashboard/card/" + encodeURIComponent(id);
const money = (amount: number) => "₦" + amount.toLocaleString("en-NG");
function day(value?: string | null) {
  if (!value) return undefined;
  const time = Date.parse(value.slice(0, 10) + "T00:00:00Z");
  return Number.isFinite(time) ? time : undefined;
}
function departure(trip: Trip) {
  return day(trip.packageDate?.outbound ?? (trip.packageDateId ? undefined : trip.package?.departureDate));
}
export function showDate(trip: Trip) {
  const date = departure(trip);
  return date ? new Date(date).toLocaleDateString("en-GB", { timeZone:"UTC", day:"numeric", month:"short", year:"numeric" }) : "Date to be confirmed";
}
function documentUrl(value?: string) {
  if (!value || !/^(?:\/(?![\/\\])|https:\/\/)/i.test(value)) return;
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin === window.location.origin) return value;
    if (url.protocol === "https:") return url.href;
  } catch { return; }
  return undefined;
}

export function useConfirmedTrips(summary: Trip[]) {
  const { data: profile } = useGetProfile();
  const bookings = useListBookings({ status: "confirmed", limit: 100 });

  const today = day(new Date().toISOString())!;
  const rows: Trip[] = Array.isArray(bookings?.data?.bookings) ? bookings.data.bookings : [];
  const trips = rows.filter(row => profile?.id && row.userId === profile.id && row.status === "confirmed")
    .map(row => ({ ...summary.find(s => s.id === row.id && s.userId === row.userId), ...row }))
    .filter(row => {
      const end = day(row.packageDate?.returnDate);
      if (end) return end >= today;
      const start = departure(row);
      return !start || start >= today || !!row.packageDate;
    })
    .sort((a,b) => {
      const rank = (trip: Trip) => {
        const start = departure(trip);
        if (!start) return Infinity;
        if (start >= today) return start;
        return day(trip.packageDate?.returnDate) ? 0 : Infinity;
      };
      return rank(a) - rank(b);
    });
  return { trips, bookings, today };
}

function useJourney({ trips, bookings, today }: ReturnType<typeof useConfirmedTrips>, id?: string) {
  const visas = usePilgrimVisas();
  const trip = id ? trips.find(t => t.id === id) : trips[0];
  const matching = visas.data?.visas?.filter(row => row.bookingId === trip?.id && !!trip?.id);
  const visa = matching?.length === 1 && !visas.isError && !visas.isPaused ? matching[0] : undefined;
  const ticket = documentUrl(visa?.ticketDocumentUrl || trip?.ticketDocumentUrl);
  const visaStatus = visa?.status?.replaceAll("_", " ") || "Not available";
  const [photo, setPhoto] = useState("");
  const source = trip && portraitUrl(trip);
  useEffect(() => {
    if (!source) return;
    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth && img.naturalWidth <= img.naturalHeight * 1.05) setPhoto(source);
    };
    img.src = source;
    return () => { img.onload = null; };
  }, [source]);
  return { trip, trips, bookings, visa, visaStatus, ticket, today, portrait: photo === source ? photo : undefined };
}

type Journey = ReturnType<typeof useJourney>;
function TripStatus({ journey }: { journey: Journey }) {
  const { trip, today, visa, ticket, portrait } = journey;
  if (!trip) return null;
  const remaining = Math.max(0, trip.totalPrice - trip.amountPaid);
  const verified = trip.passportStatus === "verified";
  const current = remaining > 0 ? 1 : !verified ? 2 : visa?.status !== "approved" ? 3 : !ticket ? 4 : 5;
  const date = departure(trip);
  const days = date && Math.round((date - today) / 86400000);
  const reviewFlight = remaining > 0 && needsFlightReview(trip);
  const next = reviewFlight ? "Contact support to confirm your airline" : remaining > 0 ? "Pay balance · " + money(remaining)
    : trip.passportStatus === "issue_flagged" ? "Contact support about your passport"
    : visa?.status === "rejected" ? "Review visa decision"
    : !verified ? "Review travel documents"
    : current === 3 ? "Check visa status" : current === 4 ? "Check ticket status" : "Review travel documents";
  const href = reviewFlight ? "/dashboard/support" : remaining > 0 ? "/dashboard/bookings/" + encodeURIComponent(trip.id) + "/pay"
    : trip.passportStatus === "issue_flagged" ? "/dashboard/support"
    : !verified && visa?.status !== "rejected" ? "/dashboard/documents" : "/dashboard/visa";
  return (
    <section aria-label="Your journey" className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(18rem,32%)]">
      <div className="raudah-gradient min-w-0 rounded-3xl px-5 py-5 text-white sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm font-semibold">
          <span className="inline-flex items-center gap-2"><CalendarDays size={16} />{showDate(trip)}</span>
          {days !== undefined && days >= 0 && <span className="rounded-full border border-white/20 bg-white/10 px-3 py-1">{days === 0 ? "Departs today" : days === 1 ? "Departs tomorrow" : days + " days to go"}</span>}
        </div>
        <h2 className="my-4 text-xl font-bold text-white wrap-anywhere sm:text-2xl">{trip.package?.name || "Pilgrimage package"}</h2>
        <div className="pilgrim-steps"><JourneyStepper steps={steps} current={current} /></div>
        <div className="mt-4 flex flex-wrap items-center gap-3">
        <Link href={href} className="inline-flex min-h-11 max-w-full items-center gap-3 rounded-xl bg-white px-4 text-sm font-bold text-[#1C1F66] wrap-anywhere">{next}<ArrowRight size={16} className="shrink-0" /></Link>
        {visa && <Link href="/dashboard/visa" className="inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-white underline-offset-4 hover:underline">Visa · {visa.status.replaceAll("_", " ")}{ticket && " · Ticket available"}</Link>}
        </div>
      </div>
      <Link href={cardPath(trip.id)} className="raudah-card pilgrim-mini flex min-w-0 flex-col justify-between gap-4 p-5 hover:shadow-md">
        <span className="flex items-center gap-2 font-bold text-[#2D3199]"><IdCard size={20} />Pilgrim card</span>
        <span className="flex items-center gap-4">
          <span className="grid size-14 shrink-0 place-items-center overflow-hidden rounded-full bg-[#EEF0FF] text-[#2D3199] ring-4 ring-[#F6F8FE]">
            {portrait ? <img src={portrait} alt="" className="size-full object-cover" /> : <UserRound />}
          </span>
          <span className="min-w-0 wrap-anywhere"><strong className="block text-lg text-[#1C1F66]">{trip.fullName || "Pilgrim"}</strong><span className="text-sm text-slate-600">{trip.reference}</span></span>
        </span>
        <span className="flex min-h-11 items-center gap-2 border-t border-dashed border-[#DCE3F0] pt-3 text-sm font-bold text-[#2D3199]"><QrCode size={20}/>Open card<ArrowRight size={16} className="ml-auto" /></span>
      </Link>
    </section>
  );
}

export function ActiveJourney({ confirmed }: { confirmed: ReturnType<typeof useConfirmedTrips> }) {
  const journey = useJourney(confirmed);
  if (journey.bookings.isLoading) return <div role="status" className="raudah-card p-5">Loading your journey…</div>;
  if (journey.bookings.isError || journey.bookings.isPaused || !Array.isArray(journey.bookings.data?.bookings))
    return <LoadError subject="your journey" retry={journey.bookings.refetch} />;
  if (!journey.trip) return <Link href="/dashboard/bookings" className="inline-flex min-h-11 items-center gap-2 font-bold text-[#2D3199]">Review past bookings <ArrowRight size={16} /></Link>;
  return <TripStatus journey={journey} />;
}

function CardDetails({ journey }: { journey: Journey }) {
  const { trip, visa, visaStatus, ticket, portrait } = journey;
  const card = useRef<HTMLDivElement>(null);
  const [saveError, setSaveError] = useState(false);
  if (!trip?.reference || !trip.fullName) return <p className="raudah-card p-5">A name and booking reference are required to display this card. Please contact support.</p>;
  const name = trip.fullName;
  const ref = trip.reference;
  const pkg = trip.package?.name || "Pilgrimage package";
  const date = showDate(trip);
  // Local PNG, no third-party renderer, tracking link or travel document data.
  function save() {
    try {
      const qr = card.current?.querySelector("canvas");
      const canvas = document.createElement("canvas");
      canvas.width = 900;
      canvas.height = 1320;
      const ctx = canvas.getContext("2d");
      if (!ctx || !qr) throw new Error();
      ctx.fillStyle = "#1C1F66";
      ctx.fillRect(0, 0, 900, 1320);
      ctx.fillStyle = "#F46421";
      ctx.fillRect(0, 0, 900, 14);
      ctx.textAlign = "center";
      ctx.fillStyle = "#FFFFFF";
      ctx.font = "bold 38px sans-serif";
      ctx.fillText("Raudah Travel & Tours  /  Pilgrim card", 450, 106, 800);
      const image = card.current?.querySelector<HTMLImageElement>('img[alt=""]');
      if (image && image.complete && image.naturalWidth && new URL(image.src).origin === location.origin) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(450, 265, 108, 0, Math.PI * 2);
        ctx.clip();
        const side = Math.min(image.naturalHeight, image.naturalWidth);
        ctx.drawImage(image, (image.naturalWidth-side)/2, (image.naturalHeight-side)/2, side, side, 342, 157, 216, 216);
        ctx.restore();
      } else {
        ctx.font = "bold 84px sans-serif";
        ctx.fillText(name.trim().slice(0,1),450,295);
      }
      ctx.font = "bold 52px sans-serif";
      ctx.fillText(name,450,465,810);
      ctx.font = "36px sans-serif";
      ctx.fillText(pkg,450,535,810);
      ctx.fillText(date,450,594,810);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(qr,225,655,450,450);
      ctx.fillText(ref,450,1175,810);
      ctx.font = "28px sans-serif";
      ctx.fillText("Booking reference only · Not a travel document",450,1260);
      const a = document.createElement("a");
      a.download = "FlyRaudah-pilgrim-card.png";
      a.href = canvas.toDataURL("image/png");
      a.click();
      setSaveError(false);
    } catch {
      setSaveError(true);
    }
  }
  return (
    <div className="pilgrim-pass" ref={card}>
      <DigitalPilgrimCard key={trip.id} name={name} reference={ref} portrait={portrait}
        nationality={trip.nationality || "Nationality not provided"} packageTier={pkg}
        departure={date} visaStatus={visaStatus} qrValue={ref}
        visaUrl={visa?.status === "approved" ? documentUrl(visa.visaDocumentUrl) : undefined}
        ticketUrl={ticket} onSave={save} onPrint={() => window.print()} />
      {saveError && <p role="alert" className="mt-3 text-center print:hidden">Couldn’t save the image. Choose Print to save as PDF.</p>}
      <p className="mx-auto mt-4 max-w-sm text-center text-sm text-slate-600">This QR code contains your booking reference only. Carry your passport and official travel documents.</p>
    </div>
  );
}

export function PilgrimPass({bookingId}: {bookingId?: string}) {
  const { data } = useGetDashboardSummary();
  const confirmed = useConfirmedTrips(Array.isArray(data?.upcomingDepartures) ? data.upcomingDepartures : []);
  const journey = useJourney(confirmed, bookingId);
  const { bookings, trips, trip } = journey;
  const [, navigate] = useLocation();
  if (bookings.isLoading) return <p role="status">Loading pilgrim card…</p>;
  if (bookings.isError || bookings.isPaused || !Array.isArray(bookings.data?.bookings))
    return <LoadError subject="your pilgrim card" retry={bookings.refetch} />;
  return (
    <div className="mx-auto max-w-md space-y-4">
      <div className="flex items-center justify-between gap-3 print:hidden">
        <h1 className="text-xl font-bold text-[#1C1F66]">Pilgrim card</h1>
        <Link href="/dashboard" className="inline-flex min-h-11 items-center text-sm font-bold text-[#2D3199]">Back to home</Link>
      </div>
      {trips.length > 1 && <label className="block text-sm font-semibold print:hidden">Choose booking
        <select className="mt-2 block min-h-12 w-full rounded-xl border border-[#DCE3F0] bg-white px-3" value={trip?.id || ""}
          onChange={event => navigate(cardPath(event.target.value))}>
          {!trip && <option value="" disabled>Select a booking</option>}
          {trips.map(t => <option key={t.id} value={t.id}>{t.fullName} · {t.package?.name} · {t.reference}</option>)}
        </select>
      </label>}
      {trip ? <CardDetails journey={journey} key={trip.id} /> : (
        <div className="raudah-card space-y-3 p-6">
          <IdCard className="text-[#2D3199]" size={32} />
          <p>{bookingId ? "This booking has no active pilgrim card." : "Your card will appear here once your package booking is confirmed."}</p>
          <Link href={trips.length ? "/dashboard/card" : "/dashboard/bookings"} className="inline-flex min-h-11 items-center font-bold text-[#2D3199]">{trips.length ? "View active cards" : "My Bookings"}</Link>
        </div>
      )}
    </div>
  );
}
