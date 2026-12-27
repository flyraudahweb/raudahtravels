import { PortalShell } from "@/components/nusuk/PortalShell";
import { Switch, Route, useLocation, Redirect } from "wouter";
import { Link } from "wouter";
import { useUser, useClerk } from "@clerk/react";

import { AccountStatus } from "@/components/AccountGate";
import { basePath } from "@/App";
import AgentOverview from "./AgentOverview";
import AgentBookings from "./AgentBookings";
import AgentCommissions from "./AgentCommissions";
import AgentProfile from "./AgentProfile";
import AgentPackages from "./AgentPackages";
import AgentVisas from "./AgentVisas";
import AgentClients from "./AgentClients";
import AgentWallet from "./AgentWallet";
import DashboardSupport from "@/pages/dashboard/DashboardSupport";
import MyTravelTrips from "@/components/ota/MyTravelTrips";
import DashboardNotifications from "@/pages/dashboard/DashboardNotifications";
import {
  LayoutDashboard, BookOpen, TrendingUp, User, Map, MessageSquare,
  LogOut, Home, ShieldCheck, Users, Wallet, Bell,
} from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { type UserProfile, useGetAgentProfile, getGetAgentProfileQueryKey } from "@workspace/api-client-react";

import "./agent.css";

export default function AgentPortal({ profile }: { profile: UserProfile }) {
  const { user } = useUser();
  const { signOut } = useClerk();
  const { data: agentProfile, isError, isPending } = useGetAgentProfile({
    query: { queryKey: getGetAgentProfileQueryKey(), retry: 1, refetchOnWindowFocus: true },
  });

  const navItems = [
    { href: "/agent", label: "Overview", icon: LayoutDashboard, exact: true },
    { href: "/agent/clients", label: "My Clients", icon: Users },
    { href: "/agent/packages", label: "Packages", icon: Map },
    { href: "/agent/bookings", label: "Bookings", icon: BookOpen },
    { href: "/agent/my-trips", label: "My flights & hotels", icon: Map },
    { href: "/agent/notifications", label: "Notifications", icon: MessageSquare },
    { href: "/agent/visas", label: "Client Visas", icon: ShieldCheck },
    { href: "/agent/wallet", label: "Wallet", icon: Wallet },
    { href: "/agent/commissions", label: "Commissions", icon: TrendingUp },
    { href: "/agent/support", label: "Support", icon: MessageSquare },
    { href: "/agent/profile", label: "Agency Profile", icon: User },
  ];

  const [path] = useLocation();
  if (isPending) return <AccountStatus />;
  if (isError || !agentProfile || agentProfile.userId !== profile.id) return <AccountStatus problem="Your agency profile couldn’t be loaded. Please try again." />;

  // ── Block suspended/blocked agents with a notice ──────────────────────────
  const agentStatus = agentProfile.status;
  if (!["active", "suspended", "blocked"].includes(agentStatus)) {
    return <AccountStatus problem="Your agency needs approval before you can access this dashboard. Please contact support." />;
  }
  if (agentStatus === "suspended" || agentStatus === "blocked") {
    return (
      <div className="flex items-center justify-center min-h-screen bg-[#F8FAFC]">
        <div className="max-w-md w-full mx-4 bg-white rounded-3xl border border-[#E2E8F0] shadow-xl p-8 text-center">
          <div className={`w-16 h-16 rounded-2xl flex items-center justify-center mx-auto mb-4 ${agentStatus === "blocked" ? "bg-red-100" : "bg-amber-100"}`}>
            <ShieldCheck className={`w-8 h-8 ${agentStatus === "blocked" ? "text-red-600" : "text-amber-600"}`} />
          </div>
          <h2 className="text-xl font-black text-[#0F172A] mb-2">
            Account {agentStatus === "blocked" ? "Blocked" : "Suspended"}
          </h2>
          <p className="text-[#64748B] text-sm mb-6">
            {agentStatus === "blocked"
              ? "Your agent account has been blocked. You cannot access the agent portal at this time."
              : "Your agent account has been temporarily suspended. Please contact support for more information."}
          </p>
          <div className="flex flex-col gap-3">
            <a href="mailto:support@raudahtravels.com" className="px-6 py-3 bg-[#2D3199] hover:bg-[#25297F] text-white font-bold rounded-xl transition-colors text-sm">
              Contact Support
            </a>
            <button onClick={() => signOut({ redirectUrl: basePath || "/" })}
              className="px-6 py-3 bg-white border border-[#E2E8F0] hover:bg-[#F8FAFC] text-[#64748B] font-bold rounded-xl transition-colors text-sm">
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  const groups = [
    { title: "Workspace", items: navItems.slice(0, 5) },
    { title: "Operations", items: navItems.slice(5, 9) },
    { title: "Account", items: navItems.slice(9) },
  ];
  const current = navItems.find(item => path === item.href || (!item.exact && path.startsWith(item.href + "/")));
  return (
    <div className="agent-portal">
      <PortalShell title="Agent Portal" spotlight groups={groups} activeHref={current?.href ?? path}
        tabs={[{ ...navItems[0], label: "Home" }, { ...navItems[1], label: "Clients" }, navItems[7], navItems[3]]}
        actions={<div className="flex items-center text-[#1C1F66]">
          <Link href="/" aria-label="Main Site" className="grid min-h-11 min-w-11 place-items-center">
            <img src="/logo.png" className="w-14 lg:hidden" alt="Raudah" /><Home size={19} className="hidden lg:block"/>
          </Link>
          <Link href="/agent/notifications" aria-label="Notifications" className="grid size-11 place-items-center"><Bell size={19}/></Link>
          <Link href="/agent/profile" aria-label="Agency Profile" className="flex min-h-11 items-center gap-2 px-1">
            <Avatar className="size-8"><AvatarImage src={user?.imageUrl}/><AvatarFallback>{profile.fullName?.charAt(0) || "A"}</AvatarFallback></Avatar>
            <span className="hidden max-w-48 truncate text-sm sm:block"><strong>{agentProfile.businessName || profile.fullName}</strong><br/>{profile.email}</span>
          </Link>
          <button type="button" className="grid size-11 place-items-center" aria-label="Sign Out" onClick={() => signOut({ redirectUrl: basePath || "/" })}><LogOut size={19}/></button>
        </div>}>
        <div className="mx-auto max-w-7xl raudah-page-width">
          <Switch>
            <Route path="/agent" component={AgentOverview} />
            <Route path="/agent/clients">
              <AgentClients key={user?.id} />
            </Route>
            <Route path="/agent/packages" component={AgentPackages} />
            <Route path="/agent/bookings" component={AgentBookings} />
            <Route path="/agent/my-trips" component={MyTravelTrips} />
            <Route path="/agent/notifications" component={DashboardNotifications} />
            <Route path="/agent/visas" component={AgentVisas} />
            <Route path="/agent/wallet" component={AgentWallet} />
            <Route path="/agent/commissions" component={AgentCommissions} />
            <Route path="/agent/support" component={DashboardSupport} />
            <Route path="/agent/profile" component={AgentProfile} />
            <Route><Redirect to="/agent" replace /></Route>
          </Switch>
        </div>
      </PortalShell>
    </div>
  );
}
