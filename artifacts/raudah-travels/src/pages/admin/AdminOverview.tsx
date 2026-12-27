import { useGetAdminOverview, getGetAdminOverviewQueryKey, useListBookings, getListBookingsQueryKey, useListPayments, getListPaymentsQueryKey } from "@workspace/api-client-react";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AreaChart, Area, BarChart, Bar, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, PieChart, Pie, Cell
} from "recharts";
import { DollarSign, Users, Package, Clock, UserCheck, LifeBuoy, ArrowUpRight, CheckCircle2, BookOpen } from "lucide-react";
import { Link } from "wouter";

const PIE_COLORS = ["#2D3199", "#FF3B00", "#10B981", "#F59E0B"];

function StatCard({ label, value, icon: Icon, href, trend }: {
  label: string; value: string | number;
  icon: typeof DollarSign; href?: string; trend: string;
}) {
  const content = <>
    <div className="flex items-center justify-between gap-1 text-xs font-semibold text-slate-600 sm:text-sm">
      {label}<Icon className="size-8 shrink-0 rounded-xl bg-[#EEF0FF] p-2 text-[#2D3199]" />
    </div>
    <p className="mt-2 break-words text-xl font-black tabular-nums tracking-tight text-[#1C1F66] sm:text-2xl">{value}</p>
    <p className="mt-1 flex items-center justify-between text-xs text-slate-600">{trend}{href && <ArrowUpRight size={16} />}</p>
  </>;
  const style = "block min-w-0 rounded-2xl border border-[#DCE3F0] bg-white p-3.5 sm:p-5";
  return href ? <Link href={href} className={style + " hover:border-[#2D3199] hover:shadow-sm"}>{content}</Link>
    : <div className={style}>{content}</div>;
}

const statusStyle: Record<string, string> = {
  pending: "bg-amber-100 text-amber-800 border-amber-200",
  confirmed: "bg-emerald-100 text-emerald-800 border-emerald-200",
  cancelled: "bg-red-100 text-red-800 border-red-200",
  completed: "bg-blue-100 text-blue-800 border-blue-200",
};

import TravelUpdates from "@/components/ota/TravelUpdates";
import OtaOperationsSummary from "@/components/ota/OtaOperationsSummary";

export default function AdminOverview({ allowedLinks }: { allowedLinks: ReadonlySet<string> }) {
  const { data: overview, isLoading, isError, refetch } = useGetAdminOverview({ query: { queryKey: getGetAdminOverviewQueryKey(), staleTime: 0, refetchOnMount: true } });
  const { data: bookingsData } = useListBookings({ limit: 5 } as Record<string, unknown>, { query: { queryKey: getListBookingsQueryKey({ limit: 5 } as Record<string, unknown>), staleTime: 0 } });
  const { data: paymentsData } = useListPayments({ status: "pending" } as Record<string, unknown>, { query: { queryKey: getListPaymentsQueryKey({ status: "pending" } as Record<string, unknown>), staleTime: 0 } });

  const rawRevenue = overview?.totalRevenue || 0;
  const fmtRev = (n: number) =>
    n >= 1_000_000_000 ? `₦${(n / 1_000_000_000).toFixed(1)}B`
    : n >= 1_000_000 ? `₦${(n / 1_000_000).toFixed(2)}M`
    : n >= 1_000 ? `₦${(n / 1_000).toFixed(0)}K`
    : `₦${n.toLocaleString()}`;
  const revenueDisplay = fmtRev(rawRevenue);
  const ov2 = overview as any;
  const expectedRev = ov2?.expectedRevenue || 0;
  const revTrend = rawRevenue === 0 && expectedRev > 0
    ? `Expected: ${fmtRev(expectedRev)}`
    : "All time";

  const stats = [
    { label: "Total Revenue", value: revenueDisplay, icon: DollarSign, href: "/admin/payments", trend: revTrend },
    { label: "Total Pilgrims", value: overview?.totalPilgrims || 0, icon: Users, href: "/admin/pilgrims", trend: "Registered" },
    { label: "Active Packages", value: overview?.activePackages || 0, icon: Package, href: "/admin/packages", trend: "Live now" },
    { label: "Pending Payments", value: overview?.pendingPayments || 0, icon: Clock, actionable: true, href: "/admin/payments", trend: "Need review" },
    { label: "Total Agents", value: overview?.totalAgents || 0, icon: UserCheck, href: "/admin/agents", trend: "Approved" },
    { label: "Open Tickets", value: overview?.openSupportTickets || 0, icon: LifeBuoy, actionable: true, href: "/admin/support", trend: "Needs attention" },
  ];

  const actions = stats.filter(item => item.actionable
    && allowedLinks.has(item.href) && Number(item.value) > 0);
  const ov = overview as any;
  const hajjVsUmrah = ov?.hajjVsUmrah;
  const bookingTypeData = hajjVsUmrah
    ? [
        { name: "Hajj", value: hajjVsUmrah.hajj, pct: hajjVsUmrah.hajjPercent, color: "#2D3199" },
        { name: "Umrah", value: hajjVsUmrah.umrah, pct: hajjVsUmrah.umrahPercent, color: "#FF3B00" },
      ]
    : [
        { name: "Hajj", value: 0, pct: 0, color: "#2D3199" },
        { name: "Umrah", value: 0, pct: 0, color: "#FF3B00" },
      ];

  return (
    <div className="space-y-7" data-testid="page-admin-overview">

      <header className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#1C1F66] to-[#2D3199] p-5 text-white sm:p-7">
        <div aria-hidden className="absolute -right-12 -top-24 size-64 rounded-full border-[28px] border-white/5 ring-[30px] ring-white/5" />
        <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-widest"><span className="size-2 rounded-full bg-[#FF8149]" />Operations</p>
        <h1 className="relative mt-2 text-2xl font-black !text-white sm:text-3xl">Platform Overview</h1>
        <a href="/Raudah_Travels_Staff_Training_Manual.pdf" target="_blank" rel="noopener noreferrer" className="relative mt-2 inline-flex min-h-11 items-center gap-2 text-sm font-semibold md:hidden">
          <BookOpen size={16} />Staff Training Manual
        </a>
      </header>
      {isError ? <div role="alert" className="rounded-xl bg-white p-4">Overview unavailable. <button onClick={() => void refetch()} className="font-bold text-[#2D3199]">Try again</button></div> : isLoading ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
          {stats.map(s => <Skeleton key={s.label} className="h-28 rounded-2xl" />)}
        </div>
      ) : <>
        {actions.length > 0 && <section aria-label="Needs action now" className="rounded-2xl border border-[#DCE3F0] bg-white p-4 sm:flex sm:items-center sm:gap-4">
          <h2 className="mb-2 text-base font-bold text-[#1C1F66] sm:mb-0 sm:mr-auto">Needs action now</h2>
          {actions.map(item => <Link key={item.href} href={item.href} className="flex min-h-11 items-center gap-2 rounded-xl px-2 text-sm font-semibold text-[#2D3199] hover:bg-indigo-50">
            <span className="rounded-lg bg-orange-50 px-2 py-1 font-bold tabular-nums text-[#A72C00]">{item.value}</span>
            {item.label}<ArrowUpRight size={16} />
          </Link>)}
        </section>}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
          {stats.map(s => <StatCard key={s.label} {...s} href={allowedLinks.has(s.href) ? s.href : undefined} />)}
        </div>
      </>}
      <OtaOperationsSummary />
      <TravelUpdates operations />

      {!isError && <>
      {/* Charts row */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">

        {/* Revenue area chart */}
        <div className="lg:col-span-2 bg-white rounded-2xl border border-[#DCE3F0] shadow-[0_2px_16px_rgba(45,49,153,0.06)] p-5">
          <div className="flex items-center justify-between mb-5">
            <div>
              <p className="font-black text-[#0F172A] text-base">Revenue Trend</p>
              <p className="text-[#64748B] text-xs mt-0.5">Monthly revenue performance</p>
            </div>
          </div>
          {overview?.revenueByMonth && overview.revenueByMonth.length > 0 ? (
            <ResponsiveContainer width="100%" height={220}>
              <AreaChart data={overview.revenueByMonth}>
                <defs>
                  <linearGradient id="revGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#2D3199" stopOpacity={0.15} />
                    <stop offset="95%" stopColor="#2D3199" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" />
                <XAxis dataKey="month" tick={{ fontSize: 11, fill: "#94A3B8" }} axisLine={false} tickLine={false} />
                <YAxis tickFormatter={(v) => `₦${(v / 1000).toFixed(0)}k`} tick={{ fontSize: 11, fill: "#94A3B8" }} axisLine={false} tickLine={false} />
                <Tooltip formatter={(v: number) => [`₦${v.toLocaleString()}`, "Revenue"]}
                  contentStyle={{ borderRadius: 12, border: "1px solid #DCE3F0", fontSize: 12 }} />
                <Area type="monotone" dataKey="revenue" stroke="#2D3199" strokeWidth={2.5} fill="url(#revGrad)" dot={{ r: 3, fill: "#2D3199" }} />
              </AreaChart>
            </ResponsiveContainer>
          ) : (
            <div className="h-[220px] flex items-center justify-center text-[#94A3B8] text-sm">
              No revenue data yet
            </div>
          )}
        </div>

        {/* Pie chart */}
        <div className="bg-white rounded-2xl border border-[#DCE3F0] shadow-[0_2px_16px_rgba(45,49,153,0.06)] p-5">
          <p className="font-black text-[#0F172A] text-base mb-1">Package Split</p>
          <p className="text-[#64748B] text-xs mb-5">Hajj vs Umrah bookings</p>
          <ResponsiveContainer width="100%" height={160}>
            <PieChart>
              <Pie data={bookingTypeData} cx="50%" cy="50%" innerRadius={45} outerRadius={72} dataKey="value" paddingAngle={3}>
                {bookingTypeData.map((entry, i) => <Cell key={i} fill={entry.color} />)}
              </Pie>
              <Tooltip contentStyle={{ borderRadius: 12, border: "1px solid #DCE3F0", fontSize: 12 }} />
            </PieChart>
          </ResponsiveContainer>
          <div className="space-y-2 mt-3">
            {bookingTypeData.map(d => (
              <div key={d.name} className="flex items-center justify-between text-sm">
                <div className="flex items-center gap-2">
                  <div className="w-3 h-3 rounded-full" style={{ background: d.color }} />
                  <span className="text-[#475569] font-medium">{d.name}</span>
                </div>
                <span className="font-bold text-[#0F172A]">{d.value} <span className="text-[#94A3B8] text-xs font-normal">({d.pct}%)</span></span>
              </div>
            ))}
          </div>
        </div>
      </div>

      </>}
      {/* Recent activity */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">

        {allowedLinks.has("/admin/bookings") && (
        <div className="bg-white rounded-2xl border border-[#DCE3F0] shadow-[0_2px_16px_rgba(45,49,153,0.06)]">
          <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-[#F1F5F9]">
            <p className="font-black text-[#0F172A] text-base">Recent Bookings</p>
            <Link href="/admin/bookings" className="text-[#2D3199] text-xs font-bold hover:underline flex items-center gap-1">
              View all <ArrowUpRight className="w-3 h-3" />
            </Link>
          </div>
          <div className="divide-y divide-[#F8F9FF]">
            {!bookingsData?.bookings?.length ? (
              <div className="flex flex-col items-center py-12 text-center">
                <div className="w-12 h-12 rounded-2xl bg-[#F0F2FF] flex items-center justify-center mb-3">
                  <Package className="w-5 h-5 text-[#2D3199]/40" />
                </div>
                <p className="text-[#94A3B8] text-sm">No bookings yet</p>
              </div>
            ) : bookingsData.bookings.map(b => (
              <div key={b.id} className="flex items-center justify-between px-5 py-3.5 hover:bg-[#F8F9FF] transition-colors">
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-xl bg-[#EEF0FF] flex items-center justify-center font-black text-[#2D3199] text-sm shrink-0">
                    {(b.user?.fullName || "P").charAt(0)}
                  </div>
                  <div>
                    <p className="font-semibold text-[#0F172A] text-sm">{b.user?.fullName || "Pilgrim"}</p>
                    <p className="text-[#94A3B8] text-xs truncate max-w-[140px]">{b.package?.name}</p>
                  </div>
                </div>
                <div className="flex items-center gap-2.5 shrink-0">
                  <p className="font-bold text-[#0F172A] text-sm">₦{b.totalPrice.toLocaleString()}</p>
                  <span className={`text-[10px] px-2.5 py-1 rounded-full font-bold capitalize border ${statusStyle[b.status] || statusStyle.pending}`}>{b.status}</span>
                </div>
              </div>
            ))}
          </div>
        </div>)}

        {allowedLinks.has("/admin/payments") && (
        <div className="bg-white rounded-2xl border border-[#DCE3F0] shadow-[0_2px_16px_rgba(45,49,153,0.06)]">
          <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-[#F1F5F9]">
            <p className="font-black text-[#0F172A] text-base">Pending Payments</p>
            <Link href="/admin/payments" className="text-[#2D3199] text-xs font-bold hover:underline flex items-center gap-1">
              Review all <ArrowUpRight className="w-3 h-3" />
            </Link>
          </div>
          <div className="divide-y divide-[#F8F9FF]">
            {!paymentsData?.payments?.length ? (
              <div className="flex flex-col items-center py-12 text-center">
                <div className="w-12 h-12 rounded-2xl bg-emerald-50 flex items-center justify-center mb-3">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                </div>
                <p className="text-[#94A3B8] text-sm">All clear — no pending payments</p>
              </div>
            ) : paymentsData.payments.slice(0, 5).map(p => (
              <div key={p.id} className="flex items-center justify-between px-5 py-3.5 hover:bg-[#F8F9FF] transition-colors">
                <div>
                  <p className="font-bold text-[#0F172A] text-sm">₦{p.amount.toLocaleString()}</p>
                  <p className="text-[#94A3B8] text-xs capitalize">{p.method.replace("_", " ")} · {new Date(p.createdAt).toLocaleDateString()}</p>
                </div>
                <Link href="/admin/payments"
                  className="text-xs font-bold px-3 py-1.5 rounded-lg bg-[#EEF0FF] text-[#2D3199] hover:bg-[#2D3199] hover:text-white transition-colors">
                  Verify
                </Link>
              </div>
            ))}
          </div>
        </div>)}
      </div>
    </div>
  );
}
