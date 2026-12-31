import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plane, Plus, Trash2 } from "lucide-react";
import type { TravelPackage } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";

type Leg = {
  airline: string;
  flightNumber: string;
  outboundRoute: string;
  returnRoute: string;
  capacity: string;
};
type Flight = Omit<Leg, "capacity"> & {
  id: string;
  capacity: number | null;
  outbound: string;
  returnDate: string;
  status: string;
  placesLeft?: number;
};
export type FlightPackage = TravelPackage & {
  flightRequired?: boolean;
  flightScheduleIds?: string[] | null;
};
type Plan = { ids: string[]; added: Leg[] };
export const needsAir = (type: string) =>
  type === "umrah" || type === "hajj" || type.includes("ticket");
export const emptyLeg = (): Leg => ({
  airline: "",
  flightNumber: "",
  outboundRoute: "",
  returnRoute: "",
  capacity: "",
});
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
  start,
  end,
  plan,
  change,
  initial,
  missing,
}: {
  start: string;
  end: string;
  plan: Plan;
  change: (plan: Plan) => void;
  initial?: FlightPackage;
  missing: boolean;
}) {
  const ready = !!start && !!end && end >= start;
  const list = useQuery({
    queryKey: ["flight-options", start, end, initial?.id],
    enabled: ready,
    retry: 1,
    queryFn: () =>
      read<{ dates: Flight[] }>(
        "/api/package-dates?" +
          new URLSearchParams({
            forPackage: initial?.id || "",
            outbound: start,
            returnDate: end,
            inventory: "true",
          }),
      ),
  });
  const flights = list.data?.dates || [];
  const stale = plan.ids.filter((id) => !flights.some((f) => f.id === id));
  const add = () => change({ ...plan, added: [...plan.added, emptyLeg()] });
  const fields = [
    ["airline", "Airline", "EgyptAir"],
    ["flightNumber", "Flight number (optional)", "MS 880"],
    ["outboundRoute", "Outbound route", "Kano–Jeddah"],
    ["returnRoute", "Return route", "Madinah–Kano"],
    ["capacity", "Confirmed seats", "30"],
  ] as const;
  return (
    <section className="sm:col-span-2 min-w-0 rounded-2xl border border-indigo-100 bg-[#F8F9FF] p-4 space-y-3">
      <div className="flex items-center justify-between gap-2 text-[#1C1F66]">
        <h3 className="flex items-center gap-2 font-bold">
          <Plane size={17} /> Confirmed flights
        </h3>
        <span className="rounded-full bg-white px-2 py-1 text-xs font-bold">
          {plan.ids.length} attached{plan.added.length > 0 && ` · ${plan.added.length} new`}
        </span>
      </div>
      <p className="text-xs leading-relaxed text-slate-600">
        {ready
          ? "Choose every flight customers can book. Selecting the same flight for another package shares its seats."
          : "Enter departure and return dates above to choose or add flights."}
      </p>
      {ready && (
        <>
          {list.isLoading ? (
            <p className="text-sm">Finding flights…</p>
          ) : list.isError ? (
            <button
              type="button"
              className="text-sm font-semibold text-red-700"
              onClick={() => list.refetch()}
            >
              Could not load flights. Retry
            </button>
          ) : (
            <div className="max-h-56 space-y-2 overflow-y-auto">
              {flights.map((f) => {
                const checked = plan.ids.includes(f.id);
                const invalid =
                  f.status !== "open" ||
                  !f.capacity ||
                  !f.airline ||
                  !f.outboundRoute ||
                  !f.returnRoute;
                return (
                  <label
                    key={f.id}
                    className={`flex items-start gap-3 rounded-xl border bg-white p-3 text-sm ${checked ? "border-[#2D3199]" : "border-slate-200"}`}
                  >
                    <input
                      className="mt-1 size-4 shrink-0 accent-[#2D3199]"
                      type="checkbox"
                      checked={checked}
                      disabled={!checked && invalid}
                      onChange={() =>
                        change({
                          ...plan,
                          ids: checked
                            ? plan.ids.filter((id) => id !== f.id)
                            : [...plan.ids, f.id],
                        })
                      }
                    />
                    <span className="min-w-0 break-words">
                      <strong>
                        {f.airline || "Airline missing"} {f.flightNumber}
                      </strong>
                      <span className="block text-xs text-slate-600">
                        {f.outboundRoute} · {f.returnRoute}
                      </span>
                      <span className="block text-xs text-[#2D3199]">
                        {invalid
                          ? "Check route, seats or status in Flight Schedules"
                          : `${f.placesLeft} of ${f.capacity} seats left`}
                      </span>
                    </span>
                  </label>
                );
              })}
              {!flights.length && (
                <p className="text-xs text-slate-600">
                  No saved flights on these dates.
                </p>
              )}
            </div>
          )}
          {list.isSuccess && stale.length > 0 && (
            <button
              type="button"
              className="text-sm text-red-700 underline"
              onClick={() =>
                change({
                  ...plan,
                  ids: plan.ids.filter((id) => !stale.includes(id)),
                })
              }
            >
              Remove {stale.length} flight(s) outside these dates
            </button>
          )}
          <datalist id="package-carriers">
            {[
              "EgyptAir",
              "Ethiopian Airlines",
              "flyadeal",
              "Saudia",
              "Air Peace",
              "Max Air",
              "Qatar Airways",
              "Turkish Airlines",
            ].map((a) => (
              <option key={a} value={a} />
            ))}
          </datalist>
          {plan.added.map((leg, i) => (
            <div key={i} className="space-y-3 rounded-xl border bg-white p-3">
              <div className="flex items-center justify-between text-sm font-bold">
                New flight {i + 1}
                <button
                  type="button"
                  aria-label={`Remove flight ${i + 1}`}
                  onClick={() =>
                    change({
                      ...plan,
                      added: plan.added.filter((_, j) => j !== i),
                    })
                  }
                >
                  <Trash2 size={17} />
                </button>
              </div>
              <p className="text-xs text-[#2D3199]">
                {start} → {end}
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                {fields.map(([key, title, example]) => (
                  <label
                    className="min-w-0 text-xs font-semibold text-slate-700"
                    key={key}
                  >
                    {title}
                    <Input
                      className="mt-1 rounded-xl"
                      list={key === "airline" ? "package-carriers" : undefined}
                      type={key === "capacity" ? "number" : "text"}
                      min={1}
                      max={100000}
                      required={key !== "flightNumber"}
                      value={leg[key]}
                      placeholder={example}
                      onChange={(e) =>
                        change({
                          ...plan,
                          added: plan.added.map((row, j) =>
                            i === j ? { ...row, [key]: e.target.value } : row,
                          ),
                        })
                      }
                    />
                  </label>
                ))}
              </div>
            </div>
          ))}
          <Button
            variant="outline"
            type="button"
            disabled={plan.added.length >= 12}
            className="w-full rounded-xl text-[#2D3199]"
            onClick={add}
          >
            <Plus size={16} />
            Add a flight
          </Button>
        </>
      )}
      {missing && (
        <p role="alert" className="text-sm font-medium text-amber-900">
          Attach at least one confirmed flight to publish. You can save a draft
          now.
        </p>
      )}
    </section>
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
    .split(/\s*[-–→]\s*/)[0]
    .trim()
    .toLowerCase();
  const groups = useMemo(
    () =>
      data?.groups.filter(
        (g) =>
          (!g.city || g.city === origin) &&
          g.reference.toLowerCase().includes(filter.trim().toLowerCase()),
      ) ?? [],
    [data, origin, filter],
  );
  const seats = selected.reduce((n, g) => n + g.seats, 0);
  const limit = option?.placesLeft ?? 0;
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
        title: `Assigned ${saved.seats} ${saved.seats===1?"traveller":"travellers"} in ${saved.groups} ${saved.groups===1?"group":"groups"}`,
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
              {data.groups.length} unassigned groups. Only groups with a
              matching or unspecified departure city can be selected. Families
              stay together.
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
                  <option key={f.id} value={f.id} disabled={!f.placesLeft}>
                    {label(f)} · {f.placesLeft} {f.placesLeft === 1 ? "seat" : "seats"}
                  </option>
                ))}
              </select>
            </label>
            {!data.flights.length && (
              <p>Attach a confirmed flight in Edit package first.</p>
            )}
            {option && (
              <>
                <div className="rounded-xl bg-[#F0F2FF] p-3 text-sm text-[#1C1F66]">
                  <strong>{label(option)}</strong>
                  <p>
                    {selected.length} {selected.length === 1 ? "group" : "groups"} · {seats} of {limit} {limit === 1 ? "seat" : "seats"} selected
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
                        Select groups that fit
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
                        <strong>{g.seats} {g.seats === 1 ? "seat" : "seats"}</strong>
                      </label>
                    );
                  })}
                </div>
                {review && (
                  <p className="text-sm">
                    Confirm the airline, route and group list before saving.
                    Existing payments and prices stay unchanged.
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
