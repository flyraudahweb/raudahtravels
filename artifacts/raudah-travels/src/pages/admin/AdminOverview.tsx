import { OverviewNotifications, type OperationsQueues } from "@/components/admin/OperationsShortcut";
import { useGetAdminOverview, getGetAdminOverviewQueryKey, useListBookings, getListBookingsQueryKey, useListPayments, getListPaymentsQueryKey } from "@workspace/api-client-react";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, PieChart, Pie, Cell
} from "recharts";
import { Wallet, Users, Package, UserCheck, ArrowUpRight, CheckCircle2, BookOpen, UserPlus, ArrowRight, CalendarDays } from "lucide-react";
import { Link } from "wouter";

const tones = {
  revenue: "from-[#2D3199] to-[#5441CC] text-white border-[#413BAE] [--accent:#FFFFFF]",
  pilgrims: "from-[#EFFAFF] to-[#CDEBFF] text-[#123B62] border-[#C1E2FA] [--accent:#0368B2]",
  packages: "from-[#F7F2FF] to-[#E7D9FF] text-[#412169] border-[#E2D4FA] [--accent:#763BC2]",
  agents: "from-[#EBFCFC] to-[#C7F2ED] text-[#104749] border-[#BCE7E4] [--accent:#007571]",
};

function StatCard({ label, value, icon: Icon, href, trend, tone }: {
  label: string; value: string | number; tone: keyof typeof tones;
  icon: typeof Wallet; href?: string; trend: string;
}) {
  const content = <>
    <div aria-hidden className="pointer-events-none absolute -bottom-16 -right-16 size-36 rounded-full border-[18px] border-current opacity-[0.045] ring-[14px] ring-current" />
    <div className="relative flex items-center justify-between gap-1">
      <span className={`grid size-9 place-items-center rounded-xl shadow-sm ${tone === "revenue" ? "bg-white/20" : "bg-[var(--accent)]"} text-white`}>
        <Icon size={20} aria-hidden />
      </span>
      {href && <ArrowUpRight size={18} aria-hidden className="text-[var(--accent)]" />}
    </div>
    <div className="relative mt-3 text-xs font-semibold sm:text-sm">{label}</div>
    <div className="relative mt-1 break-words text-2xl font-black tabular-nums tracking-tight xl:text-3xl">{value}</div>
    <div className="relative mt-1 text-xs font-medium">{trend}</div>
  </>;
  const style = "relative block min-w-0 overflow-hidden rounded-2xl border bg-gradient-to-br p-3.5 sm:p-4 xl:p-5 " + tones[tone];
  return href ? <Link href={href} className={style + " transition-shadow hover:shadow-md focus-visible:ring-2 focus-visible:ring-indigo-600 focus-visible:ring-offset-2"}>{content}</Link>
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

export default function AdminOverview({ allowedLinks, queues }: {
  allowedLinks: ReadonlySet<string>;
  queues: OperationsQueues;
}) {
  const { data: overview, isLoading, isError, refetch } = useGetAdminOverview({ query: { queryKey: getGetAdminOverviewQueryKey(), staleTime: 0, refetchOnMount: true } });
  const { data: bookingsData, isLoading: loadingBookings, isError: bookingsFailed, refetch: retryBookings } = useListBookings({ limit: 5 } as Record<string, unknown>, { query: { queryKey: getListBookingsQueryKey({ limit: 5 } as Record<string, unknown>), enabled: allowedLinks.has("/admin/bookings"), staleTime: 0 } });
  const { data: paymentsData, isLoading: loadingPayments, isError: paymentsFailed, refetch: retryPayments } = useListPayments({ status: "pending", limit: 5 } as Record<string, unknown>, { query: { queryKey: getListPaymentsQueryKey({ status: "pending", limit: 5 } as Record<string, unknown>), enabled: allowedLinks.has("/admin/payments"), staleTime: 0, refetchInterval: 60000, refetchOnWindowFocus: true } });

  const pendingCount = queues.find(item => item.href === "/admin/payments")?.count;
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
    { label: "Total Revenue", tone: "revenue" as const, value: revenueDisplay, icon: Wallet, href: "/admin/payments", trend: revTrend },
    { label: "Total Pilgrims", tone: "pilgrims" as const, value: overview?.totalPilgrims || 0, icon: Users, href: "/admin/pilgrims", trend: "Registered" },
    { label: "Active Packages", tone: "packages" as const, value: overview?.activePackages || 0, icon: Package, href: "/admin/packages", trend: "Live now" },
    { label: "Total Agents", tone: "agents" as const, value: overview?.totalAgents || 0, icon: UserCheck, href: "/admin/agents", trend: "Approved" },
  ];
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
    <div className="space-y-5" data-testid="page-admin-overview">

      <header className="relative isolate overflow-hidden rounded-3xl bg-gradient-to-r from-[#1C1F66] to-[#2D3199] p-5 text-white sm:p-7">
        <img src="/admin-horizon.svg" alt="" className="pointer-events-none absolute bottom-0 right-0 -z-10 h-[72%] w-[78%] object-cover object-right [mask-image:linear-gradient(to_right,transparent,#000_62%)] sm:h-full sm:w-[62%] sm:max-w-[41.25rem] sm:[mask-image:linear-gradient(to_right,transparent,#000_32%)]" />
        <div aria-hidden className="absolute inset-0 -z-10 bg-gradient-to-b from-[#1C1F66] from-25% to-transparent to-50% sm:hidden" />
        <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-widest">
          <CalendarDays size={16} className="text-[#FFAC82]" aria-hidden />
          {new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" }).format(new Date())}
        </div>
        <h1 className="mt-2 max-w-[60%] text-2xl font-black leading-tight !text-white sm:text-3xl">Platform Overview</h1>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {allowedLinks.has("/admin/book-pilgrim") && (
            <Link href="/admin/book-pilgrim" className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-white px-4 text-sm font-bold text-[#1C1F66] shadow-sm hover:bg-indigo-50">
              <UserPlus size={18} aria-hidden />Register Pilgrim
            </Link>
          )}
          {allowedLinks.has("/admin/bookings") && (
            <Link href="/admin/bookings" className="hidden min-h-11 items-center gap-2 rounded-xl border border-white/40 bg-[#1C1F66]/70 px-4 text-sm font-semibold hover:bg-[#1C1F66] md:inline-flex">
              Bookings<ArrowRight size={16} aria-hidden />
            </Link>
          )}
          <a href="/Raudah_Travels_Staff_Training_Manual.pdf" target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-[#1C1F66]/80 px-3 text-xs font-semibold md:hidden">
            <BookOpen size={16} />Staff Training Manual
          </a>
        </div>
      </header>
      <OverviewNotifications items={queues} />
      {isError ? <div role="alert" className="rounded-xl bg-white p-4">Overview unavailable. <button onClick={() => void refetch()} className="font-bold text-[#2D3199]">Try again</button></div> : isLoading ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {stats.map(s => <Skeleton key={s.label} className="h-40 rounded-2xl" />)}
        </div>
      ) : <>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {stats.map(s => <StatCard key={s.label} {...s} href={allowedLinks.has(s.href) ? s.href : undefined} />)}
        </div>
      </>}
      <OtaOperationsSummary />
      <TravelUpdates operations />

      {!isLoading && !isError && <>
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
                    <stop offset="5%" stopColor="#6254EE" stopOpacity={0.36} />
                    <stop offset="95%" stopColor="#56BDFF" stopOpacity={0.04} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" />
                <XAxis dataKey="month" tick={{ fontSize: 11, fill: "#52627A" }} axisLine={false} tickLine={false} />
                <YAxis tickFormatter={fmtRev} width={72} tick={{ fontSize: 11, fill: "#52627A" }} axisLine={false} tickLine={false} />
                <Tooltip formatter={(v: number) => [`₦${v.toLocaleString()}`, "Revenue"]}
                  contentStyle={{ borderRadius: 12, border: "1px solid #DCE3F0", fontSize: 12 }} />
                <Area isAnimationActive={false} type="monotone" dataKey="revenue" stroke="#4941CA" strokeWidth={3} fill="url(#revGrad)" dot={{ r: 4, fill: "#4941CA", stroke: "#fff", strokeWidth: 2 }} />
              </AreaChart>
            </ResponsiveContainer>
          ) : (
            <div className="h-[220px] flex items-center justify-center text-[#52627A] text-sm">
              No revenue data yet
            </div>
          )}
        </div>

        {/* Pie chart */}
        <div className="bg-white rounded-2xl border border-[#DCE3F0] shadow-[0_2px_16px_rgba(45,49,153,0.06)] p-5">
          <p className="font-black text-[#0F172A] text-base mb-1">Package Split</p>
          <p className="text-[#64748B] text-xs mb-5">Hajj vs Umrah bookings</p>
          {bookingTypeData.some(entry => entry.value > 0) ? (
          <ResponsiveContainer width="100%" height={160}>
            <PieChart>
              <Pie isAnimationActive={false} data={bookingTypeData} cx="50%" cy="50%" innerRadius={45} outerRadius={72} dataKey="value" paddingAngle={3}>
                {bookingTypeData.map((entry, i) => <Cell key={i} fill={entry.color} />)}
              </Pie>
              <Tooltip contentStyle={{ borderRadius: 12, border: "1px solid #DCE3F0", fontSize: 12 }} />
            </PieChart>
          </ResponsiveContainer>
          ) : <div className="grid h-40 place-items-center text-sm text-[#52627A]">No package bookings yet</div>}
          <div className="space-y-2 mt-3">
            {bookingTypeData.map(d => (
              <div key={d.name} className="flex items-center justify-between text-sm">
                <div className="flex items-center gap-2">
                  <div className="w-3 h-3 rounded-full" style={{ background: d.color }} />
                  <span className="text-[#475569] font-medium">{d.name}</span>
                </div>
                <span className="font-bold text-[#0F172A]">{d.value} <span className="text-[#52627A] text-xs font-normal">({d.pct}%)</span></span>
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
            {loadingBookings ? <Skeleton className="m-4 h-20" /> : bookingsFailed || !Array.isArray(bookingsData?.bookings) ? (
              <div role="alert" className="p-5 text-sm text-[#52627A]">
                Couldn’t load recent bookings.{" "}
                <button type="button" className="min-h-11 font-bold text-[#2D3199]" onClick={() => void retryBookings()}>Try again</button>
              </div>
            ) : !bookingsData.bookings.length ? (
              <div className="flex flex-col items-center py-12 text-center">
                <div className="w-12 h-12 rounded-2xl bg-[#F0F2FF] flex items-center justify-center mb-3">
                  <Package className="w-5 h-5 text-[#2D3199]/40" />
                </div>
                <p className="text-[#52627A] text-sm">No bookings yet</p>
              </div>
            ) : bookingsData.bookings.map(b => {
              const name = ("fullName" in b && typeof b.fullName === "string" && b.fullName) || b.user?.fullName || "Pilgrim";
              return (
                <div key={b.id} className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5 hover:bg-[#F8F9FF] transition-colors">
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-[#EEF0FF] flex items-center justify-center font-black text-[#2D3199] text-sm shrink-0">
                      {name.charAt(0)}
                    </div>
                    <div>
                      <p className="font-semibold text-[#0F172A] text-sm [overflow-wrap:anywhere]">{name}</p>
                      <p className="text-[#52627A] text-xs truncate max-w-[140px]">{b.package?.name}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    <p className="font-bold text-[#0F172A] text-sm">₦{b.totalPrice.toLocaleString()}</p>
                    <span className={`text-[10px] px-2.5 py-1 rounded-full font-bold capitalize border ${statusStyle[b.status] || statusStyle.pending}`}>{b.status}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>)}

        {allowedLinks.has("/admin/payments") && (
        <div className="bg-white rounded-2xl border border-[#DCE3F0] shadow-[0_2px_16px_rgba(45,49,153,0.06)]">
          <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-[#F1F5F9]">
            <p className="font-black text-[#0F172A] text-base">Pending Payments</p>
            <Link href="/admin/payments?status=pending" className="text-[#2D3199] text-xs font-bold hover:underline flex items-center gap-1">
              Review all <ArrowUpRight className="w-3 h-3" />
            </Link>
          </div>
          <div className="divide-y divide-[#F8F9FF]">
            {loadingPayments ? <Skeleton className="m-4 h-20" /> : paymentsFailed || !Array.isArray(paymentsData?.payments) ? (
              <div role="alert" className="p-5 text-sm text-[#52627A]">
                Couldn’t load pending payments.{" "}
                <button type="button" className="min-h-11 font-bold text-[#2D3199]" onClick={() => void retryPayments()}>Try again</button>
              </div>
            ) : !paymentsData.payments.length && pendingCount !== 0 ? (
              <p className="p-5 text-sm text-[#52627A]">
                No preview available. <Link className="font-bold text-[#2D3199]" href="/admin/payments?status=pending">Check pending payments</Link>
              </p>
            ) : !paymentsData.payments.length ? (
              <div className="flex flex-col items-center py-12 text-center">
                <div className="w-12 h-12 rounded-2xl bg-emerald-50 flex items-center justify-center mb-3">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                </div>
                <p className="text-[#52627A] text-sm">All clear — no pending payments</p>
              </div>
            ) : paymentsData.payments.slice(0, 5).map(p => (
              <div key={p.id} className="flex items-center justify-between px-5 py-3.5 hover:bg-[#F8F9FF] transition-colors">
                <div>
                  <p className="font-bold text-[#0F172A] text-sm">₦{p.amount.toLocaleString()}</p>
                  <p className="text-[#52627A] text-xs capitalize">{p.method.replace("_", " ")} · {new Date(p.createdAt).toLocaleDateString()}</p>
                </div>
                <Link href="/admin/payments?status=pending"
                  className="text-xs font-bold px-3 py-1.5 rounded-lg bg-[#EEF0FF] text-[#2D3199] hover:bg-[#2D3199] hover:text-white transition-colors">
                  Review
                </Link>
              </div>
            ))}
          </div>
        </div>)}
      </div>
    </div>
  );
}
