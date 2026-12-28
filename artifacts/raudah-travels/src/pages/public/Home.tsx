import { useState, useEffect } from "react";
import { Navbar } from "@/components/layout/Navbar";
import { Footer } from "@/components/layout/Footer";
import { Link } from "wouter";
import {
  useListPackages,
  getListPackagesQueryKey,
} from "@workspace/api-client-react";
import {
  Star,
  MessageCircle,
  Compass, FileUp, CreditCard, FileCheck2, PlaneTakeoff,
  ArrowRight,
  Plane,
} from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import heroAircraftImg from "@/assets/images/hero-aircraft.webp";
import PackageCard from "@/components/packages/PackageCard";
import AppSection from "@/components/home/AppSection";
import WhatsAppLaunchSection, { useRegistrationLinks } from "@/components/home/WhatsAppLaunchSection";
import FeaturedHotelDestinations from "@/components/home/FeaturedHotelDestinations";
import OtaSearchWidget from "@/components/ota/OtaSearchWidget";
import ExchangeRates from "@/components/ota/ExchangeRates";
const TESTIMONIALS = [
  {
    name: "Hajiya Fatima Usman",
    city: "Abuja",
    rating: 5,
    text: "Raudah Travels made our Hajj journey absolutely seamless. The hotels were excellent, the guides were knowledgeable, and the team was always reachable. Alhamdulillah, it was a life-changing experience.",
    trip: "Hajj 2024",
  },
  {
    name: "Alhaji Musa Ibrahim",
    city: "Kano",
    rating: 5,
    text: "I have used other operators before, but Raudah Travels stands apart. Their transparency in pricing and service quality from Lagos to Medina was outstanding. Highly recommended.",
    trip: "Umrah 2024",
  },
  {
    name: "Dr. Amina Bello",
    city: "Lagos",
    rating: 5,
    text: "My elderly parents needed extra care and Raudah's team went above and beyond. Visa processing was smooth, the group was well-organised, and we felt safe throughout.",
    trip: "Hajj 2023",
  },
];

const HERO_IMAGES = [
  "https://images.pexels.com/photos/28209449/pexels-photo-28209449.jpeg",
  "https://images.pexels.com/photos/26436662/pexels-photo-26436662.jpeg",
  "https://images.pexels.com/photos/34246939/pexels-photo-34246939.jpeg",
  "https://images.pexels.com/photos/29676866/pexels-photo-29676866.jpeg",
];
const journey = [
  [Compass, "Browse packages"],
  [FileUp, "Upload passport"],
  [CreditCard, "Verify & pay"],
  [FileCheck2, "Receive visa"],
  [PlaneTakeoff, "Travel peacefully"],
] as const;

function JourneyStrip() {
  return (
    <section aria-label="Pilgrimage steps" className="mx-auto mt-8 max-w-7xl px-4 md:mt-10 md:px-8 raudah-page-width">
      <div className="rounded-3xl border border-[#DCE3F0] bg-[#F8F9FF] px-2 py-5 sm:p-6 lg:flex lg:items-center">
        <h2 className="mb-4 text-center text-lg font-bold tracking-tight text-[#1C1F66] lg:mb-0 lg:w-52 lg:border-r lg:border-[#DCE3F0] lg:px-4 lg:text-left lg:text-xl">
          Your pilgrimage in five steps
        </h2>
        <ol className="grid flex-1 grid-cols-5">
          {journey.map(([Icon, label], index) => (
            <li key={label} className="relative flex flex-col items-center gap-2 text-center text-[11px] font-semibold leading-tight min-[390px]:text-xs text-[#334155] sm:text-sm">
              {index < journey.length - 1 && <span aria-hidden="true" className="absolute left-1/2 top-5 w-full border-t border-dashed border-[#B6BCE2] sm:top-6" />}
              <span className="relative grid size-10 place-items-center rounded-full border border-[#DCE3F0] bg-white text-[#2D3199] shadow-sm sm:size-12">
                <Icon size={20} aria-hidden="true" />
              </span>
              <span className="text-balance wrap-anywhere">{label}</span>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

export default function Home() {
  const channels = useRegistrationLinks();
  const chatHref = channels?.whatsappEnabled ? channels.whatsappUrl : null;
  const [featuredType, setFeaturedType] = useState<"all" | "hajj" | "umrah">(
    "all",
  );
  const [showWhatsApp, setShowWhatsApp] = useState(false);
  const [slideIndex, setSlideIndex] = useState(0);
  const [showDesktopImagery, setShowDesktopImagery] = useState(false);

  useEffect(() => {
    const onScroll = () =>
      setShowWhatsApp(window.scrollY > window.innerHeight * 0.8);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  const { data: pubSettings } = useQuery<Record<string, any>>({
    queryKey: ["public-settings"],
    queryFn: async () => {
      const r = await fetch("/api/public/settings");
      if (!r.ok) throw new Error("Could not refresh public settings");
      return r.json() as Promise<Record<string, any>>;
    },
    staleTime: 60_000,
    refetchInterval: 60_000,
  });
  const slideshowEnabled =
    pubSettings?.landing_hero?.slideshowEnabled !== false;
  const aircraftEnabled = pubSettings?.landing_hero?.aircraftEnabled !== false;
  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 768px)");
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timer: ReturnType<typeof setInterval> | undefined;
    const update = () => {
      setShowDesktopImagery(desktop.matches);
      clearInterval(timer);
      if (desktop.matches && slideshowEnabled && !reducedMotion.matches)
        timer = setInterval(
          () => setSlideIndex((index) => (index + 1) % HERO_IMAGES.length),
          5000,
        );
    };
    update();
    desktop.addEventListener("change", update);
    reducedMotion.addEventListener("change", update);
    return () => {
      clearInterval(timer);
      desktop.removeEventListener("change", update);
      reducedMotion.removeEventListener("change", update);
    };
  }, [slideshowEnabled]);
  const packageParams = {
    limit: 3,
    available: true,
    type: featuredType === "all" ? undefined : featuredType,
  };
  const {
    data: packagesData,
    isLoading,
    isError,
    refetch,
  } = useListPackages(packageParams, {
    query: { queryKey: getListPackagesQueryKey(packageParams) },
  });

  return (
    <div className="min-h-[100dvh] flex flex-col bg-white">
      <main className="flex-1">
        <Navbar />
        <div>
          <section
            aria-labelledby="home-hero-heading"
            className="relative isolate bg-[#1C1F66] bg-gradient-to-br from-[#1C1F66] via-[#2D3199] to-[#1C1F66] pb-24 pt-24 text-white md:pb-36 md:pt-32"
          >
            {showDesktopImagery && (slideshowEnabled || aircraftEnabled) && (
              <div
                className="pointer-events-none absolute inset-0 -z-10 hidden overflow-hidden md:block"
                aria-hidden="true"
                data-testid="home-hero-images"
              >
                {slideshowEnabled &&
                  HERO_IMAGES.map((src, index) => (
                    <img
                      key={src}
                      src={src + "?auto=compress&fit=crop&w=1600&q=80"}
                      fetchPriority={index === 0 ? "high" : "low"}
                      alt=""
                      className="absolute inset-0 h-full w-full object-cover motion-safe:transition-opacity motion-safe:duration-1000"
                      style={{ opacity: index === slideIndex ? 1 : 0 }}
                      decoding="async"
                    />
                  ))}
                {aircraftEnabled && (
                  <img
                    src={heroAircraftImg}
                    alt=""
                    className={`absolute inset-y-0 right-0 h-full object-cover ${slideshowEnabled ? "w-[75%] opacity-75" : "w-full"}`}
                    style={
                      slideshowEnabled
                        ? {
                            maskImage:
                              "linear-gradient(to right, transparent, black 35%)",
                            WebkitMaskImage:
                              "linear-gradient(to right, transparent, black 35%)",
                          }
                        : undefined
                    }
                    fetchPriority="high"
                    decoding="async"
                  />
                )}
                <div className="absolute inset-0 bg-[#12145C]/75" />
              </div>
            )}
            <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 hidden bg-[radial-gradient(ellipse_65%_185%_at_100%_130%,rgba(255,255,255,0.06)_58%,transparent_58.2%_65%,rgba(255,255,255,0.09)_65.1%,transparent_65.3%)] lg:block" />
            <div className="mx-auto w-full max-w-7xl px-4 text-left md:px-8 raudah-page-width">
              <h1
                id="home-hero-heading"
                className="max-w-[27ch] text-balance text-3xl font-bold leading-tight tracking-tight text-white md:text-5xl"
              >
                Travel simply. Pray peacefully. Explore with confidence.
              </h1>
              <p className="mt-3 text-base font-semibold text-white/90 md:mt-4 md:text-2xl md:font-bold md:text-[#FF966B]">
                Raudah Travel &amp; Tours
              </p>
            </div>
          </section>
          <div className="relative z-20 mx-auto -mt-20 w-full max-w-7xl px-4 md:-mt-24 md:px-8 raudah-page-width">
            <OtaSearchWidget
              packagesSectionId="featured-packages"
              variant="landing"
            />
          </div>
        </div>
        <JourneyStrip />
        <section
          id="featured-packages"
          tabIndex={-1}
          aria-label="Featured Hajj and Umrah packages"
          className="scroll-mt-28 bg-white py-12 outline-none md:py-16"
        >
          <div className="mx-auto max-w-7xl px-4 md:px-8 raudah-page-width">
            <div className="mb-7 flex flex-col justify-between gap-5 sm:flex-row sm:items-end">
              <div className="max-w-2xl">
                <h2 className="text-3xl font-bold tracking-tight text-slate-900 md:text-4xl">
                  Featured Pilgrimages
                </h2>
                <p className="mt-4 leading-relaxed text-slate-600">
                  Compare departures, accommodation and prices for Hajj and Umrah.
                </p>
              </div>
              <Link
                href="/packages"
                className="inline-flex min-h-11 shrink-0 items-center gap-2 self-start rounded-lg border border-slate-300 px-4 py-3 text-sm font-semibold text-slate-700 hover:border-[#2D3199] hover:text-[#2D3199]"
              >
                View All Packages
                <ArrowRight size={16} />
              </Link>
            </div>
            {chatHref && (
              <a href={chatHref} target="_blank" rel="noopener noreferrer"
                aria-label="Chat on WhatsApp"
                className={`mb-4 inline-flex min-h-11 items-center gap-2 rounded-full bg-[#EEF0FF] px-4 text-sm font-bold text-[#2D3199] hover:bg-[#DCE3F0] print:hidden min-[1400px]:fixed min-[1400px]:bottom-[calc(1.5rem+var(--raudah-safe-bottom))] min-[1400px]:right-4 min-[1400px]:z-30 min-[1400px]:m-0 min-[1400px]:size-12 min-[1400px]:justify-center min-[1400px]:bg-[#2D3199] min-[1400px]:px-0 min-[1400px]:text-white min-[1400px]:shadow-xl min-[1400px]:hover:bg-[#25297F] ${showWhatsApp ? "" : "min-[1400px]:invisible"}`}>
                <MessageCircle size={21} aria-hidden="true" />
                <span className="min-[1400px]:sr-only">Chat on WhatsApp</span>
              </a>
            )}
            <div
              role="group"
              aria-label="Featured package type"
              className="mb-8 flex gap-5 border-b border-slate-200"
            >
              {(
                [
                  ["all", "All Types"],
                  ["hajj", "Hajj"],
                  ["umrah", "Umrah"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setFeaturedType(value)}
                  aria-pressed={featuredType === value}
                  className={`min-h-12 border-b-2 px-2 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2D3199] ${featuredType === value ? "border-[#2D3199] text-[#2D3199]" : "border-transparent text-slate-500 hover:text-[#2D3199]"}`}
                >
                  {label}
                </button>
              ))}
            </div>
            {isLoading ? (
              <div
                role="status"
                aria-label="Loading packages"
                className="grid gap-6 md:grid-cols-3"
              >
                {[1, 2, 3].map((i) => (
                  <div
                    key={i}
                    className="h-[520px] animate-pulse rounded-2xl bg-slate-100"
                  />
                ))}
              </div>
            ) : isError ? (
              <div
                role="alert"
                className="rounded-2xl bg-slate-50 p-8 text-center"
              >
                <p className="text-slate-600">Unable to load packages.</p>
                <button
                  type="button"
                  onClick={() => refetch()}
                  className="mt-4 min-h-11 rounded-lg bg-[#2D3199] px-5 text-sm font-semibold text-white"
                >
                  Try again
                </button>
              </div>
            ) : (packagesData?.packages.length ?? 0) === 0 ? (
              <p className="py-12 text-center text-slate-500">
                No packages found. View all packages for more options.
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
                {packagesData?.packages.map((pkg) => (
                  <PackageCard key={pkg.id} pkg={pkg} />
                ))}
              </div>
            )}
          </div>
        </section>
        <div className="mx-auto w-full max-w-7xl px-4 pb-10 md:px-8 raudah-page-width">
          <FeaturedHotelDestinations />
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-5 py-4 text-sm">
            <div>
              <p className="font-bold text-slate-900">
                Already have a booking?
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Track confirmation, view travel documents or request help.
              </p>
            </div>
            <Link
              href="/dashboard/my-trips"
              className="inline-flex items-center gap-2 font-bold text-indigo-700"
            >
              Manage my trips <ArrowRight size={16} />
            </Link>
          </div>
          <details className="mt-3 rounded-2xl border border-slate-200 bg-white px-5 py-3">
            <summary className="cursor-pointer text-xs font-semibold text-slate-600">
              Currency reference rates
            </summary>
            <div className="mt-3">
              <ExchangeRates />
            </div>
          </details>
        </div>

        <WhatsAppLaunchSection />

        {/* ── INTERACTIVE ROUTE & FLIGHT EXPLORER (Trip.com style) ── */}
        <section
          id="flight-routes"
          className="py-6 md:py-8 bg-[#F8FAFC] border-y border-slate-200/80"
        >
          <div className="mx-auto max-w-7xl px-4 md:px-8 raudah-page-width">
            <div className="text-center max-w-xl mx-auto">
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#1C1F66]/10 text-[#1C1F66] text-[11px] font-bold uppercase tracking-wider mb-2">
                <Plane className="w-3 h-3 text-[#FF4E00]" /> A world of
                possibilities
              </span>
              <h2 className="text-xl md:text-2xl font-bold text-[#0F172A] tracking-tight">
                From your home city to your next chapter.
              </h2>
              <div className="flex items-center justify-center gap-2 my-2.5">
                <div className="h-px w-10 bg-[#2D3199]/20" />
                <div className="h-0.5 w-6 rounded-full bg-[#2D3199]" />
                <div className="h-px w-10 bg-[#2D3199]/20" />
              </div>
              <p className="text-[#64748B] text-xs md:text-sm leading-relaxed">
                Search flights from Nigeria and beyond, explore available
                hotels, and keep your travel plans together in your Raudah
                account.
              </p>
            </div>
          </div>
        </section>
        <AppSection />

        {/* ── TESTIMONIALS ── */}
        <section
          className="relative py-20 md:py-24 overflow-hidden"
          style={{ background: "#1C1F66" }}
        >
          <div className="relative mx-auto w-full max-w-7xl px-4 md:px-8 raudah-page-width">
            {/* Header */}
            <div className="text-center mb-16 max-w-2xl mx-auto">
              <div className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full border border-white/15 bg-white/8 text-white/70 text-xs font-bold uppercase tracking-widest mb-5">
                <Star className="w-3 h-3 fill-[#FF3B00] text-[#FF3B00]" />{" "}
                Testimonials
              </div>
              <h2 className="text-4xl md:text-5xl font-black text-white mb-4 leading-tight">
                What Our Pilgrims Say
              </h2>
            </div>

            {Array.isArray(pubSettings?.landing_stats) && pubSettings.landing_stats.length > 0 && (
              <div className="mb-14 flex flex-wrap items-center justify-center gap-6 md:gap-12">
                  {pubSettings.landing_stats.map((s: { val: string; label: string }) => (
                    <div key={s.label} className="text-center">
                      <p className="text-2xl font-black text-white leading-none">
                        {s.val}
                      </p>
                      <p className="text-white/80 text-xs mt-1 font-medium">
                        {s.label}
                      </p>
                    </div>
                  ))}
                </div>
            )}

            {/* Cards */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6 items-start">
              {TESTIMONIALS.map((t, i) => (
                <div
                  key={i}
                  className={`relative rounded-3xl p-7 border transition-all duration-300 group ${
                    i === 1
                      ? "border-white/20 bg-white/10"
                      : "border-white/20 bg-white/5"
                  }`}
                  style={{ backdropFilter: "blur(12px)" }}
                >
                  {/* Featured badge on center card */}
                  {i === 1 && (
                    <div className="absolute -top-3.5 left-1/2 -translate-x-1/2 px-4 py-1 bg-[#C42D00] rounded-full text-white text-[10px] font-black uppercase tracking-wider whitespace-nowrap shadow-[0_4px_12px_rgba(255,59,0,0.4)]">
                      Most Helpful
                    </div>
                  )}

                  {/* Giant quote mark */}
                  <div
                    className="text-7xl font-black leading-none mb-2 select-none"
                    style={{
                      color:
                        i === 1
                          ? "rgba(255,59,0,0.25)"
                          : "rgba(255,255,255,0.08)",
                      fontFamily: "Georgia, serif",
                    }}
                  >
                    "
                  </div>

                  {/* Stars */}
                  <div className="flex gap-0.5 mb-4">
                    {Array.from({ length: t.rating }).map((_, j) => (
                      <Star
                        key={j}
                        className="w-4 h-4 fill-[#FF3B00] text-[#FF3B00]"
                      />
                    ))}
                  </div>

                  {/* Quote text */}
                  <p className="text-white/80 leading-relaxed text-sm mb-7 font-medium">
                    {t.text}
                  </p>

                  {/* Author */}
                  <div className="flex items-center gap-3 pt-5 border-t border-white/10">
                    <div
                      className={`w-11 h-11 rounded-2xl flex items-center justify-center font-black text-lg shrink-0 shadow-lg ${
                        i === 0
                          ? "bg-gradient-to-br from-[#2D3199] to-[#4C56B8]"
                          : i === 1
                            ? "bg-gradient-to-br from-[#FF3B00] to-[#FF6B35]"
                            : "bg-gradient-to-br from-[#1C1F66] to-[#2D3199]"
                      } text-white`}
                    >
                      {t.name.charAt(0)}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="font-bold text-white text-sm leading-tight truncate">
                        {t.name}
                      </p>
                      <p className="text-white/80 text-xs mt-0.5">{t.city}</p>
                    </div>
                    <span
                      className={`text-[10px] font-bold px-3 py-1.5 rounded-full shrink-0 ${
                        i === 1
                          ? "bg-white/10 text-white border border-[#FF3B00]/30"
                          : "bg-white/8 text-white/60 border border-white/10"
                      }`}
                    >
                      {t.trip}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
      </main>

      <Footer />

    </div>
  );
}
