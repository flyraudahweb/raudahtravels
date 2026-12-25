import { Link, useLocation } from "wouter";
import { Phone, Mail, MapPin, ArrowRight } from "lucide-react";
import { SiFacebook, SiInstagram, SiX, SiYoutube, SiWhatsapp } from "react-icons/si";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";

const QUICK_LINKS = [
  { href: "/packages", label: "All Packages" },
  { href: "/packages?type=hajj", label: "Hajj 2026" },
  { href: "/packages?type=umrah", label: "Umrah Packages" },
  { href: "/about", label: "About Raudah" },
  { href: "/become-agent", label: "Become an Agent" },
  { href: "/dashboard", label: "Pilgrim Portal" },
];

const SUPPORT_LINKS = [
  { href: "/contact", label: "Contact Us" },
  { href: "/faq", label: "FAQs" },
  { href: "/terms", label: "Terms & Conditions" },
  { href: "/privacy", label: "Privacy Policy" },
  { href: "/dashboard/support", label: "Help Centre" },
];

const SOCIAL_DEFS = [
  { key: "facebook",  icon: SiFacebook,  label: "Facebook",   color: "hover:bg-[#1877F2]" },
  { key: "instagram", icon: SiInstagram, label: "Instagram",  color: "hover:bg-gradient-to-br hover:from-[#F58529] hover:via-[#DD2A7B] hover:to-[#8134AF]" },
  { key: "twitter",   icon: SiX,         label: "X / Twitter", color: "hover:bg-black" },
  { key: "youtube",   icon: SiYoutube,   label: "YouTube",    color: "hover:bg-[#FF0000]" },
];

const DEF_CONTACT = {
  phone:    "+234 800 RAUDAH (728-324)",
  whatsapp: "2348001234567",
  email:    "info@raudahtravels.com",
  address:  "14 Admiralty Way, Lekki Phase 1, Lagos, Nigeria",
};

const DEF_BADGES = [
  { icon: "🕌", label: "NAHCON Licensed" },
  { icon: "📋", label: "RC No. 1234567" },
  { icon: "🔐", label: "NIN Registered" },
  { icon: "⭐", label: "15+ Years Experience" },
  { icon: "🤝", label: "5,000+ Pilgrims Served" },
];

type SocialLinks  = Record<string, string>;
type ContactInfo  = { phone?: string; whatsapp?: string; email?: string; address?: string };
type Badge        = { icon: string; label: string };
type PubSettings  = { contact_info?: ContactInfo; social_links?: SocialLinks; trust_badges?: Badge[] };

export function Footer() {
  const [location] = useLocation();
  const [email, setEmail]       = useState("");
  const [subscribed, setSubscribed] = useState(false);

  const { data: pub } = useQuery<PubSettings>({
    queryKey: ["public-settings"],
    queryFn: async () => {
      const r = await fetch("/api/public/settings");
      return r.ok ? r.json() : {};
    },
    staleTime: 60_000,
  });

  const ci      = pub?.contact_info  ?? {};
  const sl      = pub?.social_links  ?? {};
  const badges  = pub?.trust_badges  ?? DEF_BADGES;

  const phone   = ci.phone    || DEF_CONTACT.phone;
  const whatsapp = ci.whatsapp || DEF_CONTACT.whatsapp;
  const emailAddr = ci.email  || DEF_CONTACT.email;
  const address = ci.address  || DEF_CONTACT.address;

  const primaryPhoneHref = phone.split(",")[0].replace(/[^\d+]/g, "") || phone.replace(/\s/g, "");
  const primaryWhatsappHref = whatsapp.split(",")[0].replace(/\D/g, "") || whatsapp.replace(/\D/g, "");

  const socials = SOCIAL_DEFS.map(s => ({ ...s, href: sl[s.key] || "#" }));

  return (
    <footer className="relative overflow-hidden"
      style={{ background: "linear-gradient(160deg, #07093A 0%, #0D0F52 40%, #12145C 100%)" }}>

      {/* Decorative blobs */}
      <div className="absolute inset-0 pointer-events-none overflow-hidden">
        <div className="absolute -top-32 -left-32 w-96 h-96 bg-[#2D3199]/25 rounded-full blur-[120px]" />
        <div className="absolute top-0 right-1/3 w-64 h-64 bg-[#FF3B00]/10 rounded-full blur-[100px]" />
        <div className="absolute bottom-0 right-0 w-80 h-80 bg-[#2D3199]/20 rounded-full blur-[120px]" />
        <div className="absolute inset-0 opacity-[0.035]"
          style={{ backgroundImage: "radial-gradient(circle, white 1px, transparent 1px)", backgroundSize: "28px 28px" }} />
      </div>

      {/* Orange accent line */}
      <div className="relative h-1 w-full"
        style={{ background: "linear-gradient(90deg, transparent 0%, #FF3B00 30%, #FF6B00 70%, transparent 100%)" }} />

      {/* Main content (aligned to booking card / navbar max-w-7xl container) */}
      <div className="relative mx-auto w-full max-w-7xl px-4 md:px-8 pt-12 pb-8">

        {/* Top row — 5 balanced columns */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[1.05fr_1.45fr_0.75fr_0.75fr_1.05fr] gap-8 pb-10 border-b border-white/8 items-start">

          {/* Brand column */}
          <div>
            <Link href="/" className="inline-flex items-center mb-4 group">
              <img
                src="/logo.png"
                alt="Raudah Travels & Tours"
                className="h-11 w-auto object-contain"
                style={{ filter: "brightness(0) invert(1)" }}
              />
            </Link>

            <p className="text-white/55 text-xs sm:text-sm leading-relaxed max-w-xs">
              Nigeria's most trusted Hajj &amp; Umrah operator. NAHCON licensed, serving pilgrims
              nationwide with premium, spiritually enriching journeys since 2009.
            </p>
          </div>

          {/* Dedicated Contact Numbers & Offices column */}
          <div className="min-w-0">
            <h3 className="text-white font-black text-sm uppercase tracking-widest mb-4 flex items-center gap-2">
              <span className="w-4 h-0.5 bg-[#FF3B00] inline-block" />
              Contact &amp; Offices
            </h3>
            <div className="space-y-2.5 text-xs text-white/60 leading-snug">
              <a href={`tel:${primaryPhoneHref}`}
                className="flex items-start gap-2.5 hover:text-white transition-colors group">
                <span className="w-6 h-6 rounded-lg bg-white/5 border border-white/8 flex items-center justify-center shrink-0 group-hover:bg-[#2D3199]/50 transition-colors">
                  <Phone className="w-3 h-3 text-[#FF3B00]" />
                </span>
                <span className="pt-0.5 font-medium break-words">{phone}</span>
              </a>
              <a href={`https://wa.me/${primaryWhatsappHref}`} target="_blank" rel="noopener noreferrer"
                className="flex items-start gap-2.5 hover:text-white transition-colors group">
                <span className="w-6 h-6 rounded-lg bg-white/5 border border-white/8 flex items-center justify-center shrink-0 group-hover:bg-[#25D366]/20 transition-colors">
                  <SiWhatsapp className="w-3 h-3 text-[#25D366]" />
                </span>
                <span className="pt-0.5 font-medium break-words">WhatsApp: +{whatsapp}</span>
              </a>
              <a href={`mailto:${emailAddr}`}
                className="flex items-start gap-2.5 hover:text-white transition-colors group">
                <span className="w-6 h-6 rounded-lg bg-white/5 border border-white/8 flex items-center justify-center shrink-0 group-hover:bg-[#2D3199]/50 transition-colors">
                  <Mail className="w-3 h-3 text-[#FF3B00]" />
                </span>
                <span className="pt-0.5 font-medium break-all">{emailAddr}</span>
              </a>
              <div className="flex items-start gap-2.5 pt-0.5">
                <span className="w-6 h-6 rounded-lg bg-white/5 border border-white/8 flex items-center justify-center shrink-0 mt-0.5">
                  <MapPin className="w-3 h-3 text-[#FF3B00]" />
                </span>
                <div className="min-w-0">
                  <p className="text-white font-bold">Head Office</p>
                  <p>{address}</p>
                </div>
              </div>
              <div className="flex items-start gap-2.5">
                <span className="w-6 h-6 rounded-lg bg-white/5 border border-white/8 flex items-center justify-center shrink-0 mt-0.5">
                  <MapPin className="w-3 h-3 text-[#FF3B00]" />
                </span>
                <div className="min-w-0">
                  <p className="text-white font-bold">Abuja Office</p>
                  <p>City scape/Shariff plaza block A no 208A first floor, Alexandria crescent wuse 2, Abuja</p>
                  <p className="text-[11px] text-white/50 mt-0.5">Tel: 08039789940 | WhatsApp: +2348035378973</p>
                </div>
              </div>
              <div className="flex items-start gap-2.5">
                <span className="w-6 h-6 rounded-lg bg-white/5 border border-white/8 flex items-center justify-center shrink-0 mt-0.5">
                  <MapPin className="w-3 h-3 text-[#FF3B00]" />
                </span>
                <div className="min-w-0">
                  <p className="text-white font-bold">Niger Republic Office</p>
                  <p>Adresse: Any koira Niamey-Niger</p>
                  <p className="text-[11px] text-white/50 mt-0.5">E-mail: Raudahniger@gmail.com</p>
                  <p className="text-[11px] text-white/50">Tel: +227 90-59-28-28 | 80-31-11-42 | 98-39-79-79</p>
                </div>
              </div>
            </div>
          </div>

          {/* Quick Links */}
          <div>
            <h3 className="text-white font-black text-sm uppercase tracking-widest mb-4 flex items-center gap-2">
              <span className="w-4 h-0.5 bg-[#FF3B00] inline-block" />
              Packages
            </h3>
            <ul className="space-y-2.5">
              {QUICK_LINKS.filter(link => location !== "/" || link.href !== "/become-agent").map((link) => (
                <li key={link.href}>
                  <Link href={link.href}
                    className="text-white/50 hover:text-white text-sm font-medium transition-colors flex items-center gap-2 group">
                    <span className="w-0 group-hover:w-3 overflow-hidden transition-all duration-200 shrink-0">
                      <ArrowRight className="w-3 h-3 text-[#FF3B00]" />
                    </span>
                    {link.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>

          {/* Support */}
          <div>
            <h3 className="text-white font-black text-sm uppercase tracking-widest mb-4 flex items-center gap-2">
              <span className="w-4 h-0.5 bg-[#FF3B00] inline-block" />
              Support
            </h3>
            <ul className="space-y-2.5">
              {SUPPORT_LINKS.map((link) => (
                <li key={link.href}>
                  <Link href={link.href}
                    className="text-white/50 hover:text-white text-sm font-medium transition-colors flex items-center gap-2 group">
                    <span className="w-0 group-hover:w-3 overflow-hidden transition-all duration-200 shrink-0">
                      <ArrowRight className="w-3 h-3 text-[#FF3B00]" />
                    </span>
                    {link.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>

          {/* Newsletter + Social */}
          <div className="sm:col-span-2 lg:col-span-1">
            <h3 className="text-white font-black text-sm uppercase tracking-widest mb-4 flex items-center gap-2">
              <span className="w-4 h-0.5 bg-[#FF3B00] inline-block" />
              Stay Updated
            </h3>
            <p className="text-white/45 text-xs leading-relaxed mb-3.5">
              Get early access to new packages, Hajj dates, and exclusive agent offers.
            </p>
            {subscribed ? (
              <div className="flex items-center gap-2 px-4 py-3 rounded-2xl bg-emerald-500/15 border border-emerald-500/25 text-emerald-300 text-sm font-semibold">
                <span className="w-5 h-5 rounded-full bg-emerald-500/20 flex items-center justify-center text-xs">✓</span>
                You're subscribed!
              </div>
            ) : (
              <form onSubmit={(e) => { e.preventDefault(); if (email) setSubscribed(true); }}
                className="flex flex-col gap-2">
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="your@email.com"
                  className="w-full px-4 py-2.5 rounded-xl bg-white/6 border border-white/10 text-white text-sm placeholder:text-white/25 focus:outline-none focus:border-[#FF3B00]/50 focus:bg-white/8 transition-all"
                />
                <button type="submit"
                  className="flex items-center justify-center gap-2 px-4 py-2.5 bg-[#FF3B00] hover:bg-[#D63200] text-white text-sm font-bold rounded-xl transition-colors">
                  Subscribe <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </form>
            )}

            {/* Dynamic social icons */}
            <div className="mt-5">
              <p className="text-white/30 text-[10px] uppercase tracking-widest font-bold mb-2.5">Follow Us</p>
              <div className="flex items-center gap-2">
                {socials.map(({ icon: Icon, label, href, color }) => (
                  <a key={label} href={href} aria-label={label}
                    target={href !== "#" ? "_blank" : undefined}
                    rel={href !== "#" ? "noopener noreferrer" : undefined}
                    className={`w-9 h-9 rounded-xl bg-white/6 border border-white/8 flex items-center justify-center text-white/50 hover:text-white ${color} hover:border-transparent transition-all duration-200 hover:scale-110`}>
                    <Icon className="w-3.5 h-3.5" />
                  </a>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Dynamic trust badges */}
        <div className="flex flex-wrap items-center gap-3 py-6 border-b border-white/8">
          {badges.map((badge, i) => (
            <span key={i}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/5 border border-white/8 text-white/45 text-xs font-semibold">
              <span>{badge.icon}</span>
              {badge.label}
            </span>
          ))}
        </div>

        {/* Bottom bar */}
        <div className="flex flex-col md:flex-row items-center justify-between gap-3 pt-6">
          <p className="text-white/30 text-xs">
            © {new Date().getFullYear()} Raudah Travels &amp; Tours Ltd. All rights reserved.
          </p>
          <div className="flex items-center gap-4 text-xs text-white/25">
            <Link href="/privacy" className="hover:text-white/60 transition-colors">Privacy</Link>
            <span>·</span>
            <Link href="/terms" className="hover:text-white/60 transition-colors">Terms</Link>
            <span>·</span>
            <Link href="/contact" className="hover:text-white/60 transition-colors">Contact</Link>
          </div>
          <p className="text-white/20 text-[10px] tracking-wider">
            Made with <span className="text-[#FF3B00]">♥</span> for Nigerian Pilgrims
          </p>
        </div>
      </div>
    </footer>
  );
}
