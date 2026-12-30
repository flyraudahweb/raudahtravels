import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useUser } from "@clerk/react";
import { CheckCircle2, ChevronDown, ExternalLink, FileText, Ticket, UserRound } from "lucide-react";
import { needsTask, packageTier, type GroundRecord, type GroundTask, type RoomProposal } from "@/lib/groundStaff";

const profileGroups = [
  ["Personal information", {
    title: "Title", firstName: "First name", lastName: "Last name", dateOfBirth: "Date of birth", gender: "Gender",
    nationality: "Nationality", placeOfBirth: "Birthplace", maritalStatus: "Marital status", occupation: "Occupation",
    ethnicGroup: "Ethnic group", education: "Education",
  }],
  ["Contact", { phone: "Phone", email: "Email", address: "Address", city: "City", country: "Country" }],
  ["Travel documents", { passportNumber: "Passport number", issueDate: "Issue date", passportExpiry: "Passport expiry",
    authority: "Issuing authority", visaNumber: "Visa number", vaccination: "Meningitis vaccination" }],
  ["Emergency contact", { emergencyName: "Name", emergencyRelationship: "Relationship", emergencyPhone: "Phone" }],
  ["Family & travelling companions", { father: "Father", mother: "Mother", mahram: "Mahram", relationship: "Relationship",
    mahramPassport: "Mahram passport", partner: "Partner", underCover: "Under cover" }],
  ["Journey", { previousUmrah: "Previous Umrah", previousYear: "Year", returnRoute: "Return route", observation: "Observations" }],
] as const;

type Profile = { [field: string]: unknown; hotels: { hotel: string; city: string }[] };
const endpoint = (id: string) => "/api/admin/ground-staff/" + encodeURIComponent(id);

function Details({ row }: { row: GroundRecord }) {
  const { user } = useUser();
  const profile = useQuery({
    queryKey: ["ground-profile", user?.id, row.id, row.packageId], gcTime: 0, retry: false, enabled: !!user?.id,
    refetchInterval: 60000, refetchOnWindowFocus: true,
    queryFn: async ({ signal }): Promise<Profile> => {
      const response = await fetch(endpoint(row.id), { signal, cache: "no-store" });
      if (!response.ok) throw new Error("Profile unavailable. Refresh the roster or check your access.");
      return response.json();
    },
  });
  if (profile.isError) return <p role="alert" className="text-sm text-rose-800">{profile.error.message}</p>;
  if (!profile.isSuccess) return <p role="status">Loading pilgrim details…</p>;
  const data = profile.data;
  return <div className="mt-3 rounded-xl bg-slate-50 p-4 text-sm">
    {data.hasPortrait === true && <img className="mb-3 h-24 w-20 rounded-xl object-cover" alt={`Portrait of ${row.name}`}
      src={endpoint(row.id) + "/documents/portrait"} onError={event => { event.currentTarget.hidden = true; }} />}
    <h3 className="font-extrabold text-indigo-950">{row.name} · {packageTier(row)} · {row.packageName}</h3>
    {data.hotels.map((stay, i) => <p key={i} className="mt-1">{stay.city} · {stay.hotel}</p>)}
    {profileGroups.map(([title, labels]) => {
      const fields = Object.entries(labels).filter(([key]) => data[key] != null && data[key] !== "");
      if (!fields.length) return null;
      return <section key={title} className="mt-4 border-t pt-3">
        <h4 className="mb-2 font-bold text-[#2D3199]">{title}</h4>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 lg:grid-cols-3">
          {fields.map(([key, label]) => <div key={key}>
            <dt className="text-xs text-slate-600">{label}</dt>
            <dd className="font-semibold">{typeof data[key] === "boolean" ? data[key] ? "Yes" : "No" : String(data[key])}</dd>
          </div>)}
        </dl>
      </section>;
    })}
  </div>;
}

function DocumentLink({ row, kind }: { row: GroundRecord; kind: "visa" | "ticket" }) {
  if (!needsTask(row, kind)) return null;
  const visa = kind === "visa";
  const Icon = visa ? FileText : Ticket;
  const available = visa ? row.visaAvailable : row.ticketAvailable;
  const label = visa ? "Visa" : "Ticket";
  return <div className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs font-medium">
    <Icon size={16} className="text-indigo-700" />
    <span className="font-bold">{label}</span>
    {visa && <span className="capitalize">{row.visaStatus?.replaceAll("_", " ") || "No application"}</span>}
    {visa && row.expiry && <span>Expires {row.expiry}</span>}
    {available ? <a href={endpoint(row.id) + "/documents/" + kind} target="_blank" rel="noreferrer"
      className="inline-flex items-center gap-1 font-bold text-[#2D3199] underline underline-offset-2">Open {label.toLowerCase()} <ExternalLink size={13} /></a>
      : <span className="text-amber-800">No file attached</span>}
    {row.checks[kind].done && <span className="font-bold text-emerald-800">Checked</span>}
  </div>;
}

export function GroundActions({ row, task, room, canFlag }: {
  row: GroundRecord; task: GroundTask; room?: RoomProposal | null; canFlag: boolean;
}) {
  const roomBlocked = task === "arrival" && room === null;
  const [open, setOpen] = useState(false);
  const { user } = useUser();
  const client = useQueryClient();
  const state = row.checks[task];
  const label = { arrival: "Arrival check-in", visa: "Visa review", ticket: "Ticket review" }[task];
  const unavailable = task === "visa" ? !row.visaAvailable || row.visaStatus !== "approved"
    : task === "ticket" && !row.ticketAvailable;
  const save = useMutation({
    retry: false,
    mutationFn: async (action: "flag" | "toggle") => {
      const response = await fetch(endpoint(row.id) + "/check", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ task, version: state.version, done: action !== "flag" && !state.done,
          ...(action === "flag" ? { flag: true } : task === "arrival" && !state.done && room ? { room } : {}) }),
      });
      if (!response.ok) throw new Error(response.status === 409
        ? "Another update was saved. Review the latest record."
        : response.status === 422 ? "Check the room or document with the booking team before continuing."
        : "Could not save this check. Refresh and check your access.");
    },
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: ["ground-staff", user?.id] });
    },
  });
  return <div className="mt-3 space-y-3 border-t border-slate-200 pt-3">
    <div className="flex flex-wrap gap-2">
      <DocumentLink row={row} kind="visa" />
      <DocumentLink row={row} kind="ticket" />
    </div>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      className="flex min-h-10 items-center gap-2 text-sm font-bold text-[#2D3199]">
      <UserRound size={16} />{open ? "Hide pilgrim details" : "View full pilgrim info"}
      <ChevronDown size={16} className={open ? "rotate-180" : ""} />
    </button>
    {open && <Details row={row} />}
    {canFlag && <button type="button" disabled={save.isPending} onClick={() => save.mutate("flag")}
      className="min-h-11 rounded-xl border border-rose-200 px-3 text-sm font-bold text-rose-800 disabled:opacity-50">
      {state.done ? "Reopen and flag room conflict" : "Flag room conflict"}
    </button>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <p className={"flex items-center gap-1.5 text-sm font-bold " + (state.done ? "text-emerald-800" : "text-slate-700")}>
          {state.done && <CheckCircle2 size={16} />}{label} · {state.done ? "Done" : "Pending"}
        </p>
        {state.done && state.at ? <p className="text-xs text-slate-600">{state.by} · {new Date(state.at).toLocaleString("en-GB", {
          timeZone: "Asia/Riyadh", dateStyle: "medium", timeStyle: "short",
        })} KSA</p> : <p className="text-xs text-slate-600">{roomBlocked ? "Complete the proposed room check above before marking arrival." : unavailable ? "Check with the booking team before proceeding."
          : task === "arrival" ? "Confirm the package, room and requests first." : "Open and verify the document first."}</p>}
      </div>
      <button type="button" disabled={save.isPending || (!state.done && (unavailable || roomBlocked))} onClick={() => save.mutate("toggle")}
        aria-label={(state.done ? "Reopen " : "Mark as done for ") + label + " · " + row.name}
        className={"min-h-11 rounded-xl px-4 text-sm font-bold disabled:opacity-50 " +
          (state.done ? "border border-slate-300 bg-white text-slate-700" : "bg-[#2D3199] text-white")}>
        {save.isPending ? "Saving…" : state.done ? "Reopen" : "Mark as done"}
      </button>
    </div>
    {save.isError && <p role="alert" className="text-sm text-rose-800">{save.error.message}</p>}
  </div>;
}
