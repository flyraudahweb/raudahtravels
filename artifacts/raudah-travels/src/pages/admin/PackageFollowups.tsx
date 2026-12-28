import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { PhoneCall, RefreshCw } from "lucide-react";
import { supportRequest, useFollowups } from "@/components/BookingHelp";

type Case = {
  id: string;
  revision: number;
  visitor: boolean;
  package: string | null;
  step: number;
  owner: string | null;
  mine: boolean;
  assigned: boolean;
  note: string | null;
  phone: string | null;
  lastActive: string;
};
const steps = [
  "Account created",
  "Package selected",
  "Package reviewed",
  "Passport step finished",
  "Personal details entered",
  "Ready for checkout",
];
const button =
  "min-h-11 rounded-xl border border-indigo-100 bg-white px-3 text-sm font-bold text-[#2D3199] hover:bg-indigo-50 disabled:opacity-50";

function Followup({
  item,
  reload,
}: {
  item: Case;
  reload: () => Promise<unknown>;
}) {
  const [note, setNote] = useState(item.note || "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function act(action: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await supportRequest(
        "/" + item.id,
        { revision: item.revision, action, note },
        "PATCH",
      );
      await reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="space-y-3 rounded-2xl border bg-white p-4 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs font-bold uppercase tracking-wide text-[#2D3199]">
            {item.visitor ? "Visitor requested a call" : "Booking paused"} ·{" "}
            {new Date(item.lastActive).toLocaleString("en-NG")}
          </p>
          <h3 className="mt-1 font-bold text-slate-900">
            {item.package ||
              (item.visitor ? "Account setup" : "Package selection")}
          </h3>
          <p className="text-sm text-slate-600">
            {item.visitor ? "Call to assist" : steps[item.step]} ·{" "}
            {item.mine ? "Assigned to you" : item.owner || "Unassigned"}
          </p>
        </div>
        {!item.assigned && (
          <button
            type="button"
            disabled={busy}
            className={button}
            onClick={() => act("claim")}
          >
            Assign to me
          </button>
        )}
        {item.mine && item.phone && !error && (
          <a
            className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-[#2D3199] px-4 text-sm font-bold text-white"
            href={"tel:" + item.phone}
          >
            <PhoneCall className="size-4" />
            {item.phone}
          </a>
        )}
      </div>
      {item.mine && (
        <>
          <label className="block text-sm font-bold">
            Call notes
            <textarea
              className="mt-1 block w-full rounded-xl border p-3 font-normal"
              placeholder="Record the next step. Leave out passport and payment details."
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            {Object.entries({
              save: "Save notes",
              snooze: "Snooze 24h",
              release: "Unassign",
              resolved: "Resolve",
              declined: "Do not call",
            }).map(([action, label]) => (
              <button
                key={action}
                type="button"
                disabled={busy}
                className={button}
                onClick={() => act(action)}
              >
                {label}
              </button>
            ))}
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
    </article>
  );
}

export default function PackageFollowups() {
  const enabled = useFollowups();
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const queue = useQuery<{ items: Case[]; more: boolean }>({
    queryKey: ["package-followups", offset],
    queryFn: () => supportRequest("?offset=" + offset),
    enabled: enabled && open,
    gcTime: 0,
    refetchInterval: 60000,
    retry: false,
  });
  if (!enabled) return null;
  return (
    <section className="rounded-2xl border border-indigo-100 bg-indigo-50/60 p-4">
      <button
        type="button"
        aria-expanded={open}
        className="flex min-h-11 w-full items-center gap-3 text-left font-bold text-[#1C1F66]"
        onClick={() => setOpen(!open)}
      >
        <PhoneCall className="size-5" />
        Booking follow-ups{" "}
        <span className="ml-auto text-sm">{open ? "Hide" : "Open queue"}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-3">
          <div className="flex items-center justify-between gap-3 text-sm text-slate-600">
            Requested calls and unfinished bookings with consent. Claim a case
            to see the number.
            <button
              type="button"
              aria-label="Refresh follow-ups"
              className={button}
              onClick={() => queue.refetch()}
            >
              <RefreshCw className="size-4" />
            </button>
          </div>
          {queue.isError ? (
            <p role="alert">Couldn’t load callbacks. Please refresh.</p>
          ) : queue.isPending ? (
            <p>Loading callbacks…</p>
          ) : queue.data.items.length ? (
            queue.data.items.map((item) => (
              <Followup
                key={item.id + ":" + item.revision}
                item={item}
                reload={queue.refetch}
              />
            ))
          ) : (
            <p>No callbacks due on this page.</p>
          )}
          {(offset > 0 || queue.data?.more) && (
            <div className="flex justify-between">
              <button
                type="button"
                className={button}
                disabled={!offset}
                onClick={() => setOffset(offset - 15)}
              >
                Previous
              </button>
              <button
                type="button"
                className={button}
                disabled={!queue.data?.more}
                onClick={() => setOffset(offset + 15)}
              >
                Next
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
