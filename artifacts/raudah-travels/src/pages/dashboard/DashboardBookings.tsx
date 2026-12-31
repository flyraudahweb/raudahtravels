import { needsFlightReview } from "@/lib/package-registration";
import { PackageTravelDates } from "@/components/FlightSchedulePicker";
import LoadError from "./LoadError";
import { useState, useMemo } from "react";
import { useListBookings, getListBookingsQueryKey } from "@workspace/api-client-react";
import { Link, useRoute, useLocation } from "wouter";
import { BookOpen, CalendarDays, Users, Plus, CreditCard, Search, CheckCircle2, Clock, XCircle, Award, ChevronRight, BedDouble, Car, TrainFront, Sparkles, Plane, ShieldCheck, Pencil, FileText } from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { parseBookingSpecialRequests, type SpecialRequestAddonSnapshot } from "@/lib/specialRequests";

function formatDepartureDate(booking: any): string {
  const raw = booking?.packageDate?.outbound || booking?.package?.departureDate;
  if (!raw) return "TBC";
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  }
  return String(raw);
}

function getSpecialAddonVisual(addon: SpecialRequestAddonSnapshot) {
  const cat = addon.category || (addon.id === "two_person_room" ? "accommodation" : ["vip_transport", "speed_train"].includes(addon.id) ? "transport" : "other");
  if (cat === "accommodation") {
    return {
      icon: BedDouble,
      pill: "bg-violet-50 text-violet-700 border-violet-200",
      iconWrap: "bg-violet-100 text-violet-700",
    };
  }
  if (cat === "transport") {
    return {
      icon: addon.id === "speed_train" ? TrainFront : Car,
      pill: "bg-amber-50 text-amber-700 border-amber-200",
      iconWrap: "bg-amber-100 text-amber-700",
    };
  }
  return {
    icon: Sparkles,
    pill: "bg-indigo-50 text-indigo-700 border-indigo-200",
    iconWrap: "bg-indigo-100 text-indigo-700",
  };
}

function getBookingSpecialRequestTotal(booking: any, addons: SpecialRequestAddonSnapshot[]): number {
  const raw = Number(booking?.specialRequestTotal);
  if (Number.isFinite(raw) && raw > 0) return raw;
  const perPilgrim = addons.reduce((sum, a) => sum + a.price, 0);
  return perPilgrim * Math.max(1, Number(booking?.pilgrimCount) || 1);
}

const STATUS_CONFIG: Record<string, { label: string; bg: string; text: string; border: string; dot: string; icon: typeof CheckCircle2 }> = {
  pending:   { label: "Pending",   bg: "bg-amber-50",   text: "text-amber-700",   border: "border-amber-200",   dot: "bg-amber-400",   icon: Clock },
  confirmed: { label: "Confirmed", bg: "bg-emerald-50", text: "text-emerald-700", border: "border-emerald-200", dot: "bg-emerald-400", icon: CheckCircle2 },
  cancelled: { label: "Cancelled", bg: "bg-red-50",     text: "text-red-700",     border: "border-red-200",     dot: "bg-red-400",     icon: XCircle },
  completed: { label: "Completed", bg: "bg-blue-50",    text: "text-blue-700",    border: "border-blue-200",    dot: "bg-blue-400",    icon: Award },
};

function StatusBadge({ status }: { status: string }) {
  const c = STATUS_CONFIG[status] || STATUS_CONFIG.pending;
  const Icon = c.icon;
  return (
    <span className={`inline-flex items-center gap-1.5 text-[10px] px-2.5 py-1 rounded-full font-bold border capitalize ${c.bg} ${c.text} ${c.border}`}>
      <Icon className="w-3 h-3" /> {c.label}
    </span>
  );
}

export default function DashboardBookings() {
  const { data, isLoading, isError, isPaused, refetch } = useListBookings({}, { query: { queryKey: getListBookingsQueryKey({}) } });
  const [isDetailRoute, detailParams] = useRoute("/dashboard/bookings/:id");
  const [, navigate] = useLocation();
  const [statusFilter, setStatusFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [selectedBookingId, setSelectedBookingId] = useState<string | null>(null);

  const allBookings = Array.isArray(data?.bookings) ? data.bookings : [];
  const activeDetailId = selectedBookingId ?? (isDetailRoute ? detailParams?.id ?? null : null);
  const selectedBooking = useMemo(
    () => allBookings.find(b => b.id === activeDetailId) ?? null,
    [allBookings, activeDetailId]
  );

  const closeDetail = () => {
    setSelectedBookingId(null);
    if (isDetailRoute) navigate("/dashboard/bookings");
  };

  const bookings = useMemo(() => {
    let list = allBookings;
    if (statusFilter !== "all") list = list.filter(b => b.status === statusFilter);
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(b =>
        b.package?.name?.toLowerCase().includes(q) ||
        b.id.toLowerCase().includes(q)
      );
    }
    return list;
  }, [allBookings, statusFilter, search]);

  const counts = useMemo(() => Object.keys(STATUS_CONFIG).reduce((acc, k) => {
    acc[k] = allBookings.filter(b => b.status === k).length;
    return acc;
  }, {} as Record<string, number>), [allBookings]);

  if (isError || isPaused || (!isLoading && (!Array.isArray(data?.bookings)))) return <LoadError subject="your bookings" retry={refetch} />;

  return (
    <div className="space-y-6" data-testid="page-dashboard-bookings">

      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <p className="text-[#2D3199] text-xs font-bold uppercase tracking-widest mb-1">Pilgrim Portal</p>
          <h1 className="text-2xl font-black text-[#0F172A]">My Bookings</h1>
          <p className="text-[#64748B] text-sm mt-0.5">Track all your pilgrimage bookings</p>
        </div>
        <Link href="/packages">
          <button className="flex items-center gap-2 bg-[#FF3B00] hover:bg-[#D63200] text-white px-4 py-2.5 rounded-xl font-bold text-sm transition-colors shadow-sm">
            <Plus className="w-4 h-4" /> New Booking
          </button>
        </Link>
      </div>

      {/* Stats row */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {Object.entries(STATUS_CONFIG).map(([key, c]) => {
          const Icon = c.icon;
          return (
            <button key={key} onClick={() => setStatusFilter(key === statusFilter ? "all" : key)}
              className={`flex items-center gap-3 p-4 rounded-2xl border-2 transition-all text-left ${statusFilter === key ? `${c.bg} ${c.border}` : "bg-white border-[#DCE3F0] hover:border-[#2D3199]/20"}`}>
              <div className={`w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 ${statusFilter === key ? c.bg : "bg-[#F8FAFC]"}`}>
                <Icon className={`w-4 h-4 ${statusFilter === key ? c.text : "text-[#94A3B8]"}`} />
              </div>
              <div>
                <p className={`text-lg font-black ${statusFilter === key ? c.text : "text-[#0F172A]"}`}>{counts[key] ?? 0}</p>
                <p className={`text-[10px] font-bold capitalize ${statusFilter === key ? c.text : "text-[#94A3B8]"}`}>{c.label}</p>
              </div>
            </button>
          );
        })}
      </div>

      {/* Search + filter row */}
      <div className="flex gap-3 flex-wrap">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#94A3B8]" />
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search by package name…"
            className="w-full pl-9 pr-3 py-2.5 text-sm rounded-xl border border-[#DCE3F0] bg-white focus:outline-none focus:ring-2 focus:ring-[#2D3199]/20 focus:border-[#2D3199]"
          />
        </div>
        <div className="flex gap-1.5 bg-white rounded-xl border border-[#DCE3F0] p-1">
          {["all", "pending", "confirmed", "cancelled", "completed"].map(s => (
            <button key={s} onClick={() => setStatusFilter(s)}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all capitalize whitespace-nowrap ${statusFilter === s ? "bg-[#2D3199] text-white shadow-sm" : "text-[#64748B] hover:text-[#2D3199]"}`}>
              {s}
            </button>
          ))}
        </div>
      </div>

      {/* Content */}
      {isLoading ? (
        <div className="space-y-3">
          {[1, 2, 3].map(i => <Skeleton key={i} className="h-28 w-full rounded-2xl" />)}
        </div>
      ) : allBookings.length === 0 ? (
        <div className="bg-white rounded-2xl border border-dashed border-[#DCE3F0] p-12 text-center">
          <div className="w-14 h-14 bg-[#EEF0FF] rounded-2xl flex items-center justify-center mx-auto mb-4">
            <BookOpen className="w-7 h-7 text-[#2D3199]" />
          </div>
          <h3 className="font-black text-[#0F172A] text-lg mb-1">No bookings yet</h3>
          <p className="text-[#64748B] text-sm mb-6">Start your spiritual journey by exploring our packages</p>
          <Link href="/packages">
            <button className="bg-[#2D3199] hover:bg-[#1C1F66] text-white px-6 py-2.5 rounded-xl font-bold text-sm transition-colors">
              Browse Packages
            </button>
          </Link>
        </div>
      ) : bookings.length === 0 ? (
        <div className="bg-white rounded-2xl border border-[#DCE3F0] p-10 text-center">
          <Search className="w-8 h-8 text-[#94A3B8] mx-auto mb-3" />
          <p className="font-bold text-[#0F172A]">No bookings match your filters</p>
          <p className="text-sm text-[#64748B] mt-1">Try changing the status filter or search term</p>
          <button onClick={() => { setStatusFilter("all"); setSearch(""); }}
            className="mt-4 text-[#2D3199] text-sm font-bold hover:underline">
            Clear filters
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          {bookings.map(booking => {
            const balance = booking.totalPrice - booking.amountPaid;
            const pct = booking.totalPrice > 0 ? Math.round((booking.amountPaid / booking.totalPrice) * 100) : 0;
            const specialAddons = parseBookingSpecialRequests((booking as any).specialRequestAddons);
            const specialReqTotal = specialAddons.length > 0 ? getBookingSpecialRequestTotal(booking, specialAddons) : 0;
            const pilgrimCount = Math.max(1, booking.pilgrimCount || 1);
            return (
              <div key={booking.id} className="bg-white rounded-2xl border border-[#DCE3F0] hover:shadow-md hover:border-[#2D3199]/20 transition-all"
                data-testid={`card-booking-${booking.id}`}>
                <div className="p-5">
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2.5 mb-2 flex-wrap">
                        <h3 className="font-black text-[#0F172A] text-base truncate">
                          {booking.package?.name || "Pilgrimage Package"}
                        </h3>
                        <StatusBadge status={booking.status} />
                      </div>
                      <div className="flex flex-wrap gap-4 text-xs text-[#64748B]">
                        <div className="flex items-center gap-1.5">
                          <CalendarDays className="w-3.5 h-3.5" />
                          {formatDepartureDate(booking)}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Users className="w-3.5 h-3.5" />
                          {booking.pilgrimCount} pilgrim{booking.pilgrimCount !== 1 ? "s" : ""}
                        </div>
                      </div>
                      {specialAddons.length > 0 && (
                        <div className="flex items-center gap-1.5 flex-wrap mt-2.5">
                          {specialAddons.map((addon, idx) => {
                            const { icon: AddonIcon, pill } = getSpecialAddonVisual(addon);
                            return (
                              <span
                                key={`${addon.id}-${idx}`}
                                className={`inline-flex items-center gap-1 text-[10px] px-2.5 py-0.5 rounded-full font-bold border ${pill}`}
                              >
                                <AddonIcon className="w-3 h-3 shrink-0" />
                                {addon.name}
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    <div className="text-right shrink-0">
                      <div className="text-xl font-black text-[#2D3199]">₦{booking.totalPrice.toLocaleString()}</div>
                      <div className="text-xs text-[#64748B] mt-0.5">₦{booking.amountPaid.toLocaleString()} paid</div>
                      {balance > 0 && (
                        <div className="text-xs font-bold text-[#FF3B00] mt-0.5">₦{balance.toLocaleString()} due</div>
                      )}
                    </div>
                  </div>

                  {/* Special Request Add-ons breakdown */}
                  {specialAddons.length > 0 && (
                    <div className="mt-3 rounded-xl bg-[#F8FAFF] border border-[#DCE3F0] p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] font-bold text-[#64748B] uppercase tracking-wider flex items-center gap-1.5">
                          <Sparkles className="w-3 h-3 text-violet-600" />
                          Special Request Add-ons
                        </span>
                        <span className="text-xs font-black text-[#2D3199]">
                          +₦{specialReqTotal.toLocaleString()}
                        </span>
                      </div>
                      <div className="space-y-1">
                        {specialAddons.map((addon, idx) => {
                          const { icon: AddonIcon, iconWrap } = getSpecialAddonVisual(addon);
                          return (
                            <div key={`${addon.id}-${idx}`} className="flex items-center justify-between gap-2 text-xs">
                              <span className="flex items-center gap-2 text-[#334155] font-semibold min-w-0">
                                <span className={`w-4 h-4 rounded flex items-center justify-center shrink-0 ${iconWrap}`}>
                                  <AddonIcon className="w-2.5 h-2.5" />
                                </span>
                                <span className="truncate">{addon.name}</span>
                                {pilgrimCount > 1 && (
                                  <span className="text-[10px] text-[#94A3B8] shrink-0">
                                    (₦{addon.price.toLocaleString()} × {pilgrimCount})
                                  </span>
                                )}
                              </span>
                              <span className="font-bold text-[#0F172A] shrink-0">
                                +₦{(addon.price * pilgrimCount).toLocaleString()}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Payment progress */}
                  {booking.totalPrice > 0 && (
                    <div className="mt-3">
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-[10px] font-bold text-[#94A3B8] uppercase tracking-wider">Payment Progress</span>
                        <span className="text-[10px] font-black text-[#2D3199]">{pct}%</span>
                      </div>
                      <div className="h-1.5 bg-[#F1F5F9] rounded-full overflow-hidden">
                        <div className="h-full bg-gradient-to-r from-[#2D3199] to-[#4C56B8] rounded-full transition-all"
                          style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  )}

                  {booking.notes && (
                    <p className="mt-3 text-xs text-[#64748B] border-t border-[#F1F5F9] pt-3 line-clamp-2">{booking.notes}</p>
                  )}
                </div>

                {/* Action footer */}
                {(booking.status === "pending" || booking.status === "confirmed") && balance > 0 && (
                  <div className="px-5 pb-4">
                    {needsFlightReview(booking) ? (
                      <Link href="/dashboard/support" className="block rounded-xl bg-indigo-50 p-3 text-center text-sm font-semibold text-[#2D3199]">
                        Contact support to confirm your airline
                      </Link>
                    ) : <Link href={`/dashboard/bookings/${booking.id}/pay`}>
                      <button className="flex items-center justify-center gap-2 w-full bg-[#FF3B00] hover:bg-[#D63200] text-white py-2.5 rounded-xl font-bold text-sm transition-colors">
                        <CreditCard className="w-4 h-4" /> Complete Payment — ₦{balance.toLocaleString()}
                      </button>
                    </Link>}
                  </div>
                )}
                {(booking.status === "confirmed" || booking.status === "completed") && (
                  <div className="px-5 pb-4 flex justify-end">
                    <button
                      type="button"
                      onClick={() => setSelectedBookingId(booking.id)}
                      className="flex items-center gap-1 text-[#2D3199] text-xs font-bold hover:underline"
                    >
                      View Details <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Booking Details Dialog */}
      <Dialog open={!!activeDetailId} onOpenChange={(open) => { if (!open) closeDetail(); }}>
        <DialogContent className="sm:max-w-lg rounded-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="font-black text-[#0F172A] flex items-center gap-2">
              <BookOpen className="w-5 h-5 text-[#2D3199]" /> Booking Details
            </DialogTitle>
          </DialogHeader>
          {isLoading ? (
            <div className="space-y-3 py-4">
              <Skeleton className="h-16 w-full rounded-xl" />
              <Skeleton className="h-24 w-full rounded-xl" />
            </div>
          ) : !selectedBooking ? (
            <div className="py-8 text-center space-y-2">
              <p className="font-bold text-[#0F172A]">Booking not found</p>
              <p className="text-xs text-[#64748B]">This booking could not be located in your account.</p>
            </div>
          ) : (() => {
            const b: any = selectedBooking;
            const balance = Math.max(0, b.totalPrice - b.amountPaid);
            const pct = b.totalPrice > 0 ? Math.min(100, Math.round((b.amountPaid / b.totalPrice) * 100)) : 0;
            const addons = parseBookingSpecialRequests(b.specialRequestAddons);
            const addonsTotal = addons.length > 0 ? getBookingSpecialRequestTotal(b, addons) : 0;
            const pilgrimCount = Math.max(1, b.pilgrimCount || 1);
            return (
              <div className="space-y-4 mt-2">
                <div className="bg-[#F8FAFF] border border-[#DCE3F0] rounded-xl p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="font-black text-[#0F172A] text-base">{b.package?.name || "Pilgrimage Package"}</h3>
                      {b.reference && <p className="text-xs font-mono text-[#64748B] mt-0.5">Ref: {b.reference}</p>}
                    </div>
                    <StatusBadge status={b.status} />
                  </div>
                  <div className="grid grid-cols-2 gap-3 mt-4 text-xs">
                    <div>
                      <p className="text-[10px] font-bold uppercase tracking-wider text-[#94A3B8]">Departure</p>
                      <p className="font-semibold text-[#0F172A] mt-0.5">{formatDepartureDate(b)}</p>
                    </div>
                    <div>
                      <p className="text-[10px] font-bold uppercase tracking-wider text-[#94A3B8]">Pilgrims</p>
                      <p className="font-semibold text-[#0F172A] mt-0.5">{pilgrimCount} pilgrim{pilgrimCount !== 1 ? "s" : ""}</p>
                    </div>
                    {b.fullName && (
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-wider text-[#94A3B8]">Lead Pilgrim</p>
                        <p className="font-semibold text-[#0F172A] mt-0.5">{b.fullName}</p>
                      </div>
                    )}
                    {b.passportNumber && (
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-wider text-[#94A3B8]">Passport No.</p>
                        <p className="font-mono font-semibold text-[#0F172A] mt-0.5">{b.passportNumber}</p>
                      </div>
                    )}
                    {b.departureCity && (
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-wider text-[#94A3B8]">Departure City</p>
                        <p className="font-semibold text-[#0F172A] mt-0.5">{b.departureCity}</p>
                      </div>
                    )}
                    {b.roomPreference && (
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-wider text-[#94A3B8]">Room Preference</p>
                        <p className="font-semibold text-[#0F172A] capitalize mt-0.5">{b.roomPreference}</p>
                      </div>
                    )}
                  </div>
                </div>

                {needsFlightReview(b) && ["confirmed", "pending"].includes(b.status) && (
                  <Link href="/dashboard/support" onClick={closeDetail} className="block rounded-xl bg-indigo-50 p-3 text-sm font-semibold text-[#2D3199]">
                    Contact support to confirm your airline
                  </Link>
                )}
                {!needsFlightReview(b) && !b.packageDate && !b.packageDateId && ["confirmed", "pending"].includes(b.status) && (
                  <PackageTravelDates trip={b.package} />
                )}
                {!needsFlightReview(b) && b.packageDate && (
                  <div className="rounded-xl border border-[#DCE3F0] p-4 space-y-2">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-[#64748B] flex items-center gap-1.5">
                      <Plane className="w-3.5 h-3.5 text-[#2D3199]" /> Flight Schedule
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                      {b.packageDate.outbound && (
                        <div>
                          <p className="text-[10px] text-[#94A3B8] font-semibold">Outbound</p>
                          <p className="font-bold text-[#0F172A]">{b.packageDate.outbound}</p>
                          {b.packageDate.outboundRoute && <p className="text-[#64748B]">{b.packageDate.outboundRoute}</p>}
                        </div>
                      )}
                      {b.packageDate.returnDate && (
                        <div>
                          <p className="text-[10px] text-[#94A3B8] font-semibold">Return</p>
                          <p className="font-bold text-[#0F172A]">{b.packageDate.returnDate}</p>
                          {b.packageDate.returnRoute && <p className="text-[#64748B]">{b.packageDate.returnRoute}</p>}
                        </div>
                      )}
                    </div>
                    {b.packageDate.airline && (
                      <p className="text-xs text-[#64748B]">Airline: <span className="font-semibold text-[#0F172A]">{b.packageDate.airline}</span></p>
                    )}
                  </div>
                )}

                <div className="rounded-xl border border-[#DCE3F0] p-4 space-y-2.5">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-[#64748B]">Payment Summary</p>
                  <div className="flex justify-between text-xs">
                    <span className="text-[#64748B]">Total Price</span>
                    <span className="font-black text-[#0F172A]">₦{b.totalPrice.toLocaleString()}</span>
                  </div>
                  <div className="flex justify-between text-xs">
                    <span className="text-[#64748B]">Amount Paid</span>
                    <span className="font-bold text-emerald-600">₦{b.amountPaid.toLocaleString()}</span>
                  </div>
                  {balance > 0 && (
                    <div className="flex justify-between text-xs">
                      <span className="text-[#64748B]">Balance Due</span>
                      <span className="font-bold text-[#FF3B00]">₦{balance.toLocaleString()}</span>
                    </div>
                  )}
                  <div className="h-1.5 bg-[#F1F5F9] rounded-full overflow-hidden">
                    <div className="h-full bg-gradient-to-r from-[#2D3199] to-[#4C56B8] rounded-full" style={{ width: `${pct}%` }} />
                  </div>
                </div>

                {addons.length > 0 && (
                  <div className="rounded-xl bg-[#F8FAFF] border border-[#DCE3F0] p-3.5 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-[#64748B]">Special Request Add-ons</span>
                      <span className="text-xs font-black text-[#2D3199]">+₦{addonsTotal.toLocaleString()}</span>
                    </div>
                    {addons.map((addon, idx) => (
                      <div key={`${addon.id}-${idx}`} className="flex justify-between text-xs">
                        <span className="text-[#334155] font-semibold">{addon.name}</span>
                        <span className="font-bold text-[#0F172A]">+₦{(addon.price * pilgrimCount).toLocaleString()}</span>
                      </div>
                    ))}
                  </div>
                )}

                {(b.notes || b.specialRequests) && (
                  <div className="rounded-xl border border-[#DCE3F0] p-3.5 text-xs">
                    <p className="text-[10px] font-bold uppercase tracking-wider text-[#94A3B8] mb-1">Notes / Requests</p>
                    <p className="text-[#475569]">{b.specialRequests || b.notes}</p>
                  </div>
                )}

                <div className="flex flex-wrap gap-2 pt-1">
                  {!needsFlightReview(b) && balance > 0 && (b.status === "pending" || b.status === "confirmed") && (
                    <Link href={`/dashboard/bookings/${b.id}/pay`} onClick={closeDetail} className="flex-1">
                      <button type="button" className="w-full flex items-center justify-center gap-1.5 bg-[#FF3B00] hover:bg-[#D63200] text-white py-2.5 px-3 rounded-xl font-bold text-xs transition-colors">
                        <CreditCard className="w-3.5 h-3.5" /> Pay Balance
                      </button>
                    </Link>
                  )}
                  <Link href="/dashboard/visa" onClick={closeDetail}>
                    <button type="button" className="flex items-center gap-1.5 bg-[#EEF0FF] hover:bg-[#DCE2FF] text-[#2D3199] py-2.5 px-3 rounded-xl font-bold text-xs transition-colors">
                      <ShieldCheck className="w-3.5 h-3.5" /> Visa &amp; Tickets
                    </button>
                  </Link>
                  <Link href="/dashboard/amendments" onClick={closeDetail}>
                    <button type="button" className="flex items-center gap-1.5 border border-[#DCE3F0] hover:border-[#2D3199]/40 text-[#475569] py-2.5 px-3 rounded-xl font-bold text-xs transition-colors">
                      <Pencil className="w-3.5 h-3.5" /> Request Change
                    </button>
                  </Link>
                  {b.ticketDocumentUrl && (
                    <a href={b.ticketDocumentUrl} target="_blank" rel="noreferrer"
                      className="flex items-center gap-1.5 bg-purple-50 hover:bg-purple-100 text-purple-700 py-2.5 px-3 rounded-xl font-bold text-xs transition-colors">
                      <FileText className="w-3.5 h-3.5" /> Flight Ticket
                    </a>
                  )}
                </div>
              </div>
            );
          })()}
        </DialogContent>
      </Dialog>
    </div>
  );
}
