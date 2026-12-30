import { useMemo, useState } from "react";
import { useUser } from "@clerk/react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle, BedDouble, CalendarDays, CarFront, TrainFront, ClipboardList, RefreshCw, Search, Users, FileText, Ticket, PlaneLanding,
} from "lucide-react";
import { checkRoom, roomConflict, matchesSearch, roomGuidance, needsTask, packageTier, type GroundRecord, type GroundTask, type RoomProposal } from "@/lib/groundStaff";
import { GroundActions } from "./GroundPilgrim";

const field = "min-h-11 w-full min-w-0 rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-800 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100";
const dates = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
function displayDate(date: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) ? dates.format(new Date(date)) : date || "Date missing";
}

async function fetchRoster(signal: AbortSignal): Promise<GroundRecord[]> {
  const response = await fetch("/api/admin/ground-staff", { credentials: "same-origin", cache: "no-store", signal });
  if (response.status === 403) throw new Error("Ask your administrator for Ground Staff access.");
  if (!response.ok) throw new Error("Could not refresh the roster. Retry before placing pilgrims.");
  return response.json();
}

function RoomCheck({ rule, onReady }: { rule: Entry["rule"]; onReady: (value: RoomProposal | null | undefined) => void }) {
  const [occupancy, setOccupancy] = useState("");
  const [mixed, setMixed] = useState("");
  const [verified, setVerified] = useState(false);
  function update(total: string, sharing: string, confirmed = false) {
    setOccupancy(total);
    setMixed(sharing);
    setVerified(confirmed);
    const complete = !!total && !!sharing && !roomConflict(rule, Number(total), sharing === "yes");
    if (!rule.attention && !total && !sharing) return onReady(undefined);
    onReady(complete && (!rule.review || confirmed)
      ? { people: Number(total), mixed: sharing === "yes", verified: confirmed } : null);
  }
  return <details open={rule.attention || undefined} className="mt-3 border-t border-slate-200 pt-3">
    <summary className="min-h-11 cursor-pointer py-3 text-sm font-bold text-[#2D3199]">Check a proposed room</summary>
    <div className="mt-3 grid gap-3 sm:grid-cols-2">
      <label className="space-y-1 text-xs font-semibold">Total people in the room
        <input className={field} type="number" min={1} inputMode="numeric" value={occupancy}
          placeholder="Include this pilgrim" onChange={event => update(event.target.value, mixed)} />
      </label>
      <label className="space-y-1 text-xs font-semibold">Sharing with another booking?
        <select className={field} value={mixed} onChange={event => update(occupancy, event.target.value)}>
          <option value="">Select</option><option value="yes">Yes</option><option value="no">No</option>
        </select>
      </label>
    </div>
    <div aria-live="polite" className="mt-2 text-sm font-semibold text-slate-800">
      {occupancy && mixed && (verified ? "Room and requests reviewed with the booking team."
        : checkRoom(rule, Number(occupancy), mixed === "yes"))}
    </div>
    {rule.review && occupancy && mixed && !roomConflict(rule, Number(occupancy), mixed === "yes") &&
      <label className="mt-3 flex items-start gap-2 text-sm font-medium">
        <input type="checkbox" className="mt-0.5 size-4 accent-indigo-800" checked={verified}
          onChange={e => update(occupancy, mixed, e.target.checked)} />
        I verified the room and requests with the booking team.
      </label>}
    <p className="mt-1 text-xs text-slate-500">This check does not reserve or assign a room.</p>
  </details>;
}

function Requests({ person }: { person: Pick<GroundRecord, "addons" | "request"> }) {
  return <>
    {person.addons.length > 0 && <div className="flex flex-wrap gap-1.5">
      {person.addons.map(service => <span key={service.id || service.name}
        className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-lg bg-indigo-50 px-2.5 py-1 text-xs font-bold text-indigo-900">
        {service.id === "speed_train" ? <TrainFront size={15} className="shrink-0" />
          : service.category === "transport" && <CarFront size={15} className="shrink-0" />}{service.name}
      </span>)}
    </div>}
    {person.request && <p className="whitespace-pre-wrap rounded-lg border-l-4 border-amber-400 bg-amber-50 px-3 py-2 text-sm text-slate-900">{person.request}</p>}
  </>;
}

type Entry = { row: GroundRecord; rule: ReturnType<typeof roomGuidance> };
function RosterCard({ row, rule, task }: Entry & { task: GroundTask }) {
  const lead = row.lead;
  const [room, setRoom] = useState<RoomProposal | null | undefined>(rule.attention ? null : undefined);
  const arrival = row.checks.arrival;
  return <article className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm [overflow-wrap:anywhere] sm:p-5">
    <div className="grid items-start gap-4 lg:grid-cols-[1fr_1.05fr_1fr]">
      <div className="min-w-0 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-600">
          {row.tag != null && <span className="rounded-md bg-[#2D3199] px-2 py-1 font-bold text-white">ID #{row.tag}</span>}
          {row.reference && <span>{row.reference}</span>}
          <span className="capitalize">{row.kind}</span>
          {row.count > 1 && <span>× {row.count}</span>}
        </div>
        <h2 className="text-lg font-extrabold leading-tight text-slate-900">{row.name}</h2>
        <p className="text-sm font-semibold text-indigo-900">{row.packageName}</p>
        <p className="flex flex-wrap items-center gap-2 text-xs font-medium capitalize text-slate-600">
          <span className="rounded-md bg-indigo-100 px-2 py-1 text-sm font-extrabold text-indigo-950">{packageTier(row)}</span>
          {row.type.replaceAll("_", " ")}
        </p>
        <p className="flex items-center gap-1.5 text-xs text-slate-700"><CalendarDays size={14} />{displayDate(row.departure)} – {displayDate(row.returnDate)}</p>
        <p className="text-xs text-slate-600">{[row.city, row.route, row.airline].filter(Boolean).join(" · ")}</p>
      </div>
      <div className={rule.attention ? "rounded-xl border border-amber-200 bg-amber-50 p-3 text-amber-950" : "rounded-xl bg-slate-50 p-3 text-slate-800"}>
        <p className="flex items-center gap-2 text-sm font-extrabold">
          {rule.attention ? <AlertTriangle className="shrink-0" size={17} /> : <BedDouble size={17} />}{rule.label}
        </p>
        {rule.hasRoom && <>
          {rule.separate && <p className="mt-2 text-sm font-bold text-rose-800">Do not mix with other bookings.</p>}
          {rule.review && <p className="mt-1 text-xs leading-5">Verify room details and requests with the booking team before placement.</p>}
          {rule.upgraded && <p className="mt-2 inline-flex rounded-full bg-[#1C1F66] px-3 py-1 text-sm font-bold text-white">{rule.paymentReview ? "Upgrade on hold" : row.upgradeStatus === "paid" || lead?.upgradeStatus === "paid" ? "Paid room upgrade" : "Room upgrade"} · {rule.maximum} max</p>}
          {rule.paymentReview && <p className="mt-2 font-bold text-sm text-rose-800">Hold placement until the booking team confirms payment. Keep the requested room limit.</p>}
          {arrival.flagged && <p className="mt-2 text-sm font-bold text-rose-800">Room conflict flagged by {arrival.by}. Contact the booking team before check-in.</p>}
          {arrival.done && arrival.room && <p className="mt-2 text-sm font-semibold">Checked occupancy · {arrival.room.people} · {arrival.room.mixed ? "Shared with another booking" : "Same booking only"}</p>}
          <p className="mt-2 text-xs">{rule.upgraded || rule.separate ? "Original choice (verify)" : "Room choice"} · <span className="capitalize">{row.room || "Unspecified"}</span></p>
        </>}
      </div>
      <div className="min-w-0 space-y-2">
        <p className="text-xs font-bold uppercase tracking-wider text-slate-500">Special requests &amp; services</p>
        <Requests person={row} />
        {!row.request && !row.addons.length && <p className="text-sm text-slate-500">None recorded for this pilgrim</p>}
        {lead && <div className="space-y-1.5 border-t pt-2">
          <p className="text-xs font-bold text-slate-700">Group lead · {lead.name} {lead.tag != null && "#" + lead.tag}</p>
          <p className="text-xs text-slate-600">{[lead.reference, lead.room].filter(Boolean).join(" · ")}</p>
          <Requests person={lead} />
        </div>}
      </div>
    </div>
    {rule.hasRoom && task === "arrival" && !arrival.done && !rule.paymentReview && <RoomCheck rule={rule} onReady={setRoom} />}
    <GroundActions row={row} task={task} room={room} canFlag={task === "arrival" && rule.hasRoom && !arrival.flagged} />
  </article>;
}

const sections = [
  { key: "arrival", label: "Arrivals", icon: PlaneLanding },
  { key: "visa", label: "Visas", icon: FileText },
  { key: "ticket", label: "Tickets", icon: Ticket },
] as const;

const tabs = [
  { key: "all", label: "All records", icon: Users },
  { key: "attention", label: "Room checks", icon: BedDouble },
  { key: "hasRequests", label: "Requests", icon: ClipboardList },
  { key: "transport", label: "Transport", icon: TrainFront },
] as const;

export default function AdminGroundStaff() {
  const { user } = useUser();
  const [search, setSearch] = useState("");
  const [packageId, setPackageId] = useState("");
  const [departure, setDeparture] = useState("");
  const [task, setTask] = useState<GroundTask>("arrival");
  const [tier, setTier] = useState("");
  const [progress, setProgress] = useState("");
  const [filter, setFilter] = useState<typeof tabs[number]["key"]>("all");
  const [limit, setLimit] = useState(30);
  const roster = useQuery({
    queryKey: ["ground-staff", user?.id], queryFn: ({ signal }) => fetchRoster(signal),
    enabled: !!user?.id, gcTime: 0, staleTime: 0, refetchInterval: 60000, refetchOnWindowFocus: true, retry: false,
  });
  const entries = useMemo(() => (roster.data ?? []).map(row => ({ row, rule: roomGuidance(row) }))
    .sort((a, b) => a.rule.priority - b.rule.priority || a.row.departure.localeCompare(b.row.departure) || a.row.name.localeCompare(b.row.name)), [roster.data]);
  const packages = new Map(entries.map(({ row }) => [row.packageId, row.packageName]));
  const inPackage = entries.filter(({ row }) => !packageId || row.packageId === packageId);
  const departures = Array.from(new Set(inPackage.map(({ row }) => row.departure).filter(Boolean))).sort();
  const today = new Date(roster.dataUpdatedAt).toLocaleDateString("sv-SE", { timeZone: "Asia/Riyadh" });
  const scoped = inPackage.filter(({ row }) => {
    const inWindow = departure === "now" ? row.departure <= today && row.returnDate >= today
      : departure === "today" ? row.departure === today : departure === "future" ? row.departure > today : !departure || row.departure === departure;
    return (!tier || packageTier(row) === tier) && inWindow && matchesSearch(row, search);
  });
  const pending = scoped.filter(({ row }) => !row.checks.arrival.done);
  const shortcuts = [
    { label: "Pending arrivals", icon: PlaneLanding, total: pending.length, section: "arrival", view: "all", tone: "bg-indigo-50 text-indigo-800" },
    { label: "Rooms to verify", icon: BedDouble, total: pending.filter(item => item.rule.attention).length, section: "arrival", view: "attention", tone: "bg-amber-50 text-amber-800" },
    { label: "Missing visas", icon: FileText, total: scoped.filter(({row}) => needsTask(row, "visa") && !row.visaAvailable).length, section: "visa", view: "all", tone: "bg-rose-50 text-rose-800" },
    { label: "Missing tickets", icon: Ticket, total: scoped.filter(({row}) => needsTask(row, "ticket") && !row.ticketAvailable).length, section: "ticket", view: "all", tone: "bg-sky-50 text-sky-800" },
  ] as const;
  const matches = scoped.filter(({ row }) => {
    const matchesProgress = !progress || (progress === "flagged" ? row.checks.arrival.flagged : progress === "missing"
      ? task === "visa" ? !row.visaAvailable : !row.ticketAvailable
      : row.checks[task].done === (progress === "done"));
    return needsTask(row, task) && matchesProgress;
  });
  const visible = matches.filter(({ rule }) => filter === "all" || rule[filter]);
  function reset() {
    setSearch(""); setPackageId(""); setDeparture(""); setTier(""); setProgress(""); setFilter("all"); setLimit(30);
  }

  return <div className="space-y-4 text-slate-800">
    <header className="grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-1 rounded-3xl bg-gradient-to-br from-[#1C1F66] to-[#2D3199] p-5">
      <div>
        <p className="text-xs font-bold uppercase tracking-widest text-indigo-100">Saudi Arabia</p>
        <h1 className="mt-1 text-2xl font-black !text-white">Ground Staff</h1>
      </div>
      <button type="button" onClick={() => void roster.refetch()} disabled={roster.isFetching}
        className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-indigo-200 bg-white px-4 text-sm font-bold text-[#2D3199]">
        <RefreshCw size={16} className={roster.isFetching ? "animate-spin" : ""} />Refresh
      </button>
      <p className="col-span-2 text-sm text-indigo-100">Confirmed package bookings · Check rooms and requests before check-in.</p>
    </header>
    {roster.isError ? <p role="alert" className="rounded-xl bg-rose-50 p-4 text-rose-900">{roster.error.message}</p>
      : !roster.isSuccess ? <p role="status">Loading confirmed bookings…</p> : <>
      <section aria-label="Booking follow-up" className="grid grid-cols-2 gap-2 sm:gap-3 xl:grid-cols-4">
        {shortcuts.map(({ label, icon: Icon, total, section, view, tone }) => {
          const next = section === "arrival" ? "pending" : "missing";
          const selected = task === section && progress === next && filter === view;
          return <button key={label} type="button" aria-pressed={selected}
            onClick={() => { setTask(section); setProgress(selected ? "" : next); setFilter(selected ? "all" : view); setLimit(30); }}
            className={"flex items-center gap-2 rounded-2xl border bg-white p-3 text-left shadow-sm hover:border-indigo-400 sm:gap-3 sm:p-4 " +
              (selected ? "border-indigo-700 ring-1 ring-indigo-700" : "border-slate-200")}>
            <span className={"grid size-8 shrink-0 place-items-center rounded-xl sm:size-11 " + tone}><Icon size={19} /></span>
            <span className="text-xs font-semibold text-slate-600 sm:text-sm"><span className="block text-xl font-black tabular-nums text-slate-900 sm:text-2xl">{total}</span>{label}</span>
          </button>;
        })}
      </section>
      {scoped.some(({ row }) => row.checks.arrival.flagged) && <button type="button"
        aria-pressed={progress === "flagged"}
        onClick={() => { setTask("arrival"); setProgress(progress === "flagged" ? "" : "flagged"); setFilter("all"); setLimit(30); }}
        className="min-h-11 w-full rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-left text-sm font-bold text-rose-900">
        Room conflicts · {scoped.filter(({ row }) => row.checks.arrival.flagged).length} · {progress === "flagged" ? "Show all arrivals" : "Review flagged rooms"}
      </button>}
      <section aria-label="Roster filters" className="space-y-3 rounded-2xl border border-slate-200 bg-white p-3 shadow-sm sm:p-4">
        <div className="grid grid-cols-3 gap-1 rounded-xl bg-indigo-50 p-1">
          {sections.map(({ key, label, icon: Icon }) => <button type="button" key={key} aria-pressed={task === key}
            onClick={() => { setTask(key); setProgress(""); setFilter("all"); setLimit(30); }}
            className={"flex min-h-11 flex-wrap items-center justify-center gap-1 rounded-lg px-1 text-sm font-bold " +
              (task === key ? "bg-white text-indigo-900 shadow-sm" : "text-slate-600")}>
            <Icon size={16} />{label}
          </button>)}
        </div>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-[1.5fr_1fr_1fr]">
          <div className="relative sm:col-span-2 lg:col-span-1">
            <Search size={17} className="absolute left-3 top-3.5 text-slate-400" />
            <input type="search" aria-label="Search confirmed bookings" placeholder="Name, ID, airline, reference or request" className={field + " pl-10"}
              value={search} onChange={event => { setSearch(event.target.value); setLimit(30); }} />
          </div>
          <select aria-label="Package" className={field} value={packageId}
            onChange={event => { setPackageId(event.target.value); setDeparture(""); setLimit(30); }}>
            <option value="">All packages</option>
            {[...packages].sort((a, b) => a[1].localeCompare(b[1])).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          <select aria-label="Departure date" className={field} value={departure} onChange={event => { setDeparture(event.target.value); setLimit(30); }}>
            <option value="">All departures</option>
            <option value="today">Departing today (KSA)</option>
            <option value="now">Travelling now</option>
            <option value="future">Upcoming departures</option>
            {departures.map(day => <option key={day} value={day}>{displayDate(day)}</option>)}
          </select>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <select aria-label="Package tier" className={field} value={tier} onChange={event => { setTier(event.target.value); setLimit(30); }}>
            <option value="">All tiers</option>
            {[...new Set(entries.map(({ row }) => packageTier(row)))].sort().map(name => <option key={name}>{name}</option>)}
          </select>
          <select aria-label="Check status" className={field} value={progress} onChange={event => { setProgress(event.target.value); setLimit(30); }}>
            <option value="">All checks</option><option value="pending">Pending</option><option value="done">Done</option>
            {task === "arrival" && <option value="flagged">Room conflicts</option>}
            {task !== "arrival" && <option value="missing">Missing file</option>}
          </select>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {tabs.map(({ key, label, icon: Icon }) => <button key={key} type="button" aria-pressed={filter === key}
            onClick={() => { setFilter(key); setLimit(30); }}
            className={"grid min-h-12 grid-cols-[auto_1fr_auto] items-center gap-1.5 rounded-xl px-2 py-2 text-left text-xs font-bold sm:px-3 " +
              (filter === key ? "bg-[#2D3199] text-white" : "bg-slate-50 text-slate-700 hover:bg-indigo-50")}>
            <Icon size={16} /><span>{label}</span><span className="text-base">{key === "all" ? matches.length : matches.filter(item => item.rule[key]).length}</span>
          </button>)}
        </div>
      </section>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-slate-600">
        <p aria-live="polite">{visible.length} records · Updated {new Date(roster.dataUpdatedAt).toLocaleTimeString("en-GB", { timeZone: "Asia/Riyadh", hour: "2-digit", minute: "2-digit" })} KSA</p>
        <button type="button" className="min-h-11 px-2 font-bold text-[#2D3199]" onClick={reset}>Clear filters</button>
      </div>
      {visible.length === 0 && <p className="rounded-xl bg-white p-6 text-center">{entries.length ? "No bookings match these filters." : "No confirmed package bookings yet."}</p>}
      {visible.slice(0, limit).map(item => <RosterCard key={task + item.row.id + item.row.checks[task].version} task={task} {...item} />)}
      {visible.length > limit && <button type="button" onClick={() => setLimit(limit + 30)}
        className="w-full rounded-xl bg-white p-3 text-sm font-bold text-indigo-900">Show more bookings</button>}
    </>}
  </div>;
}
