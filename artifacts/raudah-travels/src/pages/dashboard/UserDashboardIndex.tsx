import { ActiveJourney, showDate, useConfirmedTrips } from "./PilgrimJourney";
import LoadError from "./LoadError";
import { useGetDashboardSummary, getGetDashboardSummaryQueryKey } from "@workspace/api-client-react";
import { TrendingUp, BookOpen, CreditCard, Bell, Plane, ArrowRight, CheckCircle2, Clock, XCircle, CalendarDays, Users, Pencil, ShieldCheck, MessageCircle } from "lucide-react";
import { Link } from "wouter";
import { useUser } from "@clerk/react";
import { useGetProfile, getGetProfileQueryKey } from "@workspace/api-client-react";

const STATUS_CONFIG: Record<string, { label: string; color: string; bg: string; icon: typeof CheckCircle2 }> = {
  pending:   { label: "Pending",   color: "text-amber-600",  bg: "bg-amber-50 border-amber-200",  icon: Clock },
  confirmed: { label: "Confirmed", color: "text-emerald-600",bg: "bg-emerald-50 border-emerald-200", icon: CheckCircle2 },
  cancelled: { label: "Cancelled", color: "text-red-500",    bg: "bg-red-50 border-red-200",      icon: XCircle },
  completed: { label: "Completed", color: "text-[#2D3199]",  bg: "bg-[#EEF0FF] border-[#DCE3F0]",icon: CheckCircle2 },
};

function fmtMoneyFull(n: number): string {
  return `₦${n.toLocaleString()}`;
}

const STAT_CARDS = [
  {
    key: "totalBookings",
    label: "Package Bookings",
    sub: (s: Record<string,number>) => `${s.confirmedBookings ?? 0} confirmed`,
    icon: BookOpen,
  },
  {
    key: "totalAmountPaid",
    label: "Package Payments",
    format: true,
    sub: (s: Record<string,number>) => `${fmtMoneyFull(s.totalAmountDue ?? 0)} remaining`,
    icon: CreditCard,
  },
  {
    key: "upcomingCount",
    label: "Package Departures",
    sub: () => "Departures scheduled",
    icon: Plane,
  },
  {
    key: "unreadNotifications",
    label: "Notifications",
    sub: () => "Unread messages",
    icon: Bell,
  },
];

import TravelUpdates from "@/components/ota/TravelUpdates";
import ChannelRegistrationCard from "@/components/ChannelRegistrationCard";

export default function UserDashboardIndex() {
  const { user } = useUser();
  const { data: profile } = useGetProfile({ query: { queryKey: getGetProfileQueryKey() } });
  const { data: summary, isLoading, isError, isPaused, refetch } = useGetDashboardSummary({
    query: { queryKey: getGetDashboardSummaryQueryKey() }
  });

  const confirmed = useConfirmedTrips(Array.isArray(summary?.upcomingDepartures) ? summary.upcomingDepartures : []);
  const displayName = profile?.fullName?.trim() || user?.fullName?.trim() || user?.firstName || "Pilgrim";
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";

  const statsValues: Record<string, number> = {
    totalBookings: summary?.totalBookings ?? 0,
    confirmedBookings: summary?.confirmedBookings ?? 0,
    totalAmountPaid: summary?.totalAmountPaid ?? 0,
    totalAmountDue: summary?.totalAmountDue ?? 0,
    upcomingCount: confirmed.trips.length,
    unreadNotifications: summary?.unreadNotifications ?? 0,
  };

  if (isError || isPaused || (!isLoading && (!Array.isArray(summary?.upcomingDepartures) || !Array.isArray(summary?.recentPayments)))) return <LoadError subject="your account summary" retry={refetch} />;
  if (isLoading) {
    return (
      <div className="space-y-8 animate-pulse">
        <div className="h-32 rounded-3xl bg-white/60" />
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[1,2,3,4].map(i => <div key={i} className="h-32 rounded-2xl bg-white/60" />)}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="h-64 rounded-2xl bg-white/60" />
          <div className="h-64 rounded-2xl bg-white/60" />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-slate-600">{greeting},</p>
          <h1 className="text-2xl font-bold tracking-tight text-[#1C1F66] wrap-anywhere md:text-3xl">{displayName}</h1>
        </div>
        <Link href="/dashboard/profile" className="inline-flex min-h-11 shrink-0 items-center gap-2 text-sm font-bold text-[#2D3199]">
          <Pencil size={15} /> Edit name
        </Link>
      </div>
      {summary?.confirmedBookings || summary?.upcomingDepartures?.length || confirmed.trips.length ? (
        <ActiveJourney confirmed={confirmed} />
      ) : (
        <div className="raudah-gradient rounded-3xl px-6 py-7 text-white sm:p-9">
          <p className="mb-2 text-sm font-bold text-[#FFAB82]">Hajj &amp; Umrah</p>
          <h2 className="text-2xl font-bold text-white">{summary?.totalBookings ? "Your bookings" : "Plan your pilgrimage"}</h2>
          <p className="mt-2 max-w-lg text-sm text-white/90">{summary?.totalBookings ? "Check your booking status and see any outstanding payments." : "Choose a package to get started. Your trip details and pilgrim card will appear here after confirmation."}</p>
          <Link className="mt-5 inline-flex min-h-11 items-center gap-2 rounded-xl bg-white px-4 text-sm font-bold text-[#1C1F66]" href={summary?.totalBookings ? "/dashboard/bookings" : "/packages"}>
            {summary?.totalBookings ? "View bookings" : "Browse packages"} <ArrowRight size={16} />
          </Link>
        </div>
      )}
      <nav aria-label="Pilgrim services" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          {href:"/packages", label:"Book Package", icon:BookOpen, tone:"bg-[#C42D00] text-white"},
          {href:statsValues.totalAmountDue ? "/dashboard/bookings" : "/dashboard/payments", label:statsValues.totalAmountDue ? "Review balance" : "Payments", icon:CreditCard, tone:"bg-[#2D3199] text-white"},
          {href:"/dashboard/visa", label:"Visa & Tickets", icon:ShieldCheck, tone:"bg-[#1C1F66] text-white"},
          {href:"/dashboard/support", label:"Get Support", icon:MessageCircle, tone:"bg-[#EEF0FF] text-[#1C1F66] border border-[#DCE3F0]"},
        ].map(({href,label,icon:Icon,tone}) => (
          <Link key={label} href={href} className={`flex min-h-20 items-center gap-2 rounded-2xl p-3 text-sm font-bold hover:shadow-md sm:gap-3 sm:p-4 ${tone}`}>
            <Icon size={21} className="shrink-0" />{label}<ArrowRight size={16} className="ml-auto hidden shrink-0 sm:block" />
          </Link>
        ))}
      </nav>
      <div className="grid grid-cols-2 gap-3 tabular-nums lg:grid-cols-4">
        {STAT_CARDS.map(({key,label,icon:Icon,format,sub}) => (
          <div key={key} className="raudah-card min-w-0 p-4">
            <p className="flex items-center gap-2 text-xs font-semibold text-slate-600"><Icon size={16} className="shrink-0 text-[#2D3199]"/>{label}</p>
            <p className="mt-3 text-xl font-bold text-[#1C1F66] wrap-anywhere">{format ? fmtMoneyFull(statsValues[key]) : statsValues[key]}</p>
            <p className="mt-1 text-xs text-slate-600">{sub(statsValues)}</p>
          </div>
        ))}
      </div>

      <ChannelRegistrationCard mode="user" allowAccountLink />
      <TravelUpdates />

      {/* Lower panels */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Recent Payments */}
        <div className="bg-white rounded-2xl border border-[#DCE3F0] overflow-hidden shadow-[0_2px_16px_rgba(45,49,153,0.05)]">
          <div className="flex items-center justify-between px-6 pt-6 pb-4 border-b border-[#F1F5F9]">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-xl bg-[#2D3199] flex items-center justify-center">
                <CreditCard className="w-4 h-4 text-white" />
              </div>
              <h2 className="font-black text-[#0F172A] text-base">Recent Payments</h2>
            </div>
            <Link href="/dashboard/payments"
              className="text-xs font-bold text-[#2D3199] hover:text-[#FF3B00] flex items-center gap-1 transition-colors">
              View all <ArrowRight className="w-3 h-3" />
            </Link>
          </div>
          <div className="px-6 py-4">
            {summary?.recentPayments && summary.recentPayments.length > 0 ? (
              <div className="space-y-3">
                {summary.recentPayments.slice(0, 5).map(payment => {
                  const isVerified = payment.status === "verified";
                  const isRejected = payment.status === "rejected";
                  return (
                    <div key={payment.id} className="flex items-center justify-between py-2.5 border-b border-[#F8F9FF] last:border-0">
                      <div className="flex items-center gap-3">
                        <div className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
                          isVerified ? "bg-emerald-50" : isRejected ? "bg-red-50" : "bg-amber-50"
                        }`}>
                          {isVerified ? <CheckCircle2 className="w-4 h-4 text-emerald-500" /> :
                           isRejected ? <XCircle className="w-4 h-4 text-red-400" /> :
                           <Clock className="w-4 h-4 text-amber-500" />}
                        </div>
                        <div>
                          <p className="font-bold text-[#0F172A] text-sm">₦{payment.amount.toLocaleString()}</p>
                          <p className="text-[11px] text-[#52617A]">
                            {new Date(payment.createdAt).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })}
                          </p>
                        </div>
                      </div>
                      <span className={`text-[10px] font-black px-2.5 py-1 rounded-full border capitalize ${
                        isVerified ? "bg-emerald-50 text-emerald-700 border-emerald-200" :
                        isRejected ? "bg-red-50 text-red-600 border-red-200" :
                        "bg-amber-50 text-amber-700 border-amber-200"
                      }`}>
                        {payment.status}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center py-10 text-center">
                <div className="w-12 h-12 rounded-2xl bg-[#F1F5F9] flex items-center justify-center mb-3">
                  <TrendingUp className="w-6 h-6 text-[#52617A]" />
                </div>
                <p className="text-sm font-bold text-[#334155] mb-1">No payments yet</p>
                <p className="text-xs text-[#52617A]">Your payment history will appear here</p>
              </div>
            )}
          </div>
        </div>

        {/* Upcoming Trips */}
        <div className="bg-white rounded-2xl border border-[#DCE3F0] overflow-hidden shadow-[0_2px_16px_rgba(45,49,153,0.05)]">
          <div className="flex items-center justify-between px-6 pt-6 pb-4 border-b border-[#F1F5F9]">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-[#2D3199] to-[#4C56B8] flex items-center justify-center">
                <Plane className="w-4 h-4 text-white" />
              </div>
              <h2 className="font-black text-[#0F172A] text-base">Upcoming Trips</h2>
            </div>
            <Link href="/dashboard/bookings"
              className="text-xs font-bold text-[#2D3199] hover:text-[#FF3B00] flex items-center gap-1 transition-colors">
              View all <ArrowRight className="w-3 h-3" />
            </Link>
          </div>
          <div className="px-6 py-4">
            {confirmed.bookings?.isLoading ? <p role="status">Loading trips…</p>
              : confirmed.bookings?.isError || confirmed.bookings?.isPaused ? <p>Trips are unavailable. Retry above.</p>
              : confirmed.trips.length > 0 ? (
              <div className="space-y-3">
                {confirmed.trips.slice(0, 3).map(trip => {
                  const cfg = STATUS_CONFIG[trip.status] || STATUS_CONFIG.pending;
                  const StatusIcon = cfg.icon;
                  return (
                    <div key={trip.id}
                      className="flex items-start gap-2 p-3 rounded-2xl border border-[#F1F5F9] hover:border-[#DCE3F0] hover:shadow-sm transition-all bg-[#FAFBFF]">
                      <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#2D3199]/10 to-[#4C56B8]/10 flex items-center justify-center shrink-0">
                        <Plane className="w-5 h-5 text-[#2D3199]" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="font-bold text-[#0F172A] text-sm truncate mb-1">
                          {trip.package?.name || "Pilgrimage Package"}
                        </p>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                          <span className="flex items-center gap-1">
                            <CalendarDays className="w-3 h-3" />{showDate(trip)}
                          </span>
                          <span className="flex items-center gap-1">
                            <Users className="w-3 h-3" />
                            {trip.pilgrimCount} pilgrim{trip.pilgrimCount !== 1 ? "s" : ""}
                          </span>
                        </div>
                      </div>
                      <span className={`flex items-center gap-1 text-[10px] font-black px-2.5 py-1 rounded-full border capitalize shrink-0 ${cfg.bg} ${cfg.color}`}>
                        <StatusIcon className="w-3 h-3" />
                        {cfg.label}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center py-10 text-center">
                <div className="w-12 h-12 rounded-2xl bg-[#F1F5F9] flex items-center justify-center mb-3">
                  <Plane className="w-6 h-6 text-[#52617A]" />
                </div>
                <p className="text-sm font-bold text-[#334155] mb-1">No upcoming trips</p>
                <p className="text-xs text-[#52617A] mb-4">Your booked pilgrimages will appear here</p>
                <Link href="/packages"
                  className="px-5 py-2 bg-[#2D3199] text-white text-xs font-bold rounded-full hover:bg-[#25297F] transition-colors">
                  Browse Packages
                </Link>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-6 text-sm font-bold text-[#2D3199]">
        <Link href="/dashboard/documents" className="inline-flex min-h-11 items-center">My Documents</Link>
        <Link href="/dashboard/my-trips" className="inline-flex min-h-11 items-center">My Trips</Link>
        <Link href="/dashboard/profile" className="inline-flex min-h-11 items-center">Edit Profile</Link>
      </div>
    </div>
  );
}
