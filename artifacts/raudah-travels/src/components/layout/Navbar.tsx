import { useState } from "react";
import { Link, useRoute } from "wouter";
import { useUser, UserButton } from "@clerk/react";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { useGetProfile, getGetProfileQueryKey } from "@workspace/api-client-react";
import { Menu, Globe, Thermometer, MapPin, ChevronRight, Phone } from "lucide-react";

const NAV_LINKS = [
  { href: "/", label: "Home", exact: true },
  { href: "/flights", label: "Flights" },
  { href: "/hotels", label: "Hotels" },
  { href: "/packages", label: "Packages" },
  { href: "/about", label: "About" },
  { href: "/contact", label: "Contact" },
];

function NavLink({ href, label, exact }: { href: string; label: string; exact?: boolean }) {
  const [isActive] = useRoute(exact ? href : `${href}/*?`);
  return (
    <Link
      href={href}
      className={`relative text-sm font-semibold transition-colors group ${
        isActive ? "text-[#2D3199]" : "text-[#334155] hover:text-[#2D3199]"
      }`}
    >
      {label}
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
  const [mobileOpen, setMobileOpen] = useState(false);

  const getDashboardLink = () => {
    if (!profile) return "/dashboard";
    if (profile.role === "admin" || profile.role === "super_admin") return "/admin";
    if (profile.role === "agent") return "/agent";
    return "/dashboard";
  };

  return (
    <header className="fixed top-0 left-0 right-0 z-50 w-full bg-white/95 backdrop-blur-xl shadow-[0_1px_32px_rgba(45,49,153,0.08)] border-b border-[#DCE3F0]">
      {/* ── Main nav row (aligned with homepage hero & booking card max-w-7xl container) ── */}
      <div className="mx-auto flex h-16 w-full max-w-7xl items-center justify-between px-4 md:px-8">
        {/* Logo */}
        <Link href="/" className="flex items-center group">
          <img
            src="/logo.png"
            alt="Raudah Travels & Tours"
            className="h-10 w-auto object-contain transition-all duration-300"
          />
        </Link>

        {/* Desktop nav */}
        <nav className="hidden md:flex items-center gap-8">
          {NAV_LINKS.map((link) => (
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
                className="md:hidden w-9 h-9 rounded-xl flex items-center justify-center transition-all text-[#334155] hover:bg-[#F1F5F9]"
                data-testid="button-mobile-menu"
              >
                <Menu className="h-5 w-5" />
              </button>
            </SheetTrigger>
            <SheetContent
              side="left"
              aria-describedby={undefined}
              className="w-72 p-0 border-0"
              style={{ background: "linear-gradient(180deg, #12145C 0%, #1C1F66 100%)" }}
            >
              <SheetTitle className="sr-only">Navigation menu</SheetTitle>
              <MobileDrawer
                navLinks={NAV_LINKS}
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
  navLinks: { href: string; label: string }[];
  isLoaded: boolean;
  isSignedIn: boolean;
  dashboardLink: string;
  onClose: () => void;
}) {
  return (
    <div className="flex flex-col h-full overflow-y-auto px-6 pt-6 pb-8">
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
            {link.label}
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
            className="flex items-center justify-center gap-2 px-4 py-3.5 rounded-2xl bg-[#FF3B00] text-white font-black text-center shadow-[0_4px_14px_rgba(255,59,0,0.4)] hover:bg-[#D63200] transition-colors"
          >
            Get Started <ChevronRight className="w-4 h-4" />
          </Link>
        </div>
      )}
      {isLoaded && isSignedIn && (
        <Link
          href={dashboardLink}
          onClick={onClose}
          className="flex items-center justify-center gap-2 px-4 py-3.5 rounded-2xl bg-[#FF3B00] text-white font-black shadow-[0_4px_14px_rgba(255,59,0,0.4)] hover:bg-[#D63200] transition-colors"
        >
          My Dashboard <ChevronRight className="w-4 h-4" />
        </Link>
      )}

      {/* Contact phone strip */}
      <div className="mt-6 px-4 py-3 rounded-2xl bg-white/8 border border-white/10 flex flex-col gap-2 text-xs text-white/85">
        <span className="text-[10px] font-bold uppercase tracking-widest text-white/50">Call Us</span>
        <a href="tel:08036264607" className="flex items-center gap-2 hover:text-white transition-colors">
          <Phone className="w-3.5 h-3.5 text-[#FF3B00] shrink-0" />
          <span>08036264607</span>
        </a>
        <a href="tel:08034803504" className="flex items-center gap-2 hover:text-white transition-colors">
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
