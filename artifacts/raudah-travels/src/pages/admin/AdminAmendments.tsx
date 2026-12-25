import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CheckCircle2, XCircle, Clock, Pencil, ChevronDown, ChevronUp, ChevronLeft, ChevronRight } from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { useToast } from "@/hooks/use-toast";

interface Amendment {
  id: string;
  bookingId: string;
  status: string;
  requestedChanges?: Record<string, { old?: any; new?: any } | any>;
  adminNotes?: string;
  reviewedAt?: string;
  createdAt: string;
  booking?: { id: string; reference?: string; fullName?: string };
  user?: { id: string; fullName: string; email: string };
}

const PAGE_SIZE = 30;

const FIELD_LABELS: Record<string, string> = {
  fullName: "Full Name",
  full_name: "Full Name",
  phone: "Phone Number",
  email: "Email Address",
  address: "Home Address",
  dateOfBirth: "Date of Birth",
  date_of_birth: "Date of Birth",
  gender: "Gender",
  nationality: "Nationality",
  passportNumber: "Passport Number",
  passport_number: "Passport Number",
  passportExpiry: "Passport Expiry",
  passport_expiry: "Passport Expiry",
  emergencyContactName: "Emergency Contact Name",
  emergency_contact_name: "Emergency Contact Name",
  emergencyContactPhone: "Emergency Contact Phone",
  emergency_contact_phone: "Emergency Contact Phone",
  emergencyContactRelationship: "Emergency Contact Relationship",
  emergency_contact_relationship: "Emergency Contact Relationship",
  specialRequests: "Special Requests",
  special_requests: "Special Requests",
  departureCity: "Departure City",
  departure_city: "Departure City",
  roomPreference: "Room Preference",
  room_preference: "Room Preference",
  mahramName: "Mahram Name",
  mahram_name: "Mahram Name",
  mahramRelationship: "Mahram Relationship",
  mahram_relationship: "Mahram Relationship",
  packageId: "Package",
  package_id: "Package",
  packageDateId: "Travel Date",
  package_date_id: "Travel Date",
};

function getFieldLabel(field: string): string {
  if (FIELD_LABELS[field]) return FIELD_LABELS[field];
  return field
    .replace(/_/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, c => c.toUpperCase());
}

function getChangeDisplay(vals: any): { oldVal: string; newVal: string } {
  if (vals && typeof vals === "object" && ("old" in vals || "new" in vals)) {
    const oldVal = vals.old != null && vals.old !== "" ? String(vals.old) : "—";
    const newVal = vals.new != null && vals.new !== "" ? String(vals.new) : "—";
    return { oldVal, newVal };
  }
  const newVal = vals != null && vals !== "" ? String(vals) : "—";
  return { oldVal: "—", newVal };
}

const STATUS_CONFIG: Record<string, { label: string; icon: any; cls: string }> = {
  pending:  { label: "Pending",  icon: Clock,         cls: "bg-amber-50 text-amber-700 border-amber-200" },
  approved: { label: "Approved", icon: CheckCircle2,  cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  rejected: { label: "Rejected", icon: XCircle,       cls: "bg-red-50 text-red-700 border-red-200" },
};

async function fetchAmendments(status?: string, page = 1): Promise<{ amendments: Amendment[]; total: number }> {
  const params = new URLSearchParams({
    limit: String(PAGE_SIZE),
    offset: String((page - 1) * PAGE_SIZE),
  });
  if (status && status !== "all") params.set("status", status);
  const r = await fetch(`/api/admin/amendments?${params}`, { credentials: "include" });
  if (!r.ok) throw new Error("Failed");
  return r.json();
}

async function updateAmendment(id: string, data: any): Promise<Amendment> {
  const r = await fetch(`/api/admin/amendments/${id}`, {
    method: "PUT", credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!r.ok) throw new Error("Failed");
  return r.json();
}

export default function AdminAmendments() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [statusFilter, setStatusFilter] = useState("all");
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<Amendment | null>(null);
  const [notes, setNotes] = useState("");

  const { data, isLoading } = useQuery({
    queryKey: ["admin-amendments", statusFilter, page],
    queryFn: () => fetchAmendments(statusFilter, page),
  });
  const amendments = data?.amendments || [];
  const total = data?.total || 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const update = useMutation({
    mutationFn: ({ id, data }: { id: string; data: any }) => updateAmendment(id, data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-amendments"] });
      toast({ title: "Amendment updated" });
      setReviewing(null); setNotes("");
    },
    onError: () => toast({ title: "Failed", variant: "destructive" }),
  });

  const handleAction = (action: "approved" | "rejected") => {
    if (!reviewing) return;
    update.mutate({ id: reviewing.id, data: { status: action, adminNotes: notes } });
  };

  return (
    <div className="space-y-6" data-testid="page-admin-amendments">
      <div>
        <p className="text-[#2D3199] text-xs font-bold uppercase tracking-widest mb-1">Management</p>
        <h1 className="text-2xl font-black text-[#0F172A]">Amendment Requests</h1>
        <p className="text-[#64748B] text-sm mt-0.5">Review pilgrim requests to modify their booking details</p>
      </div>

      <div className="flex gap-3">
        <Select value={statusFilter} onValueChange={v => { setStatusFilter(v); setPage(1); }}>
          <SelectTrigger className="w-48 rounded-xl border-[#DCE3F0]">
            <SelectValue placeholder="Filter by status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Requests</SelectItem>
            <SelectItem value="pending">Pending</SelectItem>
            <SelectItem value="approved">Approved</SelectItem>
            <SelectItem value="rejected">Rejected</SelectItem>
          </SelectContent>
        </Select>
        <div className="flex-1" />
        <span className="text-sm text-[#64748B] self-center">{total} total</span>
      </div>

      {isLoading ? (
        <div className="space-y-3">{[...Array(4)].map((_, i) => <div key={i} className="h-20 bg-white rounded-2xl animate-pulse border border-[#DCE3F0]" />)}</div>
      ) : amendments.length === 0 ? (
        <div className="bg-white rounded-2xl border border-[#DCE3F0] p-12 text-center">
          <Pencil className="w-10 h-10 text-[#CBD5E1] mx-auto mb-3" />
          <p className="font-bold text-[#64748B]">No amendment requests</p>
        </div>
      ) : (
        <div className="space-y-3">
          {amendments.map(a => {
            const cfg = STATUS_CONFIG[a.status] || STATUS_CONFIG.pending;
            const Icon = cfg.icon;
            const isOpen = expanded === a.id;
            const changes = a.requestedChanges || {};
            return (
              <div key={a.id} className="bg-white rounded-2xl border border-[#DCE3F0] overflow-hidden">
                <div className="flex items-center gap-4 px-5 py-4 cursor-pointer hover:bg-[#F8FAFF]" onClick={() => setExpanded(isOpen ? null : a.id)}>
                  <div className={`w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 ${cfg.cls.split(" ").slice(0,1).join(" ")}`}>
                    <Icon className={`w-4 h-4 ${cfg.cls.split(" ").slice(1,2).join(" ")}`} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-0.5">
                      <span className="font-black text-[#0F172A] text-sm">{a.user?.fullName || "Unknown"}</span>
                      <span className={`text-[10px] border px-2 py-0.5 rounded-full font-bold capitalize ${cfg.cls}`}>{cfg.label}</span>
                    </div>
                    <p className="text-xs text-[#64748B]">
                      Ref: {a.booking?.reference || a.bookingId} · {Object.keys(changes).length} field{Object.keys(changes).length !== 1 ? "s" : ""} · {formatDistanceToNow(new Date(a.createdAt), { addSuffix: true })}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    {a.status === "pending" && (
                      <Button size="sm" onClick={e => { e.stopPropagation(); setReviewing(a); setNotes(""); }} className="bg-[#2D3199] hover:bg-[#1C1F66] text-white rounded-xl text-xs h-8 px-3">
                        Review
                      </Button>
                    )}
                    {isOpen ? <ChevronUp className="w-4 h-4 text-[#94A3B8]" /> : <ChevronDown className="w-4 h-4 text-[#94A3B8]" />}
                  </div>
                </div>

                {isOpen && (
                  <div className="border-t border-[#F1F5F9] px-5 py-4 bg-[#F8FAFF]">
                    {Object.keys(changes).length === 0 ? (
                      <p className="text-sm text-[#64748B]">No field changes recorded.</p>
                    ) : (
                      <div className="space-y-2">
                        <p className="text-xs font-bold text-[#64748B] uppercase tracking-wider mb-2">Requested Changes</p>
                        {Object.entries(changes).map(([field, vals]: [string, any]) => {
                          const { oldVal, newVal } = getChangeDisplay(vals);
                          return (
                            <div key={field} className="grid grid-cols-3 gap-3 text-sm">
                              <span className="text-[#64748B] font-semibold">{getFieldLabel(field)}</span>
                              <span className="text-red-500 line-through truncate" title={oldVal}>{oldVal}</span>
                              <span className="text-emerald-600 font-semibold truncate" title={newVal}>{newVal}</span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {a.adminNotes && (
                      <div className="mt-3 pt-3 border-t border-[#DCE3F0]">
                        <p className="text-xs font-bold text-[#64748B] uppercase tracking-wider mb-1">Admin Notes</p>
                        <p className="text-sm text-[#475569]">{a.adminNotes}</p>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {total > PAGE_SIZE && (
        <div className="flex items-center justify-between bg-white rounded-2xl border border-[#DCE3F0] px-5 py-3.5">
          <p className="text-xs text-[#64748B] font-medium">
            Showing <span className="font-bold text-[#0F172A]">{(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, total)}</span> of <span className="font-bold text-[#0F172A]">{total}</span>
          </p>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))} className="rounded-xl h-8 px-2.5 border-[#DCE3F0]">
              <ChevronLeft className="w-4 h-4" />
            </Button>
            <span className="text-xs font-bold text-[#334155]">Page {page} / {totalPages}</span>
            <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))} className="rounded-xl h-8 px-2.5 border-[#DCE3F0]">
              <ChevronRight className="w-4 h-4" />
            </Button>
          </div>
        </div>
      )}

      <Dialog open={!!reviewing} onOpenChange={() => setReviewing(null)}>
        <DialogContent className="sm:max-w-md rounded-2xl">
          <DialogHeader>
            <DialogTitle className="font-black text-[#0F172A]">Review Amendment</DialogTitle>
          </DialogHeader>
          {reviewing && (
            <div className="space-y-4 mt-2">
              <div className="bg-[#F8FAFF] rounded-xl p-4 space-y-2">
                <p className="text-xs font-bold text-[#64748B] uppercase tracking-wider mb-2">Requested Changes</p>
                {Object.entries(reviewing.requestedChanges || {}).map(([field, vals]: [string, any]) => {
                  const { oldVal, newVal } = getChangeDisplay(vals);
                  return (
                    <div key={field} className="grid grid-cols-3 gap-2 text-sm">
                      <span className="text-[#64748B] font-semibold text-xs">{getFieldLabel(field)}</span>
                      <span className="text-red-500 line-through truncate text-xs" title={oldVal}>{oldVal}</span>
                      <span className="text-emerald-600 font-semibold truncate text-xs" title={newVal}>{newVal}</span>
                    </div>
                  );
                })}
              </div>
              <div>
                <label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Notes (optional)</label>
                <Textarea value={notes} onChange={e => setNotes(e.target.value)} placeholder="Add review notes…" className="mt-1 rounded-xl resize-none" rows={3} />
              </div>
              <div className="flex gap-3 pt-1">
                <Button onClick={() => handleAction("rejected")} disabled={update.isPending} variant="outline" className="flex-1 rounded-xl border-red-200 text-red-600 hover:bg-red-50">
                  <XCircle className="w-4 h-4 mr-1.5" /> Reject
                </Button>
                <Button onClick={() => handleAction("approved")} disabled={update.isPending} className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl">
                  <CheckCircle2 className="w-4 h-4 mr-1.5" /> Approve & Apply
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
