import { useEffect, useState } from "react";
import {
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Eye,
  Info,
  MessageSquareText,
  Plane,
  PowerOff,
  RotateCcw,
} from "lucide-react";
import { travelInput } from "@/lib/ota";
import {
  normalizeTravelPublicStatus,
  type TravelPublicStatus,
} from "@/lib/otaVisibility";

export interface TravelVisibilityPatch {
  flightsPublicStatus?: TravelPublicStatus;
  hotelsPublicStatus?: TravelPublicStatus;
  travelComingSoonMessage?: string;
}

export interface TravelVisibilityControlProps {
  flightsStatus: TravelPublicStatus;
  hotelsStatus: TravelPublicStatus;
  comingSoonMessage?: string;
  busy?: boolean;
  onApply: (patch: TravelVisibilityPatch, label: string) => Promise<void>;
}

const MAX_MESSAGE_LENGTH = 320;
const STATUS_OPTIONS: readonly TravelPublicStatus[] = [
  "live",
  "coming_soon",
  "disabled",
];

const STATUS_META: Record<
  TravelPublicStatus,
  {
    badgeLabel: string;
    segmentLabel: string;
    badgeClass: string;
    dotClass: string;
    segmentActiveClass: string;
  }
> = {
  live: {
    badgeLabel: "Live",
    segmentLabel: "On (Live)",
    badgeClass: "border-emerald-200 bg-emerald-50 text-emerald-800",
    dotClass: "bg-emerald-500",
    segmentActiveClass:
      "bg-emerald-600 text-white shadow-sm ring-1 ring-emerald-700/20",
  },
  coming_soon: {
    badgeLabel: "Coming Soon",
    segmentLabel: "Coming Soon",
    badgeClass: "border-amber-200 bg-amber-50 text-amber-900",
    dotClass: "bg-amber-500",
    segmentActiveClass:
      "bg-amber-400 text-slate-950 shadow-sm ring-1 ring-amber-600/25",
  },
  disabled: {
    badgeLabel: "Off",
    segmentLabel: "Off",
    badgeClass: "border-slate-200 bg-slate-100 text-slate-700",
    dotClass: "bg-slate-400",
    segmentActiveClass:
      "bg-slate-700 text-white shadow-sm ring-1 ring-slate-800/20",
  },
};

function singleServiceNotice(
  service: "Flight" | "Hotel",
  status: TravelPublicStatus,
): string {
  if (status === "live") return `${service} search is now Live.`;
  if (status === "coming_soon") return `${service} search set to Coming Soon.`;
  return `${service} search turned Off.`;
}

export default function TravelVisibilityControl({
  flightsStatus,
  hotelsStatus,
  comingSoonMessage = "",
  busy = false,
  onApply,
}: TravelVisibilityControlProps) {
  const flights = normalizeTravelPublicStatus(flightsStatus);
  const hotels = normalizeTravelPublicStatus(hotelsStatus);
  const savedMessage = (comingSoonMessage || "").trim();

  const [showMessageEditor, setShowMessageEditor] = useState(false);
  const [draftMessage, setDraftMessage] = useState(comingSoonMessage || "");

  useEffect(() => {
    setDraftMessage(comingSoonMessage || "");
  }, [comingSoonMessage]);

  const bothLive = flights === "live" && hotels === "live";
  const bothComingSoon = flights === "coming_soon" && hotels === "coming_soon";
  const bothDisabled = flights === "disabled" && hotels === "disabled";

  const flightMeta = STATUS_META[flights];
  const hotelMeta = STATUS_META[hotels];
  const trimmedDraft = draftMessage.trim();

  async function applyPatch(
    patch: TravelVisibilityPatch,
    label: string,
  ): Promise<boolean> {
    try {
      await onApply(patch, label);
      return true;
    } catch {
      return false;
    }
  }

  return (
    <section
      aria-label="Flight and hotel public visibility controls"
      className="space-y-5 rounded-2xl border border-indigo-100 bg-white p-5 shadow-sm sm:p-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-[#2D3199]">
            <Eye size={20} aria-hidden="true" />
          </div>
          <div>
            <h2 className="text-lg font-bold text-[#1C1F66]">
              Flight &amp; Hotel Visibility
            </h2>
            <p className="mt-0.5 text-sm text-slate-600">
              Switch public Flight Search and Hotel Search between Live, Coming
              Soon, or Off in one click.
            </p>
          </div>
        </div>

        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center gap-2"
        >
          {busy && (
            <span className="text-xs font-semibold text-[#2D3199]">
              Updating…
            </span>
          )}
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-bold ${flightMeta.badgeClass}`}
          >
            <span
              className={`size-2 rounded-full ${flightMeta.dotClass}`}
              aria-hidden="true"
            />
            <Plane size={13} aria-hidden="true" />
            <span>Flights: {flightMeta.badgeLabel}</span>
          </span>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-bold ${hotelMeta.badgeClass}`}
          >
            <span
              className={`size-2 rounded-full ${hotelMeta.dotClass}`}
              aria-hidden="true"
            />
            <Building2 size={13} aria-hidden="true" />
            <span>Hotels: {hotelMeta.badgeLabel}</span>
          </span>
        </div>
      </div>

      <div
        role="group"
        aria-label="One-click visibility presets for Flights and Hotels"
        className="grid gap-2.5 sm:grid-cols-3"
      >
        <button
          type="button"
          aria-pressed={bothLive}
          disabled={busy || bothLive}
          onClick={() =>
            void applyPatch(
              { flightsPublicStatus: "live", hotelsPublicStatus: "live" },
              "Flight and hotel search are now Live.",
            )
          }
          className={`inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2D3199] focus-visible:ring-offset-2 ${
            bothLive
              ? "cursor-default border-emerald-700 bg-emerald-600 text-white ring-2 ring-emerald-200 ring-offset-1"
              : "border-transparent bg-emerald-600 text-white shadow-sm hover:bg-emerald-700"
          } ${busy ? "cursor-not-allowed opacity-60" : ""}`}
        >
          <CheckCircle2 size={16} aria-hidden="true" />
          Turn Both On (Live)
        </button>

        <button
          type="button"
          aria-pressed={bothComingSoon}
          disabled={busy || bothComingSoon}
          onClick={() =>
            void applyPatch(
              {
                flightsPublicStatus: "coming_soon",
                hotelsPublicStatus: "coming_soon",
              },
              "Flight and hotel search set to Coming Soon.",
            )
          }
          className={`inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2 ${
            bothComingSoon
              ? "cursor-default border-amber-500 bg-amber-400 text-slate-950 ring-2 ring-amber-200 ring-offset-1"
              : "border-amber-300 bg-amber-50 text-amber-950 hover:bg-amber-100"
          } ${busy ? "cursor-not-allowed opacity-60" : ""}`}
        >
          <Clock size={16} aria-hidden="true" />
          Set Both to Coming Soon
        </button>

        <button
          type="button"
          aria-pressed={bothDisabled}
          disabled={busy || bothDisabled}
          onClick={() =>
            void applyPatch(
              {
                flightsPublicStatus: "disabled",
                hotelsPublicStatus: "disabled",
              },
              "Flight and hotel search turned Off.",
            )
          }
          className={`inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border px-4 py-2.5 text-sm font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 focus-visible:ring-offset-2 ${
            bothDisabled
              ? "cursor-default border-rose-300 bg-rose-50 text-rose-900 ring-2 ring-rose-200 ring-offset-1"
              : "border-rose-200 bg-white text-slate-800 hover:border-rose-300 hover:bg-rose-50/70 hover:text-rose-900"
          } ${busy ? "cursor-not-allowed opacity-60" : ""}`}
        >
          <PowerOff size={16} aria-hidden="true" />
          Turn Both Off
        </button>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 text-sm font-bold text-[#1C1F66]">
              <Plane size={15} className="text-[#2D3199]" aria-hidden="true" />
              Flight Search
            </span>
            <span className="text-xs font-semibold text-slate-500">
              {flightMeta.badgeLabel}
            </span>
          </div>
          <div
            role="group"
            aria-label="Flight Search visibility"
            className="grid grid-cols-3 gap-1 rounded-xl border border-slate-200 bg-white p-1"
          >
            {STATUS_OPTIONS.map((option) => {
              const active = flights === option;
              const meta = STATUS_META[option];
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={active}
                  disabled={busy}
                  onClick={() => {
                    if (active || busy) return;
                    void applyPatch(
                      { flightsPublicStatus: option },
                      singleServiceNotice("Flight", option),
                    );
                  }}
                  className={`min-h-9 rounded-lg px-2 py-1.5 text-xs font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2D3199] ${
                    active
                      ? meta.segmentActiveClass
                      : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                  } disabled:cursor-not-allowed disabled:opacity-60`}
                >
                  {meta.segmentLabel}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 text-sm font-bold text-[#1C1F66]">
              <Building2
                size={15}
                className="text-[#2D3199]"
                aria-hidden="true"
              />
              Hotel Search
            </span>
            <span className="text-xs font-semibold text-slate-500">
              {hotelMeta.badgeLabel}
            </span>
          </div>
          <div
            role="group"
            aria-label="Hotel Search visibility"
            className="grid grid-cols-3 gap-1 rounded-xl border border-slate-200 bg-white p-1"
          >
            {STATUS_OPTIONS.map((option) => {
              const active = hotels === option;
              const meta = STATUS_META[option];
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={active}
                  disabled={busy}
                  onClick={() => {
                    if (active || busy) return;
                    void applyPatch(
                      { hotelsPublicStatus: option },
                      singleServiceNotice("Hotel", option),
                    );
                  }}
                  className={`min-h-9 rounded-lg px-2 py-1.5 text-xs font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2D3199] ${
                    active
                      ? meta.segmentActiveClass
                      : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                  } disabled:cursor-not-allowed disabled:opacity-60`}
                >
                  {meta.segmentLabel}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <p className="flex items-start gap-2.5 rounded-xl border border-indigo-100 bg-[#F7F8FF] px-4 py-3 text-xs leading-relaxed text-slate-700">
        <Info
          size={15}
          className="mt-0.5 shrink-0 text-[#2D3199]"
          aria-hidden="true"
        />
        <span>
          Your Travelport &amp; N credentials and supplier settings stay saved
          while Coming Soon or Off — you can still test Travelport connections
          in Settings and flip back to Live in one click.
        </span>
      </p>

      <div className="border-t border-slate-100 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            aria-expanded={showMessageEditor}
            aria-controls="travel-coming-soon-message-editor"
            onClick={() => setShowMessageEditor((open) => !open)}
            className="inline-flex items-center gap-2 text-sm font-semibold text-[#2D3199] transition-colors hover:text-[#1C1F66] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2D3199] focus-visible:ring-offset-2"
          >
            <MessageSquareText size={16} aria-hidden="true" />
            <span>Customize Coming Soon message</span>
            {showMessageEditor ? (
              <ChevronUp size={16} aria-hidden="true" />
            ) : (
              <ChevronDown size={16} aria-hidden="true" />
            )}
          </button>
          <span className="text-xs text-slate-500">
            {savedMessage ? "Custom message active" : "No custom message"}
          </span>
        </div>

        {showMessageEditor && (
          <div
            id="travel-coming-soon-message-editor"
            className="mt-3 space-y-3 rounded-xl border border-slate-200 bg-slate-50/70 p-4"
          >
            <label className="block text-sm font-semibold text-slate-800">
              Visitor Coming Soon message
              <textarea
                rows={3}
                maxLength={MAX_MESSAGE_LENGTH}
                value={draftMessage}
                onChange={(event) => setDraftMessage(event.target.value)}
                placeholder="Optional short note shown to visitors (leave blank to show no extra text)"
                className={`${travelInput} mt-1.5 min-h-24 resize-y font-normal`}
              />
            </label>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
              <span>
                Optional message shown when Flight or Hotel Search is set to
                Coming Soon. Leave blank to keep it clean with no extra text.
              </span>
              <span className="font-mono">
                {draftMessage.length}/{MAX_MESSAGE_LENGTH}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={busy || trimmedDraft === savedMessage}
                onClick={() =>
                  void applyPatch(
                    { travelComingSoonMessage: trimmedDraft },
                    trimmedDraft
                      ? "Coming Soon message saved."
                      : "Coming Soon message reset to default.",
                  )
                }
                className="inline-flex min-h-10 items-center justify-center rounded-xl bg-[#2D3199] px-4 py-2 text-xs font-bold text-white shadow-sm transition-colors hover:bg-[#212575] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Save message
              </button>
              <button
                type="button"
                disabled={busy || (!savedMessage && !trimmedDraft)}
                onClick={() => {
                  if (!savedMessage) {
                    setDraftMessage("");
                    return;
                  }
                  void applyPatch(
                    { travelComingSoonMessage: "" },
                    "Coming Soon message reset to default.",
                  ).then((ok) => {
                    if (ok) setDraftMessage("");
                  });
                }}
                className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-300 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RotateCcw size={14} aria-hidden="true" />
                Reset default
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
