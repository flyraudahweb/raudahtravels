import { useEffect } from "react";
import { Link, useLocation } from "wouter";
import { SignIn, SignUp, UserButton, useUser } from "@clerk/react";
import { useListPackages } from "@workspace/api-client-react";
import {
  ArrowLeft,
  ArrowRight,
  Building2,
  CalendarDays,
  ChevronRight,
  Compass,
  Headphones,
  ArrowUpRight,
  IdCard,
  Heart,
  MapPin,
  Package,
  Plane,
  ShieldCheck,
  Ticket,
  UserRound,
} from "lucide-react";
import TravelSearchForm from "@/components/ota/TravelSearchForm";
import TravelUpdates from "@/components/ota/TravelUpdates";
import { useOtaVisibility } from "@/lib/otaVisibility";
import aircraft from "@/assets/images/hero-aircraft.webp";
import makkah from "@/assets/images/hero-kaaba.webp";
import madinah from "@/assets/images/medina-mosque.webp";

const base = import.meta.env.BASE_URL.replace(/\/$/, "");
const focusStyle =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2D3199] focus-visible:ring-offset-4";

function Brand({ light = false }: { light?: boolean }) {
  return (
    <Link
      href="/app"
      aria-label="Raudah app home"
      className={`inline-flex items-center gap-2.5 rounded-lg ${focusStyle}`}
    >
      <img
        src="/logo.png"
        alt="Raudah Travels & Tours"
        className={`h-10 w-auto object-contain md:h-12 ${light ? "brightness-0 invert" : ""}`}
      />
    </Link>
  );
}

function PackagesSection() {
  const packages = useListPackages({ limit: 3, available: true });
  return (
    <section
      id="app-packages"
      tabIndex={-1}
      aria-labelledby="app-packages-heading"
      className="scroll-mt-[calc(6rem+var(--raudah-safe-top))] outline-none"
    >
      <div className="mb-5 flex items-end justify-between gap-3">
        <div>
          <p className="mb-1 text-[10px] font-bold uppercase tracking-[.18em] text-[#C42D00]">
            Journeys with meaning
          </p>
          <h2
            id="app-packages-heading"
            className="text-xl font-bold tracking-tight text-[#1C1F66]"
          >
            Hajj & Umrah packages
          </h2>
        </div>
        <Link
          href="/packages"
          className={`flex shrink-0 items-center gap-1 rounded-lg text-xs font-bold text-[#2D3199] ${focusStyle}`}
        >
          View all <ArrowRight size={15} />
        </Link>
      </div>
      {packages.isLoading ? (
        <div
          role="status"
          aria-label="Loading packages"
          className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3"
        >
          {[1, 2, 3].map((n) => (
            <div
              key={n}
              className="h-72 animate-pulse rounded-2xl bg-slate-100 motion-reduce:animate-none"
            />
          ))}
        </div>
      ) : packages.isError ? (
        <div
          role="alert"
          className="rounded-2xl border border-slate-200 bg-white p-5 text-sm text-slate-600"
        >
          We couldn’t load packages right now.{" "}
          <button
            type="button"
            onClick={() => void packages.refetch()}
            className={`rounded font-bold text-[#2D3199] ${focusStyle}`}
          >
            Try again
          </button>
        </div>
      ) : !packages.data?.packages.length ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-6">
          <p className="font-bold text-slate-900">
            Let’s plan your pilgrimage.
          </p>
          <p className="mt-2 text-sm text-slate-500">
            Contact our team for upcoming Hajj and Umrah departures.
          </p>
          <Link
            href="/contact"
            className={`mt-4 inline-flex items-center gap-2 rounded-lg text-sm font-bold text-[#2D3199] ${focusStyle}`}
          >
            Talk to our team <ArrowRight size={15} />
          </Link>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {packages.data.packages.map((pkg) => (
            <Link
              key={pkg.id}
              href={`/packages/${pkg.id}`}
              className={`group overflow-hidden rounded-2xl border border-slate-200 bg-white transition-colors hover:border-indigo-300 ${focusStyle}`}
            >
              <div className="relative aspect-[16/10] overflow-hidden bg-indigo-50">
                <img
                  loading="lazy"
                  src={
                    pkg.imageUrl ||
                    (pkg.type.toLowerCase().includes("umrah")
                      ? madinah
                      : makkah)
                  }
                  alt={pkg.name}
                  className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105 motion-reduce:transform-none"
                />
                <span className="absolute left-3 top-3 rounded-full bg-white px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide text-[#2D3199]">
                  {pkg.type}
                </span>
              </div>
              <div className="p-4">
                <h3 className="truncate font-bold text-slate-900">
                  {pkg.name}
                </h3>
                <p className="mt-2 flex items-center gap-1.5 text-xs text-slate-500">
                  <CalendarDays size={13} />
                  {pkg.durationDays} days
                  <span className="mx-1 text-slate-300">·</span>
                  {pkg.starRating}-star stay
                </p>
                <div className="mt-4 flex items-end justify-between border-t border-slate-100 pt-3">
                  <div>
                    <p className="text-[10px] text-slate-500">
                      From, per person
                    </p>
                    <p className="mt-0.5 text-lg font-black text-[#2D3199]">
                      {new Intl.NumberFormat("en-NG", {
                        style: "currency",
                        currency: "NGN",
                        maximumFractionDigits: 0,
                      }).format(pkg.price)}
                    </p>
                  </div>
                  <span className="flex h-8 w-8 items-center justify-center rounded-full bg-[#F0F1FC] text-[#2D3199]">
                    <ArrowRight size={16} />
                  </span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}

function AppServices() {
  const { flightsStatus, hotelsStatus } = useOtaVisibility();
  const { isSignedIn } = useUser();
  const shortcuts = [
    { label: "Flights", icon: Plane, href: "/flights", status: flightsStatus },
    { label: "Hotels", icon: Building2, href: "/hotels", status: hotelsStatus },
    { label: "Packages", icon: Package, href: "/packages" },
    { label: "Pilgrim Portal", icon: IdCard, href: isSignedIn ? "/dashboard" : "/app/login" },
  ];
  return (
    <nav aria-label="Travel services" className="mb-7 grid grid-cols-2 gap-2.5 lg:grid-cols-4 lg:gap-4">
      {shortcuts.filter(item => item.status !== "disabled").map(({ label, icon: Icon, href, status }) => (
        <Link key={label} href={href}
          className={`group flex min-h-16 items-center gap-2 rounded-2xl border border-[#DCE3F0] bg-white p-2.5 text-[13px] font-bold text-[#1C1F66] shadow-sm transition-colors hover:border-[#2D3199] sm:gap-3 sm:p-4 sm:text-sm ${focusStyle}`}>
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-[#EEF0FF] text-[#2D3199] group-hover:bg-[#2D3199] group-hover:text-white">
            <Icon size={19} aria-hidden="true" />
          </span>
          <span>{label}{status === "coming_soon" && <small className="block text-amber-800">Coming soon</small>}</span>
          <ArrowUpRight size={16} className="ml-auto hidden shrink-0 text-[#2D3199] sm:block" aria-hidden="true" />
        </Link>
      ))}
    </nav>
  );
}

function AppHome() {
  const { user, isSignedIn } = useUser();
  return (
    <>
      <header className="sticky top-0 z-30 -mx-4 mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-[#DCE3F0] bg-white/95 px-4 pb-3 pt-[calc(.75rem+var(--raudah-safe-top))] backdrop-blur-xl sm:-mx-7 sm:px-7 md:-mx-8 md:mb-7 md:px-8 md:py-4 lg:-mx-12 lg:px-12 print:hidden">
        <div className="md:hidden"><Brand /></div>
        <p className="hidden min-w-0 truncate text-lg font-bold text-[#1C1F66] md:block">
          {isSignedIn ? `Welcome back${user?.firstName ? `, ${user.firstName}` : ""}` : "Welcome to Raudah"}
        </p>
        <div className="flex shrink-0 items-center gap-3">
          <span className="flex items-center gap-1 text-xs font-semibold text-slate-600">
            <MapPin size={14} className="text-[#2D3199]" /> Nigeria · NGN
          </span>
          {isSignedIn ? <UserButton /> : (
            <Link href="/app/login" className={`inline-flex min-h-11 items-center gap-1 rounded-full bg-[#EEF0FF] px-4 text-sm font-bold text-[#2D3199] ${focusStyle}`}>
              Log in <ArrowUpRight size={15} aria-hidden="true" />
            </Link>
          )}
        </div>
      </header>
      <section aria-labelledby="app-hero-heading"
        className="raudah-gradient relative mb-4 overflow-hidden rounded-3xl text-white">
        <img src={aircraft} alt="" className="absolute inset-0 h-full w-full object-cover object-[65%_center] opacity-45" />
        <div className="absolute inset-0 bg-gradient-to-r from-[#12145C] via-[#1C1F66]/75 to-[#2D3199]/10" />
        <div className="relative px-5 py-6 sm:px-8 sm:py-9">
          <p className="mb-3 flex items-center gap-2 text-xs font-semibold text-white/95">
            <span className="size-2 rounded-full bg-[#FF8149]" />
            {isSignedIn && user?.firstName ? <span className="truncate">Welcome back, {user.firstName}</span> : "Your next chapter"}
          </p>
          <h1 id="app-hero-heading" className="text-[29px] font-bold leading-[1.12] tracking-tight text-white sm:text-[42px]">
            A world of journeys.<br />
            <span className="text-[#FF996B]">One simple start.</span>
          </h1>
          {isSignedIn && user?.id && <TravelUpdates compact />}
        </div>
      </section>
      <AppServices />
      <section
        id="app-book"
        tabIndex={-1}
        aria-labelledby="app-book-heading"
        className="mb-8 scroll-mt-[calc(6rem+var(--raudah-safe-top))] outline-none"
      >
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2
            id="app-book-heading"
            className="text-xl font-bold tracking-tight text-[#1C1F66]"
          >
            Where are we going?
          </h2>
          <span className="flex items-center gap-1 text-[11px] text-slate-500">
            <ShieldCheck size={13} className="text-[#2D3199]" /> Prices in naira
          </span>
        </div>
        <TravelSearchForm
          variant="app"
          compact
          packagesSectionId="app-packages"
        />
        <ol
          aria-label="How booking works"
          className="mt-4 flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-[11px] text-slate-500"
        >
          {[
            "Find your journey",
            "Review your details",
            "Pay & track your booking",
          ].map((step, index) => (
            <li key={step} className="flex items-center gap-2">
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-indigo-50 text-[10px] font-bold text-[#2D3199]">
                {index + 1}
              </span>
              {step}
            </li>
          ))}
        </ol>
      </section>
      <Link
        href={isSignedIn ? "/dashboard/my-trips" : "/app/login"}
        className={`mb-9 flex items-center gap-4 rounded-2xl bg-[#ECEEF9] p-5 ${focusStyle}`}
      >
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-white text-[#2D3199]">
          <Ticket size={21} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-bold text-[#252976]">
            Your next trip, all in one place.
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-slate-600">
            {isSignedIn
              ? "View your bookings, travel documents and updates."
              : "Log in to keep your bookings and travel updates together."}
          </p>
        </div>
        <ChevronRight size={18} className="shrink-0 text-[#2D3199]" />
      </Link>
      <PackagesSection />
      <section className="mt-8 flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-5">
        <div className="flex items-center gap-3">
          <Headphones size={22} className="text-[#C42D00]" />
          <div>
            <h2 className="text-sm font-bold text-slate-900">
              A little help goes a long way.
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              Our team is here for your travel questions.
            </p>
          </div>
        </div>
        <Link
          href="/contact"
          className={`flex items-center gap-1 rounded text-xs font-bold text-[#2D3199] ${focusStyle}`}
        >
          Get in touch <ArrowRight size={14} />
        </Link>
      </section>
      <footer className="mt-8 flex flex-wrap items-center justify-between gap-3 text-[10px] text-slate-500">
        <span>© {new Date().getFullYear()} Raudah Travels & Tours</span>
        <div className="flex gap-4">
          <Link href="/privacy" className="hover:text-[#2D3199]">
            Privacy
          </Link>
          <Link href="/terms" className="hover:text-[#2D3199]">
            Terms
          </Link>
        </div>
      </footer>
    </>
  );
}

const authAppearance = {
  elements: {
    rootBox: "w-full",
    cardBox: "w-full max-w-none shadow-none border-0",
    card: "w-full p-0 bg-transparent shadow-none border-0",
    header: "hidden",
    footer: "bg-transparent",
    footerAction: "hidden",
    formFieldInput: "min-h-12 rounded-xl border-slate-200 text-base",
    formButtonPrimary:
      "min-h-12 rounded-xl bg-[#2D3199] text-sm font-bold shadow-none",
    socialButtonsBlockButton: "min-h-12 rounded-xl border-slate-200",
  },
};

function AppAuth({ signup }: { signup: boolean }) {
  const { isLoaded } = useUser();
  return (
    <main className="flex raudah-surface min-h-[100dvh] bg-[#F6F8FE]">
      <aside className="relative hidden w-[46%] flex-col justify-between overflow-hidden bg-[#202563] p-10 text-white lg:flex xl:p-14">
        <img
          src={aircraft}
          alt=""
          className="absolute inset-0 h-full w-full object-cover object-[58%_center] opacity-25"
        />
        <div className="relative">
          <Brand light />
        </div>
        <div className="relative my-12">
          <span className="mb-6 inline-flex items-center gap-2 rounded-full border border-white/20 px-3 py-2 text-xs text-indigo-100">
            <Heart size={13} className="text-[#FF8149]" /> Travel, with a
            personal touch.
          </span>
          <h2 className="text-5xl font-black leading-[1.1] tracking-tight text-white">
            Your next journey
            <br />
            starts with <span className="text-[#FF8149]">you.</span>
          </h2>
          <p className="mt-6 max-w-sm text-sm leading-relaxed text-indigo-100">
            From a quick getaway to a journey of faith. Make room for what
            matters.
          </p>
          <div className="mt-8 space-y-4">
            {[
              [Plane, "Find flights that fit your plans"],
              [Building2, "Explore your next stay"],
              [Ticket, "Keep your bookings together"],
            ].map(([Icon, label]: any) => (
              <div
                key={label}
                className="flex items-center gap-3 text-sm text-indigo-50"
              >
                <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/10">
                  <Icon size={17} />
                </span>
                {label}
              </div>
            ))}
          </div>
        </div>
        <p className="relative text-xs text-indigo-200">
          Raudah Travels & Tours · Your journey, thoughtfully arranged.
        </p>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col px-4 pt-[calc(1.5rem+var(--raudah-safe-top))] pb-[calc(1.5rem+var(--raudah-safe-bottom))] sm:px-10">
        <div className="flex items-center justify-between gap-3">
          <Link
            href="/app"
            className={`flex items-center gap-2 rounded-lg text-xs font-semibold text-slate-500 ${focusStyle}`}
          >
            <ArrowLeft size={16} /> Back to explore
          </Link>
          <Link
            href={signup ? "/app/login" : "/app/signup"}
            className={`rounded-lg text-xs font-bold text-[#2D3199] ${focusStyle}`}
          >
            {signup ? "Log in" : "Create account"}
          </Link>
        </div>
        <div className="mx-auto flex w-full max-w-[420px] flex-1 flex-col justify-center py-10">
          <div className="mb-8 lg:hidden">
            <Brand />
          </div>
          <p className="mb-3 text-[10px] font-bold uppercase tracking-[.2em] text-[#C42D00]">
            {signup ? "Let’s make new memories" : "Good to see you again"}
          </p>
          <h1 className="text-3xl font-black tracking-tight text-slate-900">
            {signup ? "Your journey starts here." : "Welcome back."}
          </h1>
          <p className="mb-8 mt-3 text-sm leading-relaxed text-slate-500">
            {signup
              ? "Create your Raudah account to plan, book and keep your travels together."
              : "Log in to pick up your plans and find your next adventure."}
          </p>
          <div className="min-h-64 min-w-0 rounded-2xl sm:border sm:border-[#DCE3F0] sm:bg-white sm:p-6">
            {!isLoaded ? (
              <p
                role="status"
                className="py-10 text-center text-sm text-slate-500"
              >
                Preparing secure sign-in…
              </p>
            ) : signup ? (
              <SignUp
                routing="path"
                path={`${base}/app/signup`}
                signInUrl={`${base}/app/login`}
                forceRedirectUrl={`${base}/app`}
                appearance={authAppearance}
              />
            ) : (
              <SignIn
                routing="path"
                path={`${base}/app/login`}
                signUpUrl={`${base}/app/signup`}
                forceRedirectUrl={`${base}/app`}
                appearance={authAppearance}
              />
            )}
          </div>
          <p className="mt-6 text-center text-xs text-slate-500">
            {signup ? "Already travelling with us?" : "New to Raudah?"}{" "}
            <Link
              href={signup ? "/app/login" : "/app/signup"}
              className={`rounded font-bold text-[#2D3199] ${focusStyle}`}
            >
              {signup ? "Log in" : "Create an account"}
            </Link>
          </p>
          <p className="mt-8 flex items-center justify-center gap-2 text-[11px] text-slate-400">
            <ShieldCheck size={13} /> One account for all your Raudah journeys.
          </p>
        </div>
        <div className="flex justify-center gap-5 text-[11px] text-slate-500">
          <Link href="/terms">Terms of service</Link>
          <Link href="/privacy">Privacy policy</Link>
          <Link href="/contact">Help</Link>
        </div>
      </div>
    </main>
  );
}

function AppNavigation({ mobile = false }: { mobile?: boolean }) {
  const { isSignedIn } = useUser();
  const { flightsStatus } = useOtaVisibility();
  const items = [
    { label: "Explore", href: "/app", Icon: Compass, active: true },
    ...(flightsStatus === "disabled" ? [] : [
      { label: "Flights", href: "/flights", Icon: Plane, active: false },
    ]),
    {
      label: "My trips",
      href: isSignedIn ? "/dashboard/my-trips" : "/app/login",
      Icon: Ticket,
      active: false,
    },
    { label: "Packages", href: "/packages", Icon: Package, active: false },
    {
      label: "Account",
      href: isSignedIn ? "/dashboard/profile" : "/app/login",
      Icon: UserRound,
      active: false,
    },
  ];
  return (
    <nav
      aria-label={mobile ? "App bottom navigation" : "App navigation"}
      className={mobile ? "flex" : "space-y-2"}
    >
      {items.map(({ label, href, Icon, active }) => (
        <Link
          key={label}
          href={href}
          aria-current={active ? "page" : undefined}
          className={`${focusStyle} ${mobile ? "flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-xl text-[11px]" : "flex min-h-12 items-center gap-3 rounded-xl px-4 text-sm"} ${active ? (mobile ? "bg-[#EEF0FF] font-bold text-[#2D3199]" : "bg-[#ECEEF9] font-bold text-[#2D3199]") : "text-slate-600 hover:bg-slate-50 hover:text-[#2D3199]"}`}
        >
          <Icon size={mobile ? 21 : 19} strokeWidth={active ? 2.5 : 1.8}
            aria-hidden="true"
            className={mobile && Icon === Ticket ? "box-content rounded-xl bg-[#2D3199] px-2.5 py-1 text-white" : mobile ? "py-1 box-content" : undefined} />
          <span>{label}</span>
        </Link>
      ))}
    </nav>
  );
}

export default function TravelApp() {
  const [location, navigate] = useLocation();
  const { isLoaded, isSignedIn } = useUser();
  const login = /^\/app\/login(?:\/|$)/.test(location);
  const signup = /^\/app\/signup(?:\/|$)/.test(location);
  const auth = login || signup;
  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
    if (auth && isLoaded && isSignedIn) navigate("/app", { replace: true });
  }, [location, auth, isLoaded, isSignedIn, navigate]);
  if (auth)
    return isSignedIn ? (
      <div
        role="status"
        className="flex min-h-screen items-center justify-center text-[#2D3199]"
      >
        Taking you to your journeys…
      </div>
    ) : (
      <AppAuth signup={signup} />
    );
  if (location !== "/app" && location !== "/app/")
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
        <div>
          <h1 className="text-xl font-bold">This page hasn’t landed yet.</h1>
          <Link
            href="/app"
            className="mt-4 inline-flex text-sm font-bold text-[#2D3199]"
          >
            Back to explore
          </Link>
        </div>
      </div>
    );
  return (
    <div className="raudah-surface min-h-[100dvh] bg-[#F6F8FE] text-slate-900">
      <a
        href="#app-main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-white focus:p-3"
      >
        Skip to content
      </a>
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-[224px] flex-col border-r border-slate-200 bg-white px-5 py-8 overflow-y-auto md:flex print:hidden">
        <div className="px-2">
          <Brand />
        </div>
        <p className="mb-4 mt-12 px-4 text-[9px] font-bold uppercase tracking-[.2em] text-slate-400">
          Your travel companion
        </p>
        <AppNavigation />
        <div className="mt-auto">
          <div className="mb-5 rounded-2xl bg-[#F6F8FE] p-4">
            <span className="flex h-8 w-8 items-center justify-center rounded-full bg-white text-[#C42D00]">
              <Headphones size={17} />
            </span>
            <p className="mt-3 text-xs font-bold">Travel with a little help.</p>
            <Link
              href="/contact"
              className="mt-2 inline-flex items-center gap-1 text-[11px] font-semibold text-[#2D3199]"
            >
              Contact our team <ArrowRight size={12} />
            </Link>
          </div>
          <Link
            href="/"
            className="flex items-center gap-2 px-3 text-xs text-slate-500"
          >
            <ArrowLeft size={14} /> Visit our website
          </Link>
        </div>
      </aside>
      <main
        id="app-main"
        className="px-4 pb-[calc(6rem+var(--raudah-safe-bottom))] sm:px-7 md:ml-[224px] md:px-8 md:pb-10 lg:px-12"
      >
        <div className="mx-auto max-w-[1100px] raudah-page-width">
          <AppHome />
        </div>
      </main>
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-[#DCE3F0] bg-white/95 px-2 pb-[calc(.375rem+var(--raudah-safe-bottom))] pt-1.5 shadow-[0_-6px_24px_rgba(28,31,102,.06)] backdrop-blur-xl md:hidden print:hidden">
        <AppNavigation mobile />
      </div>
    </div>
  );
}
