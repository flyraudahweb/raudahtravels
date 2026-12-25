import { useId, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Search } from "lucide-react";

export type BookingAgent = {
  id: string;
  businessName: string;
  agentCode?: string | null;
  phone?: string | null;
  email?: string | null;
  status: string;
  commissionType: string;
  commissionRate: number | string;
};

const size = 6;
const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const localPhone = (s: string) => s.replace(/^234(?=\d{10}$)/, "0");

export default function AgentPicker({ agents, value, onSelect, onEditing }: {
  agents: BookingAgent[];
  value: string;
  onSelect: (id: string) => void;
  onEditing?: (editing: boolean) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const selected = agents.find(a => a.id === value);
  const query = normalize(search);
  const matches = agents.filter(a => !search.trim() || (!!query && (
    [a.businessName, a.agentCode, a.phone, a.email].some(field => field && normalize(field).includes(query)) ||
    (a.phone && localPhone(normalize(a.phone)).includes(localPhone(query)))
  )));
  const pages = Math.max(1, Math.ceil(matches.length / size));
  const current = Math.min(page, pages - 1);
  const visible = matches.slice(current * size, (current + 1) * size);
  const close = () => {
    setEditing(false);
    onEditing?.(false);
    setPage(0);
    setSearch("");
    requestAnimationFrame(() => trigger.current?.focus());
  };
  const action = "min-h-10 rounded-lg px-2 text-sm font-semibold text-[#2D3199] hover:bg-indigo-50 disabled:text-slate-400";
  return (
    <div className="min-w-0" onKeyDown={event => {
      if (editing && event.key === "Escape") {
        event.stopPropagation();
        close();
      }
    }}>
      {value && (
        <div className="flex items-center justify-between gap-2 rounded-xl bg-indigo-50 px-2">
          <span className="min-w-0 break-words font-semibold text-indigo-950">
            {selected?.businessName ?? "Agent unavailable"}{selected?.agentCode && " · " + selected.agentCode}
          </span>
          <button type="button" ref={trigger} className={action} aria-expanded={editing}
            onClick={() => {
              if (editing) return close();
              setEditing(true);
              onEditing?.(true);
            }}>{editing ? "Cancel" : "Change"}</button>
        </div>
      )}
      {(!value || editing) && (
        <div className="mt-1 overflow-hidden rounded-xl border border-slate-200 bg-white">
          <div className="flex items-center gap-2 border-b px-3 focus-within:ring-2 focus-within:ring-inset focus-within:ring-indigo-500">
            <Search aria-hidden className="h-4 w-4 shrink-0 text-slate-500" />
            <input type="search" autoFocus autoComplete="off" aria-label="Search agents" aria-controls={listId}
              className="h-11 w-full min-w-0 bg-transparent text-base outline-none sm:text-sm"
              placeholder="Name, code, phone or email" value={search}
              onChange={e => { setSearch(e.target.value); setPage(0); }}
              onKeyDown={e => {
                if (e.key === "ArrowDown" || e.key === "Enter") {
                  e.preventDefault();
                  list.current?.querySelector("button")?.focus();
                }
              }} />
          </div>
          <div key={current + search} ref={list} id={listId} className="max-h-[min(17rem,45dvh)] divide-y divide-slate-100 overflow-y-auto overscroll-contain"
            onKeyDown={e => {
              if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
              e.preventDefault();
              const row = e.target as HTMLButtonElement;
              const next = e.key === "ArrowDown" ? row.nextElementSibling : row.previousElementSibling;
              if (next instanceof HTMLElement) next.focus();
              else if (e.key === "ArrowUp") list.current?.parentElement?.querySelector("input")?.focus();
            }}>
            {visible.map(agent => (
              <button key={agent.id} type="button" aria-pressed={agent.id === value}
                onClick={() => { if (agent.id !== value) onSelect(agent.id); close(); }}
                className="flex min-h-11 w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-indigo-50 focus:bg-indigo-50 focus:outline-offset-[-2px] aria-pressed:bg-indigo-50">
                <span className="min-w-0 break-words font-medium text-slate-900">{agent.businessName}</span>
                <span className="text-xs text-slate-500 [overflow-wrap:anywhere]">{agent.agentCode || agent.phone || agent.email}</span>
              </button>
            ))}
            {!visible.length && <p role="status" className="p-3 text-slate-600">{agents.length ? "No matching agents." : "No active agents."}</p>}
          </div>
          {pages > 1 && (
            <div className="flex items-center justify-between border-t bg-slate-50 px-1">
              <button type="button" className={action} disabled={!current} onClick={() => setPage(current - 1)}>
                <ChevronLeft aria-hidden className="inline h-4 w-4" />Prev
              </button>
              <span aria-live="polite" className="text-xs text-slate-600">{current + 1} of {pages}</span>
              <button type="button" className={action} disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>
                Next<ChevronRight aria-hidden className="inline h-4 w-4" />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
