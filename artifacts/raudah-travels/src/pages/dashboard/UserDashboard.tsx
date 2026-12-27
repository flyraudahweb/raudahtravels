import { Switch, Route, useLocation, Redirect } from "wouter";
import { Link } from "wouter";
import { useUser, useClerk } from "@clerk/react";

import { basePath } from "@/App";
import UserDashboardIndex from "./UserDashboardIndex";
import DashboardBookings from "./DashboardBookings";
import DashboardPayments from "./DashboardPayments";
import DashboardDocuments from "./DashboardDocuments";
import DashboardVisa from "./DashboardVisa";
import DashboardProfile from "./DashboardProfile";
import DashboardSupport from "./DashboardSupport";
import DashboardNotifications from "./DashboardNotifications";
import DashboardAmendments from "./DashboardAmendments";
import BookingWizard from "./BookingWizard";
import DashboardPayExisting from "./DashboardPayExisting";
import DashboardMyTrips from "./DashboardMyTrips";
import {
  LayoutDashboard, BookOpen, CreditCard, FileText, User, LogOut,
  Map, Bell, MessageSquare, Home, ShieldCheck, Pencil,
  IdCard, Plane,
} from "lucide-react";
import { PortalShell } from "@/components/nusuk/PortalShell";
import { PilgrimPass } from "./PilgrimJourney";
import "./pilgrim.css";
import { type UserProfile, useListNotifications, getListNotificationsQueryKey } from "@workspace/api-client-react";

const NAV_GROUPS: { label: string; items: { href: string; label: string; icon: typeof LayoutDashboard; exact?: boolean; badge?: boolean }[] }[] = [
  {
    label: "Main",
    items: [
      { href: "/dashboard", label: "Overview", icon: LayoutDashboard, exact: true },
      { href: "/dashboard/my-trips", label: "My Trips", icon: Plane },
      { href: "/flights", label: "Book Flights", icon: Plane },
      { href: "/hotels", label: "Book Hotels", icon: Map },
      { href: "/dashboard/bookings", label: "My Bookings", icon: BookOpen },
      { href: "/packages", label: "Browse Packages", icon: Map },
    ]
  },
  {
    label: "Finance & Travel",
    items: [
      { href: "/dashboard/payments", label: "Payments", icon: CreditCard },
      { href: "/dashboard/documents", label: "Documents", icon: FileText },
      { href: "/dashboard/card", label: "Pilgrim Card", icon: IdCard },
      { href: "/dashboard/visa", label: "Visa & Tickets", icon: ShieldCheck },
    ]
  },
  {
    label: "Account",
    items: [
      { href: "/dashboard/amendments", label: "Amendments", icon: Pencil },
      { href: "/dashboard/notifications", label: "Notifications", icon: Bell, badge: true },
      { href: "/dashboard/support", label: "Support", icon: MessageSquare },
      { href: "/dashboard/profile", label: "Profile", icon: User },
    ]
  },
];

const mobile = [
  { href: "/dashboard", label: "Home", icon: Home },
  { href: "/dashboard/bookings", label: "Bookings", icon: BookOpen },
  { href: "/dashboard/card", label: "Card", icon: IdCard },
  { href: "/dashboard/payments", label: "Pay", icon: CreditCard },
];

export default function UserDashboard({ profile }: { profile: UserProfile }) {
  const { user } = useUser();
  const { signOut } = useClerk();
  const { data: notifData } = useListNotifications({}, {
    query: { queryKey: getListNotificationsQueryKey({}), refetchInterval: 30000 },
  });

  const unreadCount = notifData?.unreadCount || 0;
  const displayName = profile?.fullName || user?.fullName || "Pilgrim";
  const [path] = useLocation();
  const groups = NAV_GROUPS.map(group => ({
    title: group.label,
    items: group.items.map(item => item.badge && unreadCount
      ? { ...item, label: item.label + " (" + unreadCount + ")" }
      : item),
  }));
  const activeHref = path.endsWith("/pay") ? "/dashboard/payments"
    : path.startsWith("/dashboard/book/") ? "/dashboard/bookings"
    : groups.flatMap(g => g.items).find(item =>
        path === item.href || (!item.exact && path.startsWith(item.href + "/")))?.href ?? path;

  return (
    <div className="pilgrim-portal">
      <PortalShell title="Pilgrim Portal" spotlight activeHref={activeHref} groups={groups}
        tabs={[mobile[0], mobile[1], mobile[2], mobile[3]]}
        actions={
          <div className="flex shrink-0 items-center gap-1 text-[#1C1F66]">
            <Link href="/" title="Back to website" aria-label="Back to website" className="grid min-h-11 min-w-11 place-items-center rounded-xl hover:bg-[#EEF0FF]"><img src="/logo.png" className="w-14 lg:hidden" alt="Raudah" /><Home className="hidden lg:block" size={19}/></Link>
            <Link href="/dashboard/notifications" className="relative grid size-11 place-items-center rounded-xl hover:bg-[#EEF0FF]" aria-label={`Notifications, ${unreadCount} unread`}>
              <Bell size={19} />
              {unreadCount > 0 && <span className="absolute right-0 top-0 min-w-4 rounded-full bg-[#C42D00] px-1 text-center text-[10px] font-bold text-white">{Math.min(99, unreadCount)}</span>}
            </Link>
            <Link href="/dashboard/profile" aria-label="My profile" className="flex min-h-11 items-center gap-2 px-1 font-bold">
              <span className="grid size-8 place-items-center rounded-full bg-[#EEF0FF] text-xs">{displayName.trim().split(/\s+/).slice(0,2).map(n => n[0]).join("").toUpperCase() || <User size={16}/>}</span>
              <span className="hidden max-w-44 truncate sm:block">{displayName}</span>
            </Link>
            <button type="button" aria-label="Sign Out" title="Sign Out" data-testid="button-sign-out"
              className="grid size-11 place-items-center rounded-xl hover:bg-[#FFF2ED] hover:text-[#C42D00]"
              onClick={() => signOut({ redirectUrl: basePath || "/" })}><LogOut size={18}/></button>
          </div>
        }>
        <div className="mx-auto max-w-7xl raudah-page-width">
          <Switch>
            <Route path="/dashboard" component={UserDashboardIndex} />
            <Route path="/dashboard/my-trips" component={DashboardMyTrips} />
            <Route path="/dashboard/bookings" component={DashboardBookings} />
            <Route path="/dashboard/packages"><Redirect to="/packages" replace /></Route>
            <Route path="/dashboard/payments" component={DashboardPayments} />
            <Route path="/dashboard/documents" component={DashboardDocuments} />
            <Route path="/dashboard/card"><PilgrimPass /></Route>
            <Route path="/dashboard/card/:id">{params => <PilgrimPass bookingId={params.id} />}</Route>
            <Route path="/dashboard/visa" component={DashboardVisa} />
            <Route path="/dashboard/profile" component={DashboardProfile} />
            <Route path="/dashboard/notifications" component={DashboardNotifications} />
            <Route path="/dashboard/support" component={DashboardSupport} />
            <Route path="/dashboard/amendments" component={DashboardAmendments} />
            <Route path="/dashboard/bookings/:id/pay" component={DashboardPayExisting} />
            <Route path="/dashboard/bookings/:id" component={DashboardBookings} />
            <Route path="/dashboard/book/:id" component={BookingWizard} />
            <Route><Redirect to="/dashboard" replace /></Route>
          </Switch>
        </div>
      </PortalShell>
    </div>
  );
}
