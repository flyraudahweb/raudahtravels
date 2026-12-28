import { BookingHelp } from "@/components/BookingHelp";
import { AuthBrand } from "./AuthBrand";
import { SignUp } from "@clerk/react";
import { Link } from "wouter";
import { MapPin, Clock, Calendar, ArrowLeft, Phone } from "lucide-react";
import { useState, useEffect } from "react";
import { MobileContactBar } from "@/components/layout/MobileContactBar";

export default function SignUpPage() {
  const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");
  const [now, setNow] = useState(new Date());

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);

  const liveDate = now.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }).replace(/ /g, "-");
  const liveTime = now.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: true });

  return (
    <div className="raudah-surface min-h-[100dvh] flex flex-col pt-[var(--raudah-safe-top)] pb-[var(--raudah-safe-bottom)]">
      <MobileContactBar />
      {/* Top info bar */}
      <div className="hidden md:block bg-[#1C1F66] text-white/80 text-xs">
        <div className="flex items-center justify-center gap-4 lg:gap-5 h-8">
          <a href="tel:08036264607" className="flex items-center gap-1.5 hover:text-white transition-colors">
            <Phone className="w-3 h-3 text-[#FF3B00]" /> 08036264607
          </a>
          <span className="w-px h-3 bg-white/20" />
          <a href="tel:08034803504" className="flex items-center gap-1.5 hover:text-white transition-colors">
            <Phone className="w-3 h-3 text-[#FF3B00]" /> 08034803504
          </a>
          <span className="w-px h-3 bg-white/20" />
          <span className="flex items-center gap-1.5"><Calendar className="w-3 h-3" /> {liveDate}</span>
          <span className="w-px h-3 bg-white/20" />
          <span className="flex items-center gap-1.5"><Clock className="w-3 h-3" /> {liveTime}</span>
          <span className="w-px h-3 bg-white/20" />
          <span className="flex items-center gap-1.5"><MapPin className="w-3 h-3" /> Makkah</span>
        </div>
      </div>

      <div className="flex flex-1">
        <AuthBrand />

        {/* Right form panel */}
        <div className="flex-1 flex flex-col items-center justify-center bg-[#F6F8FE] px-4 sm:px-6 py-8 sm:py-12 min-w-0">

          {/* Back to home */}
          <div className="w-full max-w-md mb-4">
            <Link href="/" className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#64748B] hover:text-[#2D3199] transition-colors group">
              <ArrowLeft className="w-4 h-4 group-hover:-translate-x-0.5 transition-transform" />
              Back to home
            </Link>
          </div>

          {/* Mobile logo */}
          <Link href="/" className="lg:hidden mb-6">
            <img src="/logo.png" alt="Raudah Travels & Tours" className="h-9 w-auto object-contain" />
          </Link>

          <div className="w-full max-w-md">
            <div className="mb-5 text-center lg:text-left">
              <h1 className="text-2xl font-black text-[#0F172A]">Create Your Account</h1>
              <p className="text-[#64748B] mt-1 text-sm">Book your pilgrimage in minutes — it's free</p>
            </div>

            <div className="bg-white rounded-2xl sm:rounded-3xl shadow-[0_4px_32px_rgba(45,49,153,0.08)] border border-[#DCE3F0] p-3 sm:p-6">
              <SignUp
                routing="path"
                path={`${basePath}/sign-up`}
                signInUrl={`${basePath}/sign-in`}
                forceRedirectUrl={`${basePath}/auth/redirect`}
                appearance={{
                  elements: {
                    rootBox: "w-full",
                    cardBox: "w-full shadow-none border-0 bg-transparent",
                    card: "shadow-none border-0 bg-transparent p-0",
                    headerTitle: "hidden",
                    headerSubtitle: "hidden",
                    header: "hidden",
                  }
                }}
              />
            </div>

            <BookingHelp />
            <p className="mt-5 text-center text-xs text-[#52617A]">
              Already have an account?{" "}
              <Link href="/sign-in" className="text-[#2D3199] font-bold hover:underline">Sign in here</Link>
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
