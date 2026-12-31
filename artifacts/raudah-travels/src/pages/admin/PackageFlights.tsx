import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plane, Plus, Trash2 } from "lucide-react";
import type { TravelPackage } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";

type Flight = {
  id: string;
  airline: string;
  flightNumber?: string | null;
  outboundRoute?: string | null;
  returnRoute?: string | null;
  placesLeft?: number;
};
export type FlightPackage = TravelPackage & {
  flightRequired?: boolean;
  flightScheduleIds?: string[] | null;
};
export const needsAir = (type: string) =>
  type === "umrah" || type === "hajj" || type.includes("ticket");
type AirlineRow = {
  airline: string;
  city: string;
  originalCity?: string;
  detailed?: boolean;
};
const blank = () => ({ airline: "", city: "" });
export function initialAirlines(pkg?: FlightPackage): AirlineRow[] {
  if (!pkg?.flightScheduleIds?.length) return [blank()];
  const rows =
    pkg.packageDates?.filter((f) => pkg.flightScheduleIds?.includes(f.id)) ??
    [];
  // Closed or historic schedules can be absent from the open date list.
  // Keep these using the legacy carrier-only update instead of dropping routes.
  if (rows.length !== pkg.flightScheduleIds.length) {
    return pkg.airlines?.length
      ? pkg.airlines.map((airline) => ({ airline, city: "", detailed: true }))
      : [blank()];
  }
  const unique = new Map<string, AirlineRow>();
  for (const f of rows) {
    const airline = f.airline || "";
    const city = f.outboundRoute?.split(/\s*[-–→>]+\s*/)[0]?.trim() || "";
    const key = JSON.stringify([airline, city]);
    unique.set(key, {
      airline,
      city,
      originalCity: city,
      detailed: !!(
        unique.get(key)?.detailed ||
        f.returnRoute ||
        (f.outboundRoute !== city && f.outboundRoute)
      ),
    });
  }
  return [...unique.values()];
}

export function airlineFields(
  pkg: FlightPackage | undefined,
  names: AirlineRow[],
) {
  return {
    expectedFlightIds: pkg?.flightScheduleIds,
    expectedTravelDates: pkg ? [pkg.departureDate, pkg.returnDate] : undefined,
    packageAirlines: names
      .filter((n) => n.airline.trim())
      .map((row) => {
        const airline = row.airline.trim();
        const departureCity = row.city.trim();
        return departureCity || row.originalCity
          ? { airline, departureCity }
          : airline;
      }),
  };
}

const label = (f: Flight) =>
  [f.airline, f.flightNumber, f.outboundRoute, f.returnRoute]
    .filter(Boolean)
    .join(" · ");
async function read<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: "include",
    cache: "no-store",
    ...init,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Unable to load flights");
  return data;
}

export function FlightPlan({
  names,
  change,
  missing,
  cities,
}: {
  cities: string[];
  names: AirlineRow[];
  change: (names: AirlineRow[]) => void;
  missing: boolean;
}) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-bold text-[#334155]">Departures</span>
        {names.length < 50 && (
          <button
            type="button"
            className="inline-flex items-center gap-1 text-xs font-bold text-[#2D3199] hover:underline"
            onClick={() => change([...names, blank()])}
          >
            <Plus size={14} />
            Add another airline
          </button>
        )}
      </div>
      <datalist id="package-airlines">
        {[
          "EgyptAir",
          "Ethiopian Airlines",
          "flyadeal",
          "Saudia",
          "Air Peace",
          "Qatar Airways",
          "Turkish Airlines",
          "Emirates",
        ].map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <datalist id="departure-cities">
        {[
          ...new Set(
            [
              "Kano",
              "Abuja",
              "Lagos",
              "Kaduna",
              "Sokoto",
              "Maiduguri",
              "Ilorin",
              "Port Harcourt",
              ...cities,
            ].filter(Boolean),
          ),
        ].map((city) => (
          <option key={city} value={city} />
        ))}
      </datalist>
      {names.map((row, i) => (
        <div key={i} className="flex items-end gap-1">
          <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
            <label className="min-w-0 text-xs font-semibold text-slate-700">
              Airline
              <span className="relative mt-1 block">
                <Plane
                  className="absolute left-3 top-3 text-[#2D3199]"
                  size={17}
                  aria-hidden
                />
                <Input
                  id={`package-airline-${i}`}
                  aria-label={i ? `Airline ${i + 1}` : "Airline"}
                  className="rounded-xl pl-10 h-11 font-normal"
                  list="package-airlines"
                  placeholder="Choose or type an airline"
                  maxLength={80}
                  minLength={2}
                  required={!!row.city.trim()}
                  value={row.airline}
                  onChange={(e) =>
                    change(
                      names.map((v, j) =>
                        j === i ? { ...v, airline: e.target.value } : v,
                      ),
                    )
                  }
                />
              </span>
            </label>
            <label className="min-w-0 text-xs font-semibold text-slate-700">
              Departure city
              <Input
                aria-label={i ? `Departure city ${i + 1}` : "Departure city"}
                list="departure-cities"
                className="mt-1 h-11 rounded-xl font-normal"
                placeholder={
                  row.detailed ? "Existing routes" : "Choose or type a city"
                }
                autoComplete="off"
                value={row.city}
                readOnly={row.detailed}
                maxLength={60}
                minLength={2}
                onChange={(e) =>
                  change(
                    names.map((v, j) =>
                      j === i ? { ...v, city: e.target.value } : v,
                    ),
                  )
                }
              />
            </label>
          </div>
          {names.length > 1 && (
            <button
              type="button"
              className="p-3 text-slate-500"
              aria-label={`Remove airline ${i + 1}`}
              onClick={() => change(names.filter((_, j) => i !== j))}
            >
              <Trash2 size={17} />
            </button>
          )}
        </div>
      ))}
      <p
        className={
          missing
            ? "text-xs font-semibold text-amber-800"
            : "text-xs text-slate-500"
        }
      >
        {missing
          ? "Add an airline to publish this package."
          : "Uses the package departure and return dates."}
      </p>
    </div>
  );
}

export function EditAirlines({
  cities,
  pkg,
  close,
  saved,
}: {
  pkg: FlightPackage;
  close: () => void;
  cities: string[];
  saved: () => void;
}) {
  const [names, change] = useState(() => initialAirlines(pkg));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fields = airlineFields(pkg, names);
  const format = new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!busy && !open) close();
      }}
    >
      <DialogContent className="max-h-[88dvh] overflow-y-auto rounded-3xl sm:max-w-xl">
        <DialogTitle>
          {pkg.flightScheduleIds?.length ? "Edit airline" : "Add airline"}
        </DialogTitle>
        <div className="rounded-2xl bg-[#F0F2FF] p-4 text-sm text-[#1C1F66]">
          <strong className="block mb-1">{pkg.name}</strong>
          {format.format(new Date(pkg.departureDate))} –{" "}
          {format.format(new Date(pkg.returnDate))}
        </div>
        <form
          className="space-y-5"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy || !fields.packageAirlines.length) return;
            setBusy(true);
            setError("");
            try {
              await read("/api/packages/" + encodeURIComponent(pkg.id), {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  ...fields,
                  flightRequired: true,
                  expectedStatus: pkg.status,
                  expectedActive: pkg.isActive,
                }),
              });
              saved();
            } catch (err) {
              setError(
                err instanceof Error ? err.message : "Could not save airline.",
              );
              setBusy(false);
            }
          }}
        >
          <fieldset disabled={busy}>
            <FlightPlan
              cities={cities}
              names={names}
              change={(v) => {
                change(v);
                setError("");
              }}
              missing={false}
            />
          </fieldset>
          {error && (
            <p role="alert" className="text-sm text-red-700">
              {error}
            </p>
          )}
          <Button
            type="submit"
            className="w-full rounded-xl bg-[#2D3199] h-11"
            disabled={busy || !fields.packageAirlines.length}
          >
            {busy ? "Saving…" : "Save airline"}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type Family = {
  id: string;
  reference: string;
  city: string;
  seats: number;
  members: string[];
};
export function AllocateFlights({
  pkg,
  close,
}: {
  pkg: TravelPackage;
  close: () => void;
}) {
  const url =
    "/api/admin/bookings/flight-allocation/" + encodeURIComponent(pkg.id);
  const { toast } = useToast(),
    qc = useQueryClient();
  const { data, isFetching, error, refetch } = useQuery({
    queryKey: [url],
    gcTime: 0,
    retry: false,
    queryFn: () => read<{ flights: Flight[]; groups: Family[] }>(url),
  });
  const [flight, setFlight] = useState(""),
    [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<Family[]>([]);
  const [busy, setBusy] = useState(false),
    [review, setReview] = useState(false);
  const option = data?.flights.find((f) => f.id === flight);
  const origin = option?.outboundRoute
    ?.split(/\s*[-–→]\s*/)[0]
    .trim()
    .toLowerCase();
  const groups = useMemo(
    () =>
      data?.groups.filter(
        (g) =>
          (!origin || !g.city || g.city === origin) &&
          g.reference.toLowerCase().includes(filter.trim().toLowerCase()),
      ) ?? [],
    [data, origin, filter],
  );
  const seats = selected.reduce((n, g) => n + g.seats, 0);
  const limit = option?.placesLeft ?? Infinity;
  const valid =
    !!option && seats > 0 && seats <= limit && !isFetching && !error;
  async function confirm() {
    if (!review || !valid || busy) return;
    setBusy(true);
    try {
      const saved = await read<{ groups: number; seats: number }>(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ flight, groups: selected }),
      });
      toast({
        title: `Assigned ${saved.seats} ${saved.seats === 1 ? "traveller" : "travellers"} in ${saved.groups} ${saved.groups === 1 ? "group" : "groups"}`,
      });
      for (const key of [
        "admin-pilgrims",
        "/api/packages",
        "pkg-pilgrims",
        "flight-options",
        "packages-for-booking",
        "packages-active",
      ])
        void qc.invalidateQueries({ queryKey: [key] });
      close();
    } catch (e) {
      toast({
        title:
          e instanceof Error
            ? e.message
            : "Check the booking list before retrying.",
        variant: "destructive",
      });
      setSelected([]);
      setReview(false);
      void refetch();
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) close();
      }}
    >
      <DialogContent className="max-h-[88vh] overflow-y-auto rounded-3xl sm:max-w-xl">
        <DialogTitle>Assign flights</DialogTitle>
        <div className="text-sm text-slate-600">
          <strong className="block text-[#1C1F66]">{pkg.name}</strong>
          {pkg.departureDate} → {pkg.returnDate}
        </div>
        {error ? (
          <p role="alert">{error.message}</p>
        ) : !data ? (
          <p>Checking seats…</p>
        ) : !data.groups.length ? (
          <p>No unassigned groups to review.</p>
        ) : (
          <>
            <p className="text-sm">
              {data.groups.length} unassigned groups. Families stay together.
              {origin &&
                " Only groups with a matching or unspecified departure city can be selected."}
            </p>
            <label className="text-sm font-semibold">
              Flight
              <select
                className="mt-2 w-full min-w-0 rounded-xl border bg-white p-3 text-sm"
                value={flight}
                disabled={busy || review}
                onChange={(e) => {
                  setFlight(e.target.value);
                  setSelected([]);
                  setFilter("");
                }}
              >
                <option value="">Choose a flight</option>
                {data.flights.map((f) => (
                  <option key={f.id} value={f.id} disabled={f.placesLeft === 0}>
                    {label(f)}
                    {f.placesLeft === 0 ? " (full)" : ""}
                  </option>
                ))}
              </select>
            </label>
            {!data.flights.length && (
              <p>Add an airline to this package first.</p>
            )}
            {option && (
              <>
                <div className="rounded-xl bg-[#F0F2FF] p-3 text-sm text-[#1C1F66]">
                  <strong>{label(option)}</strong>
                  <p>
                    {selected.length}{" "}
                    {selected.length === 1 ? "group" : "groups"} · {seats}{" "}
                    {seats === 1 ? "traveller" : "travellers"} selected
                  </p>
                </div>
                {!review && (
                  <>
                    <Input
                      aria-label="Filter booking reference"
                      placeholder="Filter by booking reference"
                      value={filter}
                      onChange={(e) => {
                        setFilter(e.target.value);
                        setSelected([]);
                      }}
                    />
                    <div className="flex justify-between text-sm font-semibold text-[#2D3199]">
                      <button
                        onClick={() => {
                          let remaining = limit;
                          const next: Family[] = [];
                          for (const g of groups)
                            if (next.length < 500 && g.seats <= remaining) {
                              next.push(g);
                              remaining -= g.seats;
                            }
                          setSelected(next);
                        }}
                      >
                        {option.placesLeft == null
                          ? "Select up to 500 groups"
                          : "Select groups that fit"}
                      </button>
                      <button onClick={() => setSelected([])}>Clear</button>
                    </div>
                  </>
                )}
                <div className="max-h-60 overflow-y-auto divide-y">
                  {(review ? selected : groups).map((g) => {
                    const checked = selected.some((x) => x.id === g.id);
                    return (
                      <label
                        key={g.id}
                        className="flex items-center gap-3 py-3 text-sm"
                      >
                        <input
                          type="checkbox"
                          className="size-4 accent-[#2D3199]"
                          checked={checked}
                          disabled={
                            review ||
                            (!checked &&
                              (seats + g.seats > limit ||
                                selected.length >= 500))
                          }
                          onChange={() =>
                            setSelected(
                              checked
                                ? selected.filter((x) => x.id !== g.id)
                                : [...selected, g],
                            )
                          }
                        />
                        <span className="flex-1 break-all">
                          {g.reference} · {g.city || "City unspecified"}
                        </span>
                        <strong>
                          {g.seats} {g.seats === 1 ? "traveller" : "travellers"}
                        </strong>
                      </label>
                    );
                  })}
                </div>
                {review && (
                  <p className="text-sm">
                    Check the airline and travellers before saving. Existing
                    payments and prices stay unchanged.
                  </p>
                )}
                <div className="flex justify-end gap-2">
                  {review && (
                    <Button
                      disabled={busy}
                      variant="outline"
                      onClick={() => setReview(false)}
                    >
                      Back
                    </Button>
                  )}
                  <Button
                    disabled={!valid || busy}
                    className="bg-[#2D3199] text-white"
                    onClick={() => (review ? confirm() : setReview(true))}
                  >
                    {busy
                      ? "Saving…"
                      : review
                        ? "Confirm assignment"
                        : "Review assignment"}
                  </Button>
                </div>
              </>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
