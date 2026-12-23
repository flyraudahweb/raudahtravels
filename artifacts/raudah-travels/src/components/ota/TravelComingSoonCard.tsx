import { useId } from "react";
import { Link } from "wouter";
import {
  ArrowRight,
  Building2,
  Clock,
  Info,
  Phone,
  Plane,
  Sparkles,
} from "lucide-react";
import { DEFAULT_COMING_SOON_MESSAGE } from "@/lib/otaVisibility";

export interface TravelComingSoonCardProps {
  kind: "flight" | "hotel";
  status: "coming_soon" | "disabled";
  message?: string;
  compact?: boolean;
}

export function TravelComingSoonCard({
  kind,
  status,
  message,
  compact = false,
}: TravelComingSoonCardProps) {
  const headingId = useId();
  const isFlight = kind === "flight";
  const isComingSoon = status === "coming_soon";
  const Icon = isFlight ? Plane : Building2;

  const headline = isComingSoon
    ? isFlight
      ? "Raudah Flights — Coming Soon"
      : "Raudah Hotels — Coming Soon"
    : isFlight
      ? "Raudah Flights — Currently Unavailable"
      : "Raudah Hotels — Currently Unavailable";

  const bodyText = isComingSoon
    ? message?.trim() || DEFAULT_COMING_SOON_MESSAGE
    : isFlight
      ? "Online flight search is currently unavailable. Explore our Hajj & Umrah packages or contact our travel desk for booking assistance."
      : "Online hotel search is currently unavailable. Explore our Hajj & Umrah packages or contact our travel desk for accommodation assistance.";

  if (compact) {
    return (
      <section
        aria-labelledby={headingId}
        data-testid="travel-coming-soon-card"
        data-kind={kind}
        data-status={status}
        className={
          isComingSoon
            ? "relative overflow-hidden rounded-2xl border border-[#DCE3F0] bg-gradient-to-br from-[#EEF0FF]/80 via-white to-amber-50/50 p-5 sm:p-6"
            : "relative overflow-hidden rounded-2xl border border-slate-200 bg-slate-50/80 p-5 sm:p-6"
        }
      >
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-3.5 sm:gap-4">
            <div
              className={
                isComingSoon
                  ? "flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-[#1C1F66] text-white shadow-sm"
                  : "flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-slate-200/80 text-slate-600"
              }
            >
              <Icon size={22} aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="mb-1.5 flex flex-wrap items-center gap-2">
                {isComingSoon ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-xs font-bold text-amber-800">
                    <Clock size={12} aria-hidden="true" />
                    Coming Soon
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-xs font-bold text-slate-600">
                    <Info size={12} aria-hidden="true" />
                    Currently Unavailable
                  </span>
                )}
              </div>
              <h3
                id={headingId}
                className="text-lg font-extrabold tracking-tight text-[#1C1F66] sm:text-xl"
              >
                {headline}
              </h3>
              <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-slate-600">
                {bodyText}
              </p>
            </div>
          </div>
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-3">
          <Link
            href="/packages"
            className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[#2D3199] px-5 py-2.5 text-sm font-bold text-white shadow-sm transition-colors hover:bg-[#1C1F66] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2D3199] focus-visible:ring-offset-2"
          >
            Explore Hajj &amp; Umrah Packages
            <ArrowRight size={16} aria-hidden="true" />
          </Link>
          <Link
            href="/contact"
            className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-[#1C1F66] transition-colors hover:border-[#2D3199] hover:bg-[#EEF0FF]/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2D3199] focus-visible:ring-offset-2"
          >
            <Phone size={15} aria-hidden="true" />
            Contact Travel Desk
          </Link>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-labelledby={headingId}
      data-testid="travel-coming-soon-card"
      data-kind={kind}
      data-status={status}
      className={
        isComingSoon
          ? "relative overflow-hidden rounded-3xl border border-[#DCE3F0] bg-white shadow-[0_20px_70px_-25px_rgba(28,31,102,0.22)]"
          : "relative overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm"
      }
    >
      {isComingSoon && (
        <div
          aria-hidden="true"
          className="h-1.5 w-full bg-gradient-to-r from-[#1C1F66] via-[#2D3199] to-[#FF4E00]"
        />
      )}
      <div
        className={
          isComingSoon
            ? "bg-gradient-to-br from-[#EEF0FF]/65 via-white to-amber-50/35 p-6 sm:p-10"
            : "bg-slate-50/40 p-6 sm:p-10"
        }
      >
        <div className="max-w-3xl">
          <div className="mb-5 flex flex-wrap items-center gap-3">
            <div
              className={
                isComingSoon
                  ? "flex h-14 w-14 items-center justify-center rounded-2xl bg-[#1C1F66] text-white shadow-md shadow-[#1C1F66]/20"
                  : "flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100 text-slate-600"
              }
            >
              <Icon size={26} aria-hidden="true" />
            </div>
            {isComingSoon ? (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-3.5 py-1.5 text-xs font-bold uppercase tracking-wider text-amber-800">
                <Sparkles size={14} className="text-[#FF4E00]" aria-hidden="true" />
                Coming Soon
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-bold uppercase tracking-wider text-slate-600">
                <Info size={14} aria-hidden="true" />
                Currently Unavailable
              </span>
            )}
          </div>

          <h2
            id={headingId}
            className="text-2xl font-black tracking-tight text-[#1C1F66] sm:text-3xl"
          >
            {headline}
          </h2>
          <p className="mt-3 text-base leading-relaxed text-slate-600">
            {bodyText}
          </p>

          {isComingSoon && (
            <div className="mt-6 grid gap-3 sm:grid-cols-3">
              {(isFlight
                ? [
                    "Global & domestic routes",
                    "Transparent NGN fares",
                    "Dedicated travel desk support",
                  ]
                : [
                    "Makkah, Madinah & global stays",
                    "Clear cancellation policies",
                    "Dedicated travel desk support",
                  ]
              ).map((highlight) => (
                <div
                  key={highlight}
                  className="flex items-center gap-2 rounded-2xl border border-[#DCE3F0] bg-white/90 px-4 py-3 text-xs font-semibold text-[#1C1F66]"
                >
                  <Clock
                    size={14}
                    className="shrink-0 text-[#2D3199]"
                    aria-hidden="true"
                  />
                  <span>{highlight}</span>
                </div>
              ))}
            </div>
          )}

          <div className="mt-7 flex flex-wrap items-center gap-3">
            <Link
              href="/packages"
              className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl bg-[#2D3199] px-6 py-3 text-sm font-bold text-white shadow-sm transition-colors hover:bg-[#1C1F66] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2D3199] focus-visible:ring-offset-2"
            >
              Explore Hajj &amp; Umrah Packages
              <ArrowRight size={16} aria-hidden="true" />
            </Link>
            <Link
              href="/contact"
              className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-6 py-3 text-sm font-semibold text-[#1C1F66] transition-colors hover:border-[#2D3199] hover:bg-[#EEF0FF]/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2D3199] focus-visible:ring-offset-2"
            >
              <Phone size={15} aria-hidden="true" />
              Contact Travel Desk
            </Link>
            {!isComingSoon && (
              <Link
                href="/dashboard/my-trips"
                className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl border border-transparent px-4 py-3 text-sm font-semibold text-[#2D3199] transition-colors hover:bg-[#EEF0FF]/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2D3199] focus-visible:ring-offset-2"
              >
                Manage My Trips
                <ArrowRight size={15} aria-hidden="true" />
              </Link>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

export default TravelComingSoonCard;
