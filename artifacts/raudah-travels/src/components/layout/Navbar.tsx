import { portalFor } from "@/components/AccountGate";
import { useState } from "react";
import { Link, useRoute } from "wouter";
import { useUser, UserButton } from "@clerk/react";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { useGetProfile, getGetProfileQueryKey } from "@workspace/api-client-react";
import { Menu, Globe, Thermometer, MapPin, ChevronRight, Phone } from "lucide-react";
import { useOtaVisibility } from "@/lib/otaVisibility";

const NAV_LINKS = [
  { href: "/", label: "Home", exact: true },
  { href: "/packages", label: "Packages" },
  { href: "/flights", label: "Flights" },
  { href: "/hotels", label: "Hotels" },
  { href: "/about", label: "About" },
  { href: "/contact", label: "Contact" },
];

type VisibleNavLink = {
  href: string;
  label: string;
  exact?: boolean;
  badge?: string;
};

function NavLink({ href, label, exact, badge }: VisibleNavLink) {
  const [isActive] = useRoute(exact ? href : `${href}/*?`);
  return (
    <Link
      href={href}
      className={`relative inline-flex items-center gap-1.5 text-sm font-semibold transition-colors group ${
        isActive ? "text-[#2D3199]" : "text-[#334155] hover:text-[#2D3199]"
      }`}
    >
      <span>{label}</span>
      {badge && (
        <span className="rounded-full border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-bold uppercase leading-none tracking-wide text-amber-800">
          {badge}
        </span>
      )}
      <span
        className={`absolute -bottom-1 left-0 h-0.5 rounded-full transition-all duration-300 ${
          isActive ? "w-full bg-[#FF3B00]" : "w-0 bg-[#2D3199] group-hover:w-full"
        }`}
      />
    </Link>
  );
}

export function Navbar() {
  const { isSignedIn, isLoaded } = useUser();
  const { data: profile } = useGetProfile({
    query: { enabled: !!isSignedIn, queryKey: getGetProfileQueryKey() },
  });
  const { flightsStatus, hotelsStatus } = useOtaVisibility();
  const [mobileOpen, setMobileOpen] = useState(false);

  const visibleNavLinks: VisibleNavLink[] = NAV_LINKS.filter((link) => {
    if (link.href === "/flights" && flightsStatus === "disabled") return false;
    if (link.href === "/hotels" && hotelsStatus === "disabled") return false;
    return true;
  }).map((link) => ({
    ...link,
    badge:
      (link.href === "/flights" && flightsStatus === "coming_soon") ||
      (link.href === "/hotels" && hotelsStatus === "coming_soon")
        ? "Soon"
        : undefined,
  }));

  const getDashboardLink = () => portalFor(profile?.role ?? "") ?? "/auth/redirect";

  return (
    <header className="raudah-public-header fixed top-0 left-0 right-0 z-40 w-full print:hidden bg-white/95 backdrop-blur-xl shadow-[0_1px_32px_rgba(45,49,153,0.08)] border-b border-[#DCE3F0]">
      {/* ── Main nav row (aligned with homepage hero & booking card max-w-7xl container) ── */}
      <div className="mx-auto flex h-16 w-full max-w-7xl items-center justify-between px-4 md:px-8 raudah-page-width">
        {/* Logo */}
        <Link href="/" className="flex items-center group">
          <img
            src="/logo.png"
            alt="Raudah Travels & Tours"
            className="h-10 w-auto object-contain transition-all duration-300"
          />
        </Link>

        {/* Desktop nav */}
        <nav className="hidden lg:flex items-center gap-6 xl:gap-8">
          {visibleNavLinks.map((link) => (
            <NavLink key={link.href} {...link} />
          ))}
        </nav>

        {/* Right actions */}
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            className="hidden lg:flex items-center gap-1.5 text-xs font-semibold transition-colors px-2 py-1 rounded-lg text-[#64748B] hover:text-[#2D3199] hover:bg-[#F1F5F9]"
          >
            <Globe className="w-3.5 h-3.5" /> EN
          </button>

          {isLoaded && !isSignedIn && (
            <>
              <Link
                href="/sign-in"
                className="hidden md:block text-sm font-semibold transition-colors px-3 py-1.5 rounded-lg text-[#334155] hover:text-[#2D3199] hover:bg-[#F8F9FF]"
              >
                Log in
              </Link>
              <Link
                href="/sign-up"
                className="hidden md:inline-flex items-center gap-1.5 text-sm font-bold px-5 py-2 rounded-full transition-all duration-200 bg-[#2D3199] text-white hover:bg-[#25297F] shadow-[0_4px_14px_rgba(45,49,153,0.35)] hover:shadow-[0_6px_20px_rgba(45,49,153,0.45)] hover:-translate-y-0.5"
              >
                Get Started <ChevronRight className="w-3.5 h-3.5" />
              </Link>
            </>
          )}

          {isLoaded && isSignedIn && (
            <>
              <Link
                href={getDashboardLink()}
                className="hidden md:inline-flex items-center gap-1.5 text-sm font-bold px-5 py-2 rounded-full border transition-all duration-200 border-[#2D3199]/30 text-[#2D3199] hover:bg-[#EEF0FF]"
              >
                Dashboard
              </Link>
              <div className="rounded-full ring-2 transition-all ring-[#2D3199]/20">
                <UserButton />
              </div>
            </>
          )}

          <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
            <SheetTrigger asChild>
              <button
                type="button"
                aria-label="Open navigation menu"
                className="lg:hidden w-11 h-11 border border-[#DCE3F0] rounded-xl flex items-center justify-center transition-all text-[#334155] hover:bg-[#F1F5F9]"
                data-testid="button-mobile-menu"
              >
                <Menu className="h-5 w-5" />
              </button>
            </SheetTrigger>
            <SheetContent
              side="left"
              aria-describedby={undefined}
              className="w-[min(88vw,320px)] z-[60] p-0 border-0 text-white [&>button]:size-11 [&>button]:grid [&>button]:place-items-center [&>button]:top-[calc(.75rem+var(--raudah-safe-top))]"
              style={{ background: "linear-gradient(180deg, #12145C 0%, #1C1F66 100%)" }}
            >
              <SheetTitle className="sr-only">Navigation menu</SheetTitle>
              <MobileDrawer
                navLinks={visibleNavLinks}
                isLoaded={isLoaded}
                isSignedIn={!!isSignedIn}
                dashboardLink={getDashboardLink()}
                onClose={() => setMobileOpen(false)}
              />
            </SheetContent>
          </Sheet>
        </div>
      </div>
    </header>
  );
}

function MobileDrawer({
  navLinks,
  isLoaded,
  isSignedIn,
  dashboardLink,
  onClose,
}: {
  navLinks: VisibleNavLink[];
  isLoaded: boolean;
  isSignedIn: boolean;
  dashboardLink: string;
  onClose: () => void;
}) {
  return (
    <div className="flex flex-col h-full overflow-y-auto px-6 pt-[calc(1.5rem+var(--raudah-safe-top))] pb-[calc(2rem+var(--raudah-safe-bottom))]">
      {/* Logo */}
      <div className="flex items-center gap-3 mb-6">
        <img
          src="/logo.png"
          alt="Raudah Travels & Tours"
          className="h-10 w-auto object-contain"
          style={{ filter: "brightness(0) invert(1)" }}
        />
      </div>

      {/* Nav links */}
      <nav className="flex flex-col gap-1 flex-1">
        {navLinks.map((link) => (
          <Link
            key={link.href}
            href={link.href}
            onClick={onClose}
            className="flex items-center justify-between px-4 py-3.5 rounded-2xl text-white/75 hover:bg-white/10 hover:text-white transition-all font-semibold group"
          >
            <span className="inline-flex items-center gap-2">
              {link.label}
              {link.badge && (
                <span className="rounded-full border border-amber-300/40 bg-amber-400/20 px-2 py-0.5 text-[10px] font-bold uppercase leading-none tracking-wide text-amber-200">
                  {link.badge}
                </span>
              )}
            </span>
            <ChevronRight className="w-4 h-4 opacity-0 group-hover:opacity-100 transition-opacity" />
          </Link>
        ))}
      </nav>

      {/* Auth buttons */}
      {isLoaded && !isSignedIn && (
        <div className="space-y-2.5 mt-6">
          <Link
            href="/sign-in"
            onClick={onClose}
            className="flex items-center justify-center px-4 py-3 rounded-2xl text-white/75 border border-white/15 hover:bg-white/10 hover:text-white transition-all font-semibold"
          >
            Log in
          </Link>
          <Link
            href="/sign-up"
            onClick={onClose}
            className="flex items-center justify-center gap-2 px-4 py-3.5 rounded-2xl bg-[#C42D00] text-white font-black text-center shadow-[0_4px_14px_rgba(255,59,0,0.4)] hover:bg-[#D63200] transition-colors"
          >
            Get Started <ChevronRight className="w-4 h-4" />
          </Link>
        </div>
      )}
      {isLoaded && isSignedIn && (
        <Link
          href={dashboardLink}
          onClick={onClose}
          className="flex items-center justify-center gap-2 px-4 py-3.5 rounded-2xl bg-[#C42D00] text-white font-black shadow-[0_4px_14px_rgba(255,59,0,0.4)] hover:bg-[#D63200] transition-colors"
        >
          My Dashboard <ChevronRight className="w-4 h-4" />
        </Link>
      )}

      {/* Contact phone strip */}
      <div className="mt-6 px-4 py-3 rounded-2xl bg-white/8 border border-white/10 flex flex-col gap-2 text-xs text-white/85">
        <span className="text-[10px] font-bold uppercase tracking-widest text-white/50">Call Us</span>
        <a href="tel:08036264607" className="flex min-h-11 items-center gap-2 hover:text-white transition-colors">
          <Phone className="w-3.5 h-3.5 text-[#FF3B00] shrink-0" />
          <span>08036264607</span>
        </a>
        <a href="tel:08034803504" className="flex min-h-11 items-center gap-2 hover:text-white transition-colors">
          <Phone className="w-3.5 h-3.5 text-[#FF3B00] shrink-0" />
          <span>08034803504</span>
        </a>
      </div>

      {/* Bottom weather strip */}
      <div className="mt-3 px-4 py-3 rounded-2xl bg-white/5 border border-white/8 flex items-center gap-3 text-xs text-white/50">
        <Thermometer className="w-3.5 h-3.5 text-[#FF3B00] shrink-0" />
        <span>38°C</span>
        <span className="w-px h-3 bg-white/20" />
        <MapPin className="w-3.5 h-3.5 shrink-0" />
        <span>Makkah</span>
      </div>
    </div>
  );
}
