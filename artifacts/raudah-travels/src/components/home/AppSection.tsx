import { Link } from "wouter";
import {
  ArrowRight,
  Building2,
  CheckCircle2,
  Plane,
  Smartphone,
} from "lucide-react";
import aircraft from "@/assets/images/hero-aircraft.webp";
import { useOtaVisibility } from "@/lib/otaVisibility";

export default function AppSection() {
  const { flightsStatus, hotelsStatus } = useOtaVisibility();
  return (
    <section
      aria-labelledby="raudah-app-heading"
      className="bg-white py-10 md:py-12"
    >
      <div className="mx-auto grid max-w-7xl gap-4 px-4 md:px-8 lg:grid-cols-2 raudah-page-width">
        <div className="relative isolate overflow-hidden rounded-3xl raudah-gradient p-6 pb-56 text-white sm:p-7 sm:pb-7">
          <div className="relative z-10 sm:max-w-[54%]">
            <span className="mb-3 inline-flex items-center gap-2 text-xs font-medium text-white/80">
              <Smartphone size={16} aria-hidden="true" />
              Raudah on the go
            </span>
            <h2
              id="raudah-app-heading"
              className="text-2xl font-bold leading-tight text-white sm:text-3xl"
            >
              Your journey, always within reach.
            </h2>
            <p className="mt-2.5 text-sm leading-relaxed text-white/80">
              Search flights, explore hotels and discover Hajj &amp; Umrah
              packages in one simple place.
            </p>
            <p className="mt-5 inline-flex rounded-lg bg-white/15 px-3.5 py-1.5 text-xs font-semibold text-white sm:text-sm">
              Raudah App coming soon
            </p>
          </div>
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -bottom-12 right-5 w-[180px] rotate-[8deg] rounded-[28px] border-[6px] border-slate-900 bg-slate-50 p-2.5 sm:top-5 sm:bottom-auto sm:right-6 sm:w-[200px]"
          >
            <div className="mx-auto mb-2.5 h-3 w-16 rounded-full bg-slate-900" />
            <img src="/logo.png" alt="" className="mb-2 h-7 w-auto" />
            <img
              src={aircraft}
              alt=""
              loading="lazy"
              className="h-20 w-full rounded-lg object-cover"
            />
            <p className="mb-2 mt-2.5 text-sm font-bold text-slate-900">
              Where to next?
            </p>
            {(
              [
                [Plane, "Flights"],
                [Building2, "Hotels"],
                [CheckCircle2, "My trips"],
              ] as const
            ).map(([PreviewIcon, label]) => {
              return (
                <div
                  key={String(label)}
                  className="mb-1.5 flex items-center gap-2.5 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-semibold text-slate-700"
                >
                  <PreviewIcon size={14} className="text-[#2D3199]" />
                  {String(label)}
                </div>
              );
            })}
          </div>
        </div>
        <div className="grid gap-3.5 sm:grid-cols-2">
          {[
            {
              title: "Fly your way",
              text: "Compare itineraries, baggage and fare conditions before you book.",
              href: "/flights",
              cta: "Explore flights",
              icon: Plane,
              status: flightsStatus,
            },
            {
              title: "Stay somewhere special",
              text: "Choose available rooms with clear pricing and cancellation policies.",
              href: "/hotels",
              cta: "Discover hotels",
              icon: Building2,
              status: hotelsStatus,
            },
            {
              title: "Every journey, together",
              text: "Return to saved checkouts, view supplier confirmations and request support.",
              href: "/dashboard/my-trips",
              cta: "Open my trips",
              icon: CheckCircle2,
              status: "live" as const,
            },
          ].map((item, index) => {
            const isComingSoon = item.status === "coming_soon";
            const isDisabled = item.status === "disabled";
            const ctaText =
              isComingSoon || isDisabled ? "View status" : item.cta;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`group flex flex-col justify-between rounded-3xl border border-[#DCE3F0] p-5 transition-colors hover:border-[#2D3199]/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2D3199] ${index === 0 ? "sm:col-span-2 bg-[#F6F8FE]" : index === 2 ? "raudah-gradient" : "bg-white"}`}
              >
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <item.icon
                        size={20}
                        className={index === 2 ? "shrink-0 text-[#FF8149]" : "shrink-0 text-[#2D3199]"}
                        aria-hidden="true"
                      />
                      <h3 className={`text-lg font-bold ${index === 2 ? "text-white" : "text-slate-900"}`}>
                        {item.title}
                      </h3>
                    </div>
                    {isComingSoon && (
                      <span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-bold text-amber-800">
                        Coming soon
                      </span>
                    )}
                    {isDisabled && (
                      <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-[11px] font-bold text-slate-600">
                        Unavailable
                      </span>
                    )}
                  </div>
                  <p className={`mt-2 text-sm leading-relaxed ${index === 2 ? "text-white/85" : "text-slate-600"}`}>
                    {item.text}
                  </p>
                </div>
                <p
                  className={`mt-3 flex items-center gap-1.5 text-sm font-semibold ${index === 2 ? "text-white" : isDisabled ? "text-slate-600" : "text-[#2D3199]"}`}
                >
                  {ctaText}
                  <ArrowRight size={15} aria-hidden="true" />
                </p>
              </Link>
            );
          })}
        </div>
      </div>
    </section>
  );
}
