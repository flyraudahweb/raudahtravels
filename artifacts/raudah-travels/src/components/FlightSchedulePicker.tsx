import { useEffect, useRef, useState } from "react";
import { CheckCircle2, ChevronDown, PlaneLanding, PlaneTakeoff } from "lucide-react";
import { flightOrigin } from "@/lib/package-registration";

type Flight = {
  id: string;
  outbound?: string;
  outboundRoute?: string | null;
  returnDate?: string | null;
  returnRoute?: string | null;
  airline?: string | null;
};

const dateLabel = new Intl.DateTimeFormat("en-GB", {
  day: "numeric", month: "short", year: "numeric", timeZone: "UTC",
});
const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" });
const monthLabel = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

// These are calendar dates, not instants in the traveller's time zone.
function calendarDate(value?: string | null) {
  const day = value?.slice(0, 10);
  if (!day) return;
  const date = new Date(day + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day ? date : undefined;
}

function routeLabel(route?: string | null) {
  return route?.split(/\s*-\s*/).filter(Boolean).map(part =>
    part.trim().replace(/[A-Z]{4,}/g, word => word[0] + word.slice(1).toLowerCase())
  ).join(" → ");
}

function Leg({ returning, route, date }: { returning?: boolean; route?: string | null; date?: Date }) {
  const Icon = returning ? PlaneLanding : PlaneTakeoff;
  return (
    <span className="min-w-0 space-y-1">
      <span className="flex items-center gap-1.5 text-xs font-semibold text-[#2D3199]">
        <Icon aria-hidden className="h-4 w-4" />{returning ? "Return" : "Departure"}
      </span>
      <span className="block text-sm font-bold leading-snug text-slate-950">
        {date ? (
          <time dateTime={date.toISOString().slice(0, 10)}>
            <span className="hidden @[19rem]:inline">{weekday.format(date)}, </span>{dateLabel.format(date)}
          </time>
        ) : "Date pending"}
      </span>
      {route && <span className="block text-xs font-medium text-slate-600">{routeLabel(route)}</span>}
    </span>
  );
}

function Itinerary({ flight, selected }: { flight: Flight; selected?: boolean }) {
  const start = calendarDate(flight.outbound);
  const end = calendarDate(flight.returnDate);
  const nights = start && end ? (end.getTime() - start.getTime()) / 86400000 : 0;
  return (
    <span className="@container block min-w-0 text-left [overflow-wrap:anywhere]">
      <span className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-slate-700">
        <span className="flex flex-wrap items-center gap-2">
          {flight.airline?.trim() || "Flight schedule"}
          {nights > 0 && <span className="rounded-full bg-slate-100 px-2 py-1 text-slate-600">{nights} {nights === 1 ? "night" : "nights"}</span>}
        </span>
        {selected ? (
          <span className="flex items-center gap-1 text-emerald-800"><CheckCircle2 aria-hidden className="h-4 w-4" />Selected</span>
        ) : <span className="rounded-lg bg-[#EEF0FF] px-3 py-1.5 font-bold text-[#2D3199] group-hover:bg-[#2D3199] group-hover:text-white">Select</span>}
      </span>
      <span className="grid grid-cols-2 gap-2 divide-x divide-slate-200 [&>*:last-child]:pl-2">
        <Leg route={flight.outboundRoute} date={start} />
        <Leg returning route={flight.returnRoute} date={end} />
      </span>
    </span>
  );
}

export function FlightSummary({ flight }: { flight?: Flight }) {
  if (!flight) return null;
  return (
    <div className="rounded-xl border border-emerald-300 bg-emerald-50/70 p-3">
      <Itinerary flight={flight} selected />
    </div>
  );
}

const pageSize = 3;

function FlightChoices({ dates, choose }: { dates: Flight[]; choose: (id: string) => void }) {
  const [city, setCity] = useState("");
  const [month, setMonth] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const sorted = [...dates].sort((a, b) => (a.outbound || "9999").localeCompare(b.outbound || "9999"));
  const cities = [...new Set(sorted.map(flightOrigin))].sort();
  const byCity = cities.length > 1 && cities.includes(city) ? city : "";
  const departures = byCity ? sorted.filter(d => flightOrigin(d) === byCity) : sorted;
  const months = [...new Set(departures.map(d => calendarDate(d.outbound)?.toISOString().slice(0, 7)).filter(m => m !== undefined))];
  const byMonth = months.length > 1 && months.includes(month) ? month : "";
  const options = byMonth ? departures.filter(d => d.outbound?.startsWith(byMonth)) : departures;
  const filterStyle = "mt-1 block w-full min-w-0 rounded-lg border border-slate-300 bg-white p-2.5 text-sm font-medium text-slate-900";
  return (
    <div className="space-y-2">
      {(cities.length > 1 || (dates.length > pageSize && months.length > 1)) && (
        <div className="flex flex-wrap gap-2 text-xs font-semibold text-slate-600">
          {cities.length > 1 && (
            <label className="min-w-0 flex-[1_1_9rem]">Flying from
              <select className={filterStyle} value={byCity} onChange={e => {
                setCity(e.target.value); setMonth(""); setLimit(pageSize);
              }}>
                <option value="">All cities</option>
                {cities.map(c => <option key={c} value={c}>{routeLabel(c)}</option>)}
              </select>
            </label>
          )}
          {dates.length > pageSize && months.length > 1 && (
            <label className="min-w-0 flex-[1_1_9rem]">Travel month
              <select className={filterStyle} value={byMonth} onChange={e => {
                setMonth(e.target.value); setLimit(pageSize);
              }}>
                <option value="">All months</option>
                {months.map(m => <option key={m} value={m}>{monthLabel.format(calendarDate(m + "-01"))}</option>)}
              </select>
            </label>
          )}
        </div>
      )}
      {options.slice(0, limit).map(flight => (
        <button key={flight.id} type="button" onClick={() => choose(flight.id)}
          className="group block w-full rounded-xl border border-slate-300 bg-white p-3 transition-colors hover:border-[#2D3199] focus-visible:outline-2 focus-visible:outline-indigo-600">
          <Itinerary flight={flight} />
        </button>
      ))}
      {options.length > limit && (
        <button type="button" onClick={() => setLimit(limit + pageSize)}
          className="flex min-h-11 w-full items-center justify-center gap-1 text-sm font-semibold text-[#2D3199]">
          Show more flights ({options.length - limit} left)<ChevronDown aria-hidden className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}

type PickerProps = {
  dates: Flight[];
  value?: string;
  onChange: (id: string) => void;
  optional?: boolean;
  unavailableCities?: string[];
};

export default function FlightSchedulePicker({ unavailableCities, ...props }: PickerProps) {
  return (
    <div className="min-w-0">
      <ScheduleOptions {...props} />
      {!!props.dates.length && !!unavailableCities?.length && (
        <p className="mt-2 text-xs text-slate-600">
          {unavailableCities.map(routeLabel).join(", ")} · No upcoming flights
        </p>
      )}
    </div>
  );
}

function ScheduleOptions({ dates, value, onChange, optional }: PickerProps) {
  const group = useRef<HTMLFieldSetElement>(null);
  const [changing, setChanging] = useState(false);
  const selected = dates.find(d => d.id === value);
  const onlyFlight = !optional && !value && dates.length === 1 ? dates[0].id : undefined;
  useEffect(() => {
    if (onlyFlight) onChange(onlyFlight);
  }, [onlyFlight, onChange]);
  const alternatives = dates.filter(d => d.id !== value);
  const choose = (id: string) => {
    setChanging(false);
    onChange(id);
    // The clicked button is removed. Keep keyboard focus at this traveller.
    group.current?.focus();
  };
  if (optional && value && !selected) return (
    <div role="alert" className="text-sm text-amber-800">
      This flight is no longer available.
      <button type="button" className="ml-2 font-bold underline" onClick={() => choose("")}>Clear selection</button>
    </div>
  );
  if (!dates.length) return (
    <p role="alert" className="text-sm text-amber-800">No upcoming flights are available.{!optional && " Choose another package."}</p>
  );
  return (
    <fieldset ref={group} tabIndex={-1} className="min-w-0 space-y-2 rounded-xl focus-visible:outline-indigo-600">
      <legend className={selected ? "sr-only" : "text-sm font-bold text-[#1C1F66]"}>
        {selected ? "Selected flight" : "Choose a flight"}{optional ? " (optional)" : ""}
      </legend>
      {value && !selected && <p role="alert" className="text-sm text-amber-800">Your previous flight is no longer available. Choose a new flight.</p>}
      {selected && (
        <>
          <FlightSummary flight={selected} />
          {(alternatives.length > 0 || optional) && <div className="flex flex-wrap justify-between gap-2 text-sm font-semibold text-[#2D3199]">
            {alternatives.length > 0 && (
              <button type="button" className="min-h-10" aria-expanded={changing} onClick={() => setChanging(!changing)}>
                {changing ? "Keep selected flight" : "Change flight"}
              </button>
            )}
            {optional && <button type="button" className="min-h-10" onClick={() => choose("")}>Clear selection</button>}
          </div>}
        </>
      )}
      {(!selected || changing) && alternatives.length > 0 && (
        <FlightChoices dates={alternatives} choose={choose} />
      )}
    </fieldset>
  );
}
