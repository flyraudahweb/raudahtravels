import { publicCategory, hotelRatingConflict } from "@/lib/publicPackage";
import { useRouteMetadata } from "@/lib/routeMetadata";
import { BookingHelp } from "@/components/BookingHelp";
import {
  useGetPackage,
  getGetPackageQueryKey,
} from "@workspace/api-client-react";
import { Link, useRoute } from "wouter";
import { useUser } from "@clerk/react";
import { Navbar } from "@/components/layout/Navbar";
import { Footer } from "@/components/layout/Footer";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  CalendarDays,
  Clock3,
  Users,
  Star,
  Check,
  AlertCircle,
  ArrowLeft,
} from "lucide-react";
import { PackageAvailability } from "@/components/PackageAvailability";
import { PackageCancellationPolicy } from "@/components/CancellationPolicy";
import ChannelRegistrationCard from "@/components/ChannelRegistrationCard";

import { getPackageImage, packageBookingHref, packageTypeLabels } from "@/lib/packagePresentation";

export default function PackageDetail() {
  const [, params] = useRoute("/packages/:id");
  const packageId = params?.id || "";
  const { isSignedIn } = useUser();

  const {
    data: pkg,
    isLoading,
    error,
  } = useGetPackage(packageId, {
    query: {
      enabled: !!packageId,
      queryKey: getGetPackageQueryKey(packageId),
    },
  });

  useRouteMetadata("/packages/" + packageId, pkg, true, isLoading);

  if (isLoading)
    return (
      <div className="min-h-[100dvh] flex flex-col bg-white">
        <Navbar />
        <main className="flex-1 container mx-auto p-8 pt-28">
          <div className="h-96 animate-pulse bg-muted rounded-xl" />
        </main>
        <Footer />
      </div>
    );

  if (error || !pkg)
    return (
      <div className="min-h-[100dvh] flex flex-col bg-white">
        <Navbar />
        <main className="flex-1 flex flex-col items-center justify-center p-8 pt-32">
          <div className="max-w-md text-center">
            <div className="w-20 h-20 bg-red-50 text-red-500 rounded-full flex items-center justify-center mx-auto mb-6">
              <AlertCircle className="w-10 h-10" />
            </div>
            <h1 className="text-3xl font-black text-[#0F172A] mb-4">
              Package Not Found
            </h1>
            <p className="text-[#64748B] mb-8">
              The package you are looking for does not exist or may have been
              removed.
            </p>
            <Button
              asChild
              size="lg"
              className="bg-[#2D3199] hover:bg-[#25297F] text-white rounded-full shadow-brand px-8"
            >
              <Link href="/packages">View All Packages</Link>
            </Button>
          </div>
        </main>
        <Footer />
      </div>
    );

  const flights = (pkg.packageDates ?? []) as (NonNullable<typeof pkg.packageDates>[number] & {
    flightNumber?: string | null; placesLeft?: number | null; placesScope?: string;
  })[];
  const flightSeats = flights.length && flights.every(f => f.placesLeft != null)
    ? flights.reduce((sum,f)=>sum+Math.max(0,f.placesLeft!),0) : Infinity;
  const spacesAvailable = Math.min(flightSeats, pkg.maxCapacity > 0 ? pkg.maxCapacity - pkg.currentBookings : Infinity);
  const missingAirline = !!(pkg as {flightRequired?:boolean}).flightRequired &&
    !flights.some(f=>f.airline?.trim());
  const closed = missingAirline || pkg.isRegistrationClosed || spacesAvailable <= 0;
  const bookingHref = packageBookingHref(pkg.id, !!isSignedIn);

  return (
    <div className="min-h-[100dvh] flex flex-col bg-white">
      <Navbar />

      <main className="flex-1">
        <header className="border-b border-[#DCE3F0] bg-[#F8F9FF] pb-6 pt-20 md:pt-24">
          <div className="mx-auto max-w-7xl px-4 md:px-8">
            <Link href="/packages" className="mb-2 inline-flex min-h-11 items-center gap-2 text-sm font-bold text-[#2D3199]">
              <ArrowLeft size={17} aria-hidden="true" /> All Packages
            </Link>
            <div className="flex flex-col justify-between gap-3 md:flex-row md:items-end">
              <div className="min-w-0">
                <p className="mb-2 text-sm font-bold capitalize text-[#2D3199]">
                  {packageTypeLabels[pkg.type] ?? pkg.type} · {publicCategory(pkg)}
                </p>
                <h1 className="text-3xl font-bold tracking-tight text-[#1C1F66] wrap-anywhere md:text-4xl">
                  {pkg.name}
                </h1>
              </div>
              <div className="flex shrink-0 flex-wrap items-baseline gap-2 md:flex-col md:gap-0">
                <p className="text-sm text-slate-600">Total Price</p>
                <p className="text-2xl font-bold text-[#2D3199] tabular-nums md:text-3xl">
                  ₦{pkg.price.toLocaleString()}
                </p>
              </div>
            </div>
          </div>
        </header>
        <div className="mx-auto max-w-7xl px-4 pt-6 md:px-8">
          <img
            src={getPackageImage(pkg.id, pkg.imageUrl)}
            alt={pkg.name}
            fetchPriority="high"
            className="aspect-[16/10] max-h-[420px] w-full rounded-3xl object-cover md:aspect-[16/5]"
          />
          <dl className="mt-6 grid grid-cols-2 gap-x-3 gap-y-5 md:grid-cols-4">
            {([
              [Clock3, "Duration", `${pkg.durationDays} Days`],
              [CalendarDays, "Departure", new Date(pkg.departureDate).toLocaleDateString("en-GB", {timeZone:"UTC", day:"numeric", month:"short", year:"numeric"})],
              [Star, "Star rating", hotelRatingConflict(pkg) ? "See inclusions" : pkg.starRating ? `${pkg.starRating} Star` : "Not listed"],
              [Users, "Availability", closed ? (pkg.isRegistrationClosed ? "Registration Closed" : "Sold Out") : Number.isFinite(spacesAvailable) ? `${spacesAvailable} spaces` : "Open"],
            ] as const).map(([Icon, label, value]) => (
              <div key={label} className="grid grid-cols-[auto_1fr] items-center gap-x-2 sm:gap-x-3">
                <dt className="contents">
                  <span className="row-span-2 grid size-9 place-items-center rounded-full bg-[#EEF0FF] text-[#2D3199] sm:size-12">
                    <Icon size={18} aria-hidden="true" />
                  </span>
                  <span className="text-xs text-slate-600 sm:text-sm">{label}</span>
                </dt>
                <dd className="text-sm font-bold text-[#1C1F66] sm:text-base">{value}</dd>
              </div>
            ))}
          </dl>
          <nav aria-label="Package sections" className="mt-7 flex gap-2 overflow-x-auto border-b border-[#DCE3F0] pb-4">
            {["Overview", "Inclusions", "Schedule", "Cancellation"].map(label => (
              <a key={label} href={`#${label.toLowerCase()}`}
                className="inline-flex min-h-11 items-center rounded-full bg-[#F6F8FE] px-4 text-sm font-bold text-[#2D3199] hover:bg-[#EEF0FF] focus-visible:outline-offset-[-4px]">
                {label}
              </a>
            ))}
          </nav>
        </div>

        <div className="mx-auto max-w-7xl px-4 py-10 pb-28 md:px-8 lg:pb-14">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 lg:gap-12">
            <div className="min-w-0 space-y-10 wrap-anywhere lg:col-span-2 [&>section]:scroll-mt-[calc(6rem+var(--raudah-safe-top))]">
              {/* Description */}
              <section id="overview">
                <h2 className="text-2xl font-bold text-slate-900 mb-5">
                  About This Package
                </h2>
                <div className="max-w-none leading-relaxed text-slate-600 whitespace-pre-wrap">
                  {pkg.description}
                </div>
              </section>

              {/* Inclusions */}
              <section id="inclusions">
                <h2 className="text-2xl font-bold text-slate-900 mb-5">
                  What's Included
                </h2>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {pkg.inclusions.map((inc, i) => (
                    <div key={i} className="flex items-start">
                      <Check className="w-5 h-5 text-[#2D3199] mr-3 shrink-0 mt-0.5" />
                      <span className="text-foreground/90">{inc}</span>
                    </div>
                  ))}
                </div>
              </section>

              {/* Itinerary / Dates */}
              <section id="schedule">
                <h2 className="text-2xl font-bold text-slate-900 mb-5">
                  Schedule
                </h2>
                {flights.filter(f=>f.airline).map(f=>(
                  <div key={f.id} className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-indigo-100 bg-indigo-50/50 px-5 py-4 text-sm">
                    <div className="min-w-0 break-words">
                      <strong className="text-[#1C1F66]">{f.airline} {f.flightNumber}</strong>
                      <p className="mt-1 text-slate-700">{[f.outboundRoute,f.returnRoute].filter(Boolean).join(" · ")}</p>
                    </div>
                    {f.placesScope==="departure" && f.placesLeft!=null && <span className="font-semibold text-[#2D3199]">{f.placesLeft===0 ? "Sold out" : `${f.placesLeft} ${f.placesLeft===1?"seat":"seats"} left`}</span>}
                  </div>
                ))}
                {(missingAirline || (!flights.length && pkg.inclusions.some(item => /\bflights?\b/i.test(item)))) && (
                  <p className="mb-3 text-sm font-semibold text-primary">Flight reservations are currently closed for these dates.</p>
                )}
                <div className="flex flex-col md:flex-row gap-6">
                  <Card className="flex-1 bg-muted/50 border-none">
                    <CardContent className="p-6 flex flex-col items-center text-center">
                      <div className="w-12 h-12 bg-primary/10 rounded-full flex items-center justify-center mb-4">
                        <CalendarDays className="w-6 h-6 text-primary" />
                      </div>
                      <div className="text-sm text-muted-foreground mb-1">
                        Departure
                      </div>
                      <div className="font-bold text-lg">
                        {new Date(pkg.departureDate).toLocaleDateString(
                          undefined,
                          {
                            timeZone: "UTC",
                            weekday: "short",
                            year: "numeric",
                            month: "long",
                            day: "numeric",
                          },
                        )}
                      </div>
                    </CardContent>
                  </Card>
                  <Card className="flex-1 bg-muted/50 border-none">
                    <CardContent className="p-6 flex flex-col items-center text-center">
                      <div className="w-12 h-12 bg-primary/10 rounded-full flex items-center justify-center mb-4">
                        <CalendarDays className="w-6 h-6 text-primary" />
                      </div>
                      <div className="text-sm text-muted-foreground mb-1">
                        Return
                      </div>
                      <div className="font-bold text-lg">
                        {new Date(pkg.returnDate).toLocaleDateString(
                          undefined,
                          {
                            timeZone: "UTC",
                            weekday: "short",
                            year: "numeric",
                            month: "long",
                            day: "numeric",
                          },
                        )}
                      </div>
                    </CardContent>
                  </Card>
                </div>
              </section>
              <section id="cancellation">
                <details open className="rounded-2xl border border-[#DCE3F0] bg-white p-4">
                  <summary className="min-h-11 cursor-pointer text-lg font-bold text-[#1C1F66]">
                    Cancellation and refunds
                  </summary>
                  <PackageCancellationPolicy detailed />
                </details>
              </section>
            </div>

            {/* Booking Sidebar */}
            <aside>
              <Card className="rounded-3xl border-[#DCE3F0] pt-0 shadow-[0_8px_32px_rgba(28,31,102,.08)] lg:sticky lg:top-24">
                <CardContent className="p-5 pt-0">
                  <div className="raudah-gradient -mx-5 mb-5 rounded-t-3xl p-5 text-white">
                    <div className="text-sm text-white/85 mb-1">
                      Total Price
                    </div>
                    <div className="text-3xl font-bold tabular-nums">
                      ₦{pkg.price.toLocaleString()}
                    </div>
                    <div className="text-sm text-white/85 mt-2">
                      Full payment required online
                    </div>
                  </div>

                  <div className="space-y-4 mb-8">
                    <div className="flex justify-between items-center py-3 border-b border-border">
                      <span className="text-muted-foreground">Duration</span>
                      <span className="font-medium">
                        {pkg.durationDays} Days
                      </span>
                    </div>
                    {missingAirline ? <p className="text-sm font-semibold text-[#1C1F66]">Flight reservations are closed. Please check back later or choose another package.</p> :
                    <div className="py-3 border-b border-border">
                      <PackageAvailability
                        maxCapacity={pkg.maxCapacity}
                        currentBookings={pkg.currentBookings}
                        className="bg-transparent border-none p-0"
                      />
                    </div>}
                  </div>

                  {!closed ? (
                    <Button
                      asChild
                      size="lg"
                      className="min-h-12 w-full rounded-xl bg-[#C42D00] text-lg text-white hover:bg-[#A92600]"
                    >
                      <Link href={bookingHref}>Book Now</Link>
                    </Button>
                  ) : (
                    <Button disabled size="lg" className="w-full text-lg">
                      {pkg.isRegistrationClosed
                        ? "Registration Closed"
                        : "Sold Out"}
                    </Button>
                  )}

                  {!closed && isSignedIn === false && <BookingHelp key={pkg.id} packageId={pkg.id} />}
                  {!closed && (
                    <ChannelRegistrationCard
                      mode="user"
                      compact
                      packageId={pkg.id}
                      packageName={pkg.name}
                      className="mt-4"
                    />
                  )}

                  <p className="text-xs text-center text-muted-foreground mt-4">
                    Need help? Contact us on WhatsApp for assistance.
                  </p>
                </CardContent>
              </Card>
            </aside>
          </div>
        </div>
      </main>

      <div className="pb-[calc(5rem+var(--raudah-safe-bottom))] lg:pb-0 print:pb-0"><Footer /></div>
      <div
        aria-label="Package booking"
        className="fixed inset-x-0 bottom-0 z-40 flex items-center justify-between gap-4 border-t border-slate-200 bg-white px-4 py-3 pb-[calc(.75rem+var(--raudah-safe-bottom))] lg:hidden print:hidden"
      >
        <div className="min-w-0">
          <p className="text-xs text-slate-500">Total Price</p>
          <p className="text-xl font-bold text-[#2D3199] tabular-nums wrap-anywhere">
            ₦{pkg.price.toLocaleString()}
          </p>
        </div>
        {closed ? (
          <Button disabled>
            {pkg.isRegistrationClosed ? "Registration Closed" : "Sold Out"}
          </Button>
        ) : (
          <Button
            asChild
            className="min-h-12 rounded-xl bg-[#C42D00] px-6 text-white hover:bg-[#D63200]"
          >
            <Link href={bookingHref}>Book Now</Link>
          </Button>
        )}
      </div>
    </div>
  );
}
