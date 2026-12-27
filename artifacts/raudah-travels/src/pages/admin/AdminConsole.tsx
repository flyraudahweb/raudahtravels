import { OperationsShortcut } from "@/components/admin/OperationsShortcut";
import "./adminRecords.css";
import { lazy, Suspense, useEffect } from "react";
import { deskDraft } from "@/lib/deskDraft";
import { Redirect, Switch, Route, useRoute, useLocation } from "wouter";
import { Link } from "wouter";
import { useUser, useClerk } from "@clerk/react";

import { AccountStatus } from "@/components/AccountGate";
import { basePath } from "@/App";
import { type UserProfile, useGetMyPermissions, getGetMyPermissionsQueryKey } from "@workspace/api-client-react";
import { useState, createContext, useContext, useMemo } from "react";
import { useDocumentLibraryAccess } from "./documentLibraryAccess";
import { useEhajjAccess } from "@/lib/ehajj";
import {
  LayoutDashboard, Package, CreditCard, Users, BookOpen, UserCheck,
  TrendingUp, MessageSquare, UserCog, LogOut, Home, ChevronRight,
  Building2, History, Pencil, ShieldCheck, Barcode, MessageCircle,
  FormInput, Settings, Bot, UserPlus, ChevronDown, ChevronUp,
  PanelLeftClose, PanelLeftOpen, LayoutGrid, X, FileImage, Inbox,
  HardDrive, UsersRound, Code2, Banknote, BedDouble,
} from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";

const AdminOverview = lazy(() => import("./AdminOverview"));
const AdminPackages = lazy(() => import("./AdminPackages"));
const AdminPayments = lazy(() => import("./AdminPayments"));
const AdminPilgrims = lazy(() => import("./AdminPilgrims"));
const AdminGroundStaff = lazy(() => import("./AdminGroundStaff"));
const AdminBookings = lazy(() => import("./AdminBookings"));
const AdminAgents = lazy(() => import("./AdminAgents"));
const AdminCommissionPayments = lazy(() => import("./AdminCommissionPayments"));
const AdminAnalytics = lazy(() => import("./AdminAnalytics"));
const AdminSupport = lazy(() => import("./AdminSupport"));
const AdminStaff = lazy(() => import("./AdminStaff"));
const AdminBankAccounts = lazy(() => import("./AdminBankAccounts"));
const AdminActivity = lazy(() => import("./AdminActivity"));
const AdminAmendments = lazy(() => import("./AdminAmendments"));
const AdminAiRegistrations = lazy(() => import("./AdminAiRegistrations"));
const AdminVisaManagement = lazy(() => import("./AdminVisaManagement"));
const AdminIdTags = lazy(() => import("./AdminIdTags"));
const AdminTeamChat = lazy(() => import("./AdminTeamChat"));
const AdminBookingForm = lazy(() => import("./AdminBookingForm"));
const AdminSettings = lazy(() => import("./AdminSettings"));
const AdminEnquiries = lazy(() => import("./AdminEnquiries"));
const AdminAiAssistant = lazy(() => import("./AdminAiAssistant"));
const AdminBookPilgrim = lazy(() => import("./AdminBookPilgrim"));
const AdminPassports = lazy(() => import("./AdminPassports"));
const AdminBackup = lazy(() => import("./AdminBackup"));
const AdminUsers = lazy(() => import("./AdminUsers"));
const AdminOta = lazy(() => import("./AdminOta"));
const AdminDocumentLibrary = lazy(() => import("./AdminDocumentLibrary"));
const AdminOtaFollowups = lazy(() => import("./AdminOtaFollowups"));
const AdminOtaReservations = lazy(() => import("./AdminOtaReservations"));
const AdminOtaApi = lazy(() => import("./AdminOtaApi"));
const AdminEhajj = lazy(() => import("./AdminEhajj"));

/* ── Sidebar collapse context ─────────────────────────────────────────────── */

const SidebarCtx = createContext(false);
const useSidebar = () => useContext(SidebarCtx);

function getInitialCollapsed() {
  try { return localStorage.getItem("admin-sidebar-collapsed") === "true"; } catch { return false; }
}

/* ── Nav data ─────────────────────────────────────────────────────────────── */

interface NavGroupDef {
  label: string;
  items: { href: string; label: string; icon: typeof LayoutDashboard; exact?: boolean }[];
}

const ALL_NAV_GROUPS: (NavGroupDef & { permKey?: string })[] = [
  {
    label: "Main",
    items: [
      { href: "/admin",           label: "Overview",     icon: LayoutDashboard, exact: true, permKey: "overview" },
      { href: "/admin/analytics", label: "Analytics",    icon: TrendingUp,                   permKey: "analytics" },
      { href: "/admin/ai",        label: "AI Assistant", icon: Bot,                          permKey: "analytics" },
    ] as any[],
  },
  {
    label: "Operations",
    items: [
      { href: "/admin/packages",     label: "Packages",         icon: Package,  permKey: "packages" },
      { href: "/admin/bookings",     label: "Bookings",         icon: BookOpen, permKey: "bookings" },
      { href: "/admin/payments",     label: "Payments",         icon: CreditCard, permKey: "payments" },
      { href: "/admin/pilgrims",     label: "Pilgrims",         icon: Users,    permKey: "pilgrims" },
      { href: "/admin/ground-staff", label: "Ground Staff",     icon: BedDouble, permKey: "ground_staff" },
      { href: "/admin/book-pilgrim", label: "Register Pilgrim", icon: UserPlus, permKey: "register_pilgrim" },
    ] as any[],
  },
  {
    label: "Pilgrims & Travel",
    items: [
      { href: "/admin/id-tags",         label: "ID Tags",         icon: Barcode,     permKey: "id_tags" },
      { href: "/admin/passports",       label: "Passports",       icon: FileImage,   permKey: "passports" },
      { href: "/admin/visa-management", label: "Visa Management", icon: ShieldCheck, permKey: "visa_management" },
      { href: "/admin/amendments",      label: "Amendments",      icon: Pencil,       permKey: "amendments" },
      { href: "/admin/ai-registrations", label: "WhatsApp & Telegram", icon: MessageCircle, permKey: "ai_registrations" },
    ] as any[],
  },
  {
    label: "Agents & Finance",
    items: [
      { href: "/admin/agents",              label: "Agents",              icon: UserCheck, permKey: "agents" },
      { href: "/admin/commission-payments", label: "Commission Payments", icon: Banknote,  permKeys: ["commission_view", "commission_payments", "commission_approve", "bookings", "agents"] },
      { href: "/admin/bank-accounts",       label: "Bank Accounts",       icon: Building2, permKey: "bank_accounts" },
    ] as any[],
  },
  {
    label: "System",
    items: [
      { href: "/admin/users",        label: "User Accounts",  icon: UsersRound,    permKey: "staff_management" },
      { href: "/admin/support",      label: "Support",        icon: MessageSquare, permKey: "support_tickets" },
      { href: "/admin/enquiries",    label: "Enquiries",      icon: Inbox,         permKey: "support_tickets" },
      { href: "/admin/chat",         label: "Team Chat",      icon: MessageCircle, permKey: "team_chat" },
      { href: "/admin/staff",        label: "Staff",          icon: UserCog,       permKey: "staff_management" },
      { href: "/admin/activity",     label: "Activity Log",   icon: History,       permKey: "activity_log" },
      { href: "/admin/booking-form", label: "Booking Form",   icon: FormInput,     permKey: "booking_form" },
      { href: "/admin/backup",       label: "Backup",         icon: HardDrive,     permKey: "settings", superAdminOnly: true },
      { href: "/admin/settings",     label: "Settings",       icon: Settings,      permKey: "settings" },
    ] as any[],
  },
];

/* ── Sub-components ───────────────────────────────────────────────────────── */

const sectionColors: Record<string, { sidebar: string; menu: string }> = {
  Main: { sidebar: "text-[#C5BFFF]", menu: "bg-[#EAE9FF] text-[#4436B4]" },
  Operations: { sidebar: "text-[#8BE3FF]", menu: "bg-[#E1F5FF] text-[#016694]" },
  "Pilgrims & Travel": { sidebar: "text-[#FFB995]", menu: "bg-[#FFEADF] text-[#AD3C0C]" },
  "Agents & Finance": { sidebar: "text-[#8AF1E6]", menu: "bg-[#DFF7F5] text-[#036B67]" },
  System: { sidebar: "text-[#F0B6FF]", menu: "bg-[#F7E6FF] text-[#8333A7]" },
};

function NavItem({ href, label, icon: Icon, exact, section }: {
  section: string;
  href: string; label: string; icon: typeof LayoutDashboard; exact?: boolean;
}) {
  const [isExact] = useRoute(href);
  const [isNested] = useRoute(`${href}/:rest*`);
  const isActive = exact ? isExact : (isExact || isNested);
  const collapsed = useSidebar();

  return (
    <Link
      href={href}
      aria-current={isActive ? "page" : undefined}
      aria-label={label}
      title={collapsed ? label : undefined}
      className={`group relative flex items-center gap-3 rounded-xl transition-all duration-200 text-sm font-medium
        ${collapsed ? "justify-center px-0 py-2.5 mx-1" : "px-4 py-2.5"}
        ${isActive
          ? "bg-white text-[#2D3199] shadow-[0_2px_12px_rgba(255,255,255,0.15)]"
          : "text-white/90 hover:bg-white/10 hover:text-white"
        }`}
    >
      {isActive && !collapsed && (
        <span className="absolute left-0 top-1/2 -translate-y-1/2 w-1 h-5 bg-[#FF3B00] rounded-r-full" />
      )}
      {isActive && collapsed && (
        <span className="absolute -left-1 top-1/2 -translate-y-1/2 w-1 h-5 bg-[#FF3B00] rounded-r-full" />
      )}
      <Icon className={`size-[17px] shrink-0 ${isActive ? "text-[#2D3199]" : sectionColors[section]?.sidebar ?? "text-white/80"}`} />
      {!collapsed && <span className="flex-1 truncate">{label}</span>}
      {!collapsed && isActive && <ChevronRight className="w-3 h-3 text-[#2D3199]/50 shrink-0" />}
    </Link>
  );
}

function NavGroup({ group }: { group: NavGroupDef }) {
  const [sectionCollapsed, setSectionCollapsed] = useState(false);
  const collapsed = useSidebar();

  return (
    <div>
      {!collapsed ? (
        <button
          aria-expanded={!sectionCollapsed}
          onClick={() => setSectionCollapsed(c => !c)}
          className="w-full flex items-center justify-between px-4 mb-1 group"
        >
          <p className="text-[10px] font-bold text-white/75 uppercase tracking-[0.18em]">{group.label}</p>
          {sectionCollapsed
            ? <ChevronDown className="w-3 h-3 text-white/70 group-hover:text-white" />
            : <ChevronUp className="w-3 h-3 text-white/70 group-hover:text-white" />}
        </button>
      ) : (
        <div className="flex justify-center mb-1 mt-1">
          <div className="w-6 h-px bg-white/10" />
        </div>
      )}

      {!sectionCollapsed && (
        <div className={`space-y-0.5 ${collapsed ? "flex flex-col items-center" : ""}`}>
          {group.items.map(item => <NavItem key={item.href} section={group.label} {...item} />)}
        </div>
      )}
    </div>
  );
}

const MOBILE_NAV = [
  { href: "/admin",          label: "Home",     icon: LayoutDashboard, exact: true },
  { href: "/admin/bookings", label: "Bookings", icon: BookOpen },
  { href: "/admin/payments", label: "Payments", icon: CreditCard },
  { href: "/admin/pilgrims", label: "Pilgrims", icon: Users },
];

function MobileNavItem({ href, label, icon: Icon, exact }: {
  href: string; label: string; icon: typeof LayoutDashboard; exact?: boolean;
}) {
  const [isExact] = useRoute(href);
  const [isNested] = useRoute(`${href}/:rest*`);
  const isActive = exact ? isExact : (isExact || isNested);

  return (
    <Link href={href} aria-current={isActive ? "page" : undefined} className="flex-1 flex flex-col items-center justify-center gap-1 py-2">
      <div className={`w-12 h-7 rounded-full flex items-center justify-center transition-all duration-200 ${
        isActive ? "bg-gradient-to-r from-[#2D3199] to-[#5549CE] shadow-sm" : ""
      }`}>
        <Icon className={`w-[18px] h-[18px] transition-colors ${isActive ? "text-white" : "text-[#52627A]"}`} />
      </div>
      <span className={`text-[10px] font-bold transition-colors ${isActive ? "text-[#2D3199]" : "text-[#52627A]"}`}>
        {label}
      </span>
    </Link>
  );
}

function AdminMoreSheet({ open, onClose, navGroups, mobileNav, signOut }: { open: boolean; onClose: () => void; navGroups: NavGroupDef[]; mobileNav: typeof MOBILE_NAV; signOut: (opts?: any) => void }) {
  return (
    <Sheet open={open} onOpenChange={v => !v && onClose()}>
      <SheetContent side="bottom" className="rounded-t-3xl p-0 border-0" style={{ maxHeight: "80dvh" }}>
        <div className="flex flex-col overflow-hidden rounded-t-3xl" style={{ maxHeight: "80dvh" }}>
          <div className="flex items-center justify-between px-5 pt-5 pb-3 border-b border-[#F1F5F9] shrink-0">
            <div>
              <p className="text-[10px] font-black text-[#52627A] uppercase tracking-widest mb-0.5">Workspace</p>
              <SheetTitle className="text-base font-black text-[#0F172A]">All Sections</SheetTitle>
            </div>
          </div>
          <div className="overflow-y-auto px-4 py-4 pb-[calc(2rem+var(--raudah-safe-bottom))] space-y-5">
            {navGroups.map(group => {
              const items = group.items.filter(item => !mobileNav.find(n => n.href === item.href));
              if (items.length === 0) return null;
              return (
                <div key={group.label}>
                  <p className="text-[10px] font-black text-[#52627A] uppercase tracking-[0.18em] mb-2 px-1">{group.label}</p>
                  <div className="space-y-0.5">
                    {items.map(item => {
                      const Icon = item.icon;
                      return (
                        <Link key={item.href} href={item.href} onClick={onClose}
                          className="flex items-center gap-3 px-3 py-3 rounded-2xl hover:bg-[#F8FAFF] active:bg-[#EEF0FF] transition-colors group">
                          <div className={`flex size-10 shrink-0 items-center justify-center rounded-xl transition-colors group-hover:bg-[#2D3199] ${sectionColors[group.label]?.menu ?? "bg-[#EEF0FF] text-[#2D3199]"}`}>
                            <Icon className="w-[18px] h-[18px] group-hover:text-white transition-colors" />
                          </div>
                          <span className="font-semibold text-[#334155] text-sm flex-1 group-hover:text-[#2D3199]">{item.label}</span>
                          <ChevronRight className="w-4 h-4 text-[#CBD5E1] shrink-0" />
                        </Link>
                      );
                    })}
                  </div>
                </div>
              );
            })}
            <div className="border-t border-[#F1F5F9] pt-5">
              <button
                onClick={() => { signOut({ redirectUrl: basePath || "/" }); onClose(); }}
                className="w-full flex items-center gap-3 px-3 py-3 rounded-2xl hover:bg-red-50 active:bg-red-100 transition-colors group">
                <div className="w-10 h-10 rounded-xl bg-red-100 flex items-center justify-center shrink-0 group-hover:bg-red-200 transition-colors">
                  <LogOut className="w-[18px] h-[18px] text-red-600" />
                </div>
                <span className="font-semibold text-red-600 text-sm flex-1">Sign Out</span>
              </button>
            </div>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

/* ── Main layout ──────────────────────────────────────────────────────────── */

export default function AdminConsole({ profile }: { profile: UserProfile }) {
  useEffect(() => () => deskDraft.clear(), [profile.id]);
  const { user } = useUser();
  const { signOut } = useClerk();
  const [location, setLocation] = useLocation();
  const isStaffOnly = profile?.role === "staff";

  const { data: myPerms, isPending: loadingPermissions, isError: permissionsError } = useGetMyPermissions({
    query: { queryKey: [...getGetMyPermissionsQueryKey(), user?.id], enabled: isStaffOnly, refetchOnWindowFocus: true },
  });
  const ehajjAccess = useEhajjAccess(user?.id, profile?.role === "admin" || isStaffOnly);
  const showEhajj = profile?.role === "super_admin" || (ehajjAccess.isSuccess && ehajjAccess.data.allowed);
  const documentAccess = useDocumentLibraryAccess();
  const showDocuments = profile?.role === "super_admin" || !!documentAccess.data?.departments.length;

  const NAV_GROUPS: NavGroupDef[] = useMemo(() => {
    const groups = ALL_NAV_GROUPS.map(group => {
      let items = (group.items as any[]).filter(item => !item.superAdminOnly || profile?.role === "super_admin");
      if (showDocuments && group.label === "Operations") {
        items = [...items, { href: "/admin/document-library", label: "Document Library", icon: BookOpen }];
      }
      return { ...group, items };
    });
    if (showEhajj) groups.push({ label: "Pilgrim integrations", items: [{ href: "/admin/ehajj", label: "EHajj", icon: BookOpen }] });
    const followups = { href: "/admin/ota-follow-ups", label: "Checkout Follow-up", icon: Inbox, permKey: "ota_followups" };
    const reservations = { href: "/admin/ota-reservations", label: "Reservations Desk", icon: BookOpen, permKey: "ota_reservations" };
    if (profile?.role === "super_admin") return [...groups, { label: "Travel Distribution", items: [{ href: "/admin/ota", label: "Online Travel Agency", icon: Building2 }, reservations, followups, {href:"/admin/ota-api",label:"OTA API & Mobile",icon:Code2}] }];
    if (!isStaffOnly) return groups;
    const allowed = new Set(myPerms?.permissions || []);
    // If the staff member has any support specialties, they must be able to see the Support page
    if ((myPerms?.specialties || []).length > 0) allowed.add("support_tickets");
    return [...groups, { label: "Travel Distribution", items: [reservations, followups] }]
      .map(group => ({
        ...group,
        items: (group.items as any[]).filter((item: any) => {
          if (Array.isArray(item.permKeys)) return item.permKeys.some((k: string) => allowed.has(k));
          return !item.permKey || allowed.has(item.permKey);
        }),
      }))
      .filter(group => group.items.length > 0);
  }, [isStaffOnly, profile?.role, myPerms?.permissions, myPerms?.specialties, showEhajj, showDocuments]);

  const [collapsed, setCollapsed] = useState(getInitialCollapsed);
  const [moreOpen, setMoreOpen] = useState(false);

  const toggleCollapsed = () => {
    setCollapsed(c => {
      const next = !c;
      try { localStorage.setItem("admin-sidebar-collapsed", String(next)); } catch {}
      return next;
    });
  };

  const sidebarW = collapsed ? "w-16" : "w-60";
  const mainMl   = collapsed ? "md:ml-16" : "md:ml-60";

  if (isStaffOnly && loadingPermissions) return <AccountStatus />;
  if (isStaffOnly && (permissionsError || !myPerms)) return <AccountStatus problem="We couldn’t load your staff permissions. Please try again." />;

  const allowedLinks = new Set(NAV_GROUPS.flatMap(group => group.items.map(item => item.href)));
  const mobileNav = isStaffOnly
    ? [{ href: "/admin/ground-staff", label: "Ground Staff", icon: BedDouble }, ...MOBILE_NAV,
        { href: "/admin/book-pilgrim", label: "Register", icon: UserPlus },
        { href: "/admin/visa-management", label: "Visas", icon: ShieldCheck },
        { href: "/admin/ai-registrations", label: "Channels", icon: MessageCircle },
        { href: "/admin/support", label: "Support", icon: MessageSquare }]
        .filter(item => allowedLinks.has(item.href)).slice(0, 4)
    : MOBILE_NAV;
  const currentPage = location.replace(/\/+$/, "");
  if (isStaffOnly && currentPage === "/admin" && !allowedLinks.has("/admin")) {
    const firstPage = allowedLinks.has("/admin/ground-staff") ? "/admin/ground-staff"
      : Array.from(allowedLinks).find(path => path !== "/admin/ehajj");
    if (firstPage) return <Redirect to={firstPage} replace />;
  }

  if (currentPage === "/admin/ehajj") {
    return (
      <Suspense fallback={<div role="status" className="flex min-h-[100dvh] items-center justify-center bg-[#F6F8FE] text-[#2D3199]">Loading EHajj workspace…</div>}>
        <AdminEhajj onExit={() => setLocation("/admin", { replace: true })} />
      </Suspense>
    );
  }
  // Document Library checks its own department grants. For console pages use
  // the same assignment for direct links as for the sidebar and mobile tabs.
  const section = NAV_GROUPS.find(group => group.items.some(item => item.href === currentPage));
  const pageLabel = section?.items.find(item => item.href === currentPage)?.label;
  const unassigned = isStaffOnly && currentPage !== "/admin/document-library" && !allowedLinks.has(currentPage);

  return (
    <SidebarCtx.Provider value={collapsed}>
      <div className="flex min-h-screen bg-[#F6F8FE]">

        {/* ── Mobile top header ── */}
        <header className="raudah-safe-header md:hidden fixed top-0 left-0 right-0 h-14 z-30 flex items-center justify-between px-4 print:hidden"
          style={{ background: "linear-gradient(135deg, #12145C 0%, #1E2270 100%)" }}>
          <Link href="/" className="flex items-center gap-2.5">
            <img src="/logo.png" alt="Raudah" className="h-7 w-auto object-contain" style={{ filter: "brightness(0) invert(1)" }} />

          </Link>
          <div className="flex items-center gap-2">
            <span className="text-[10px] bg-[#FF3B00]/20 text-[#FFB693] px-2 py-0.5 rounded-full font-bold capitalize">
              {profile?.role?.replace(/_/g, " ")}
            </span>
            <Avatar className="h-8 w-8 ring-2 ring-white/20">
              <AvatarImage src={user?.imageUrl} />
              <AvatarFallback className="bg-[#FF3B00] text-white font-black text-xs">
                {profile?.fullName?.charAt(0) || user?.firstName?.charAt(0) || "A"}
              </AvatarFallback>
            </Avatar>
          </div>
        </header>

        {/* ── Sidebar ── */}
        <aside
          className={`hidden md:flex print:!hidden flex-shrink-0 flex-col fixed top-0 left-0 bottom-0 z-30 transition-[width] duration-300 ease-in-out ${sidebarW}`}
          style={{ background: "linear-gradient(180deg, #12145C 0%, #1C1F66 40%, #1E2270 100%)" }}
        >
          <div className="absolute top-0 left-0 right-0 h-48 pointer-events-none"
            style={{ background: "radial-gradient(ellipse at 50% 0%, rgba(45,49,153,0.6) 0%, transparent 70%)" }} />

          {/* Logo + collapse toggle */}
          <div className={`relative flex items-center border-b border-white/8 ${collapsed ? "justify-center px-0 pt-5 pb-4" : "justify-between px-5 pt-6 pb-4"}`}>
            {!collapsed && (
              <Link href="/" className="flex items-center gap-2 min-w-0">
                <img src="/logo.png" alt="Raudah" className="h-8 w-auto object-contain shrink-0" style={{ filter: "brightness(0) invert(1)" }} />
                <span className="text-white/80 text-[10px] uppercase tracking-[0.15em] font-semibold whitespace-nowrap">{isStaffOnly ? "Staff" : "Admin"}</span>
              </Link>
            )}

            {/* Toggle button */}
            <button
              aria-expanded={!collapsed}
              onClick={toggleCollapsed}
              title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
              className={`relative flex items-center justify-center rounded-xl transition-all duration-200
                text-white/80 hover:text-white hover:bg-white/10 w-8 h-8 shrink-0
                ${collapsed ? "" : "ml-2"}`}
            >
              {collapsed
                ? <PanelLeftOpen  className="w-4 h-4" />
                : <PanelLeftClose className="w-4 h-4" />
              }
            </button>
          </div>

          {/* User card — full when expanded, avatar-only when collapsed */}
          {!collapsed ? (
            <div className="relative mx-4 mt-4 mb-3 p-3 rounded-2xl border border-white/10"
              style={{ background: "rgba(255,255,255,0.06)" }}>
              <div className="flex items-center gap-3">
                <Avatar className="h-9 w-9 ring-2 ring-white/20 shrink-0">
                  <AvatarImage src={user?.imageUrl} />
                  <AvatarFallback className="bg-[#FF3B00] text-white font-black text-sm">
                    {profile?.fullName?.charAt(0) || user?.firstName?.charAt(0) || "A"}
                  </AvatarFallback>
                </Avatar>
                <div className="flex-1 min-w-0">
                  <p className="font-bold text-white text-xs truncate">{profile?.fullName || user?.fullName}</p>
                  <span className="text-[9px] bg-[#FF3B00]/20 text-[#FFB693] px-1.5 py-0.5 rounded-full font-bold capitalize tracking-wide">
                    {profile?.role?.replace(/_/g, " ")}
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex justify-center mt-4 mb-3">
              <Avatar className="h-9 w-9 ring-2 ring-white/20" title={profile?.fullName || user?.fullName || ""}>
                <AvatarImage src={user?.imageUrl} />
                <AvatarFallback className="bg-[#FF3B00] text-white font-black text-sm">
                  {profile?.fullName?.charAt(0) || user?.firstName?.charAt(0) || "A"}
                </AvatarFallback>
              </Avatar>
            </div>
          )}

          {/* Nav with styled scrollbar */}
          <nav className="admin-sidebar-nav relative flex-1 overflow-y-auto px-3 pb-4 space-y-4">
            {(NAV_GROUPS as NavGroupDef[]).map(group => (
              <NavGroup key={group.label} group={group} />
            ))}
          </nav>

          {/* Bottom actions */}
          <div className={`relative pb-5 pt-3 border-t border-white/8 space-y-0.5 ${collapsed ? "px-1" : "px-3"}`}>
            {!collapsed ? (
              <>
                <Link href="/"
                  className="flex items-center gap-3 px-4 py-2.5 rounded-xl text-sm text-white/75 hover:bg-white/8 hover:text-white transition-all font-medium">
                  <Home className="w-4 h-4 shrink-0" /> Main Website
                </Link>
                <button
                  onClick={() => signOut({ redirectUrl: basePath || "/" })}
                  data-testid="button-admin-signout"
                  className="w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-sm text-white/75 hover:bg-[#FF3B00]/15 hover:text-[#FF3B00] transition-all font-medium group">
                  <LogOut className="w-4 h-4 shrink-0 group-hover:text-[#FF3B00]" /> Sign Out
                </button>
              </>
            ) : (
              <>
                <Link href="/" title="Main Website"
                  className="flex justify-center items-center py-2.5 rounded-xl text-white/75 hover:bg-white/8 hover:text-white transition-all">
                  <Home className="w-4 h-4" />
                </Link>
                <button
                  onClick={() => signOut({ redirectUrl: basePath || "/" })}
                  title="Sign Out"
                  data-testid="button-admin-signout"
                  className="w-full flex justify-center items-center py-2.5 rounded-xl text-white/75 hover:bg-[#FF3B00]/15 hover:text-[#FF3B00] transition-all group">
                  <LogOut className="w-4 h-4" />
                </button>
              </>
            )}
          </div>
        </aside>

        {/* ── Content ── */}
        <main className={`flex-1 ${(currentPage === "/admin/ota-api" || currentPage === "/admin/settings") ? "overflow-visible min-w-0" : "overflow-auto"} raudah-safe-main pb-24 md:pb-0 pt-14 md:pt-0 print:!ml-0 min-h-screen transition-[margin] duration-300 ease-in-out ${mainMl}`}>
          {pageLabel && <header className="hidden border-b border-[#DCE3F0] bg-white md:block print:!hidden">
            <div className="mx-auto flex min-h-16 max-w-6xl items-center justify-between gap-3 px-8 text-sm">
              <div className="flex items-center gap-2 font-semibold text-slate-600">
                {section?.label}<ChevronRight size={16} aria-hidden /><strong className="text-[#1C1F66]">{pageLabel}</strong>
              </div>
              <div className="flex items-center gap-3 font-semibold text-[#2D3199]">
                {NAV_GROUPS.flatMap(group => group.items).filter(item =>
                  item.href !== currentPage && ["/admin/payments", "/admin/visa-management", "/admin/ai-registrations", "/admin/support"].includes(item.href)
                ).map(({ href, label, icon: Icon }) => (
                  <OperationsShortcut key={href} href={href} label={label} icon={Icon} accountId={profile.id}
                    // Specialty access enables navigation, but only the full grant returns a department total.
                    canCount={href !== "/admin/support" || !isStaffOnly || !!myPerms?.permissions?.includes("support_tickets")} />
                ))}
                <a href="/Raudah_Travels_Staff_Training_Manual.pdf" target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-[#EEF0FF] px-4 text-xs">
                  <BookOpen size={16} />Staff Training Manual
                </a>
              </div>
            </div>
          </header>}
          <div className="max-w-6xl mx-auto px-4 md:px-8 py-5 md:py-7">
            {unassigned ? (
              <p className="rounded-xl bg-white p-5 text-sm text-slate-700">
                {currentPage === "/admin" ? "Choose an assigned page from the menu." : "Ask an administrator for access to this page."}
              </p>
            ) : <Suspense fallback={<p role="status" className="py-8 text-center text-[#2D3199]">Loading page…</p>}>
            <Switch>
              <Route path="/admin/ota" component={AdminOta} />
              <Route path="/admin/document-library" component={AdminDocumentLibrary} />
              <Route path="/admin/ota-follow-ups" component={AdminOtaFollowups} />
              <Route path="/admin/ota-reservations" component={AdminOtaReservations} />
              <Route path="/admin/ota-api" component={AdminOtaApi} />
              <Route path="/admin"              ><AdminOverview allowedLinks={allowedLinks} /></Route>
              <Route path="/admin/ground-staff" component={AdminGroundStaff} />
              <Route path="/admin/packages"     component={AdminPackages} />
              <Route path="/admin/bookings"     component={AdminBookings} />
              <Route path="/admin/payments"     component={AdminPayments} />
              <Route path="/admin/pilgrims"     component={AdminPilgrims} />
              <Route path="/admin/agents"              component={AdminAgents} />
              <Route path="/admin/commission-payments" component={AdminCommissionPayments} />
              <Route path="/admin/analytics"           component={AdminAnalytics} />
              <Route path="/admin/support"      component={AdminSupport} />
              <Route path="/admin/enquiries"    component={AdminEnquiries} />
              <Route path="/admin/staff"        component={AdminStaff} />
              <Route path="/admin/bank-accounts"component={AdminBankAccounts} />
              <Route path="/admin/activity"     component={AdminActivity} />
              <Route path="/admin/amendments"   component={AdminAmendments} />
              <Route path="/admin/ai-registrations" component={AdminAiRegistrations} />
              <Route path="/admin/visa-management" component={AdminVisaManagement} />
              <Route path="/admin/id-tags"      component={AdminIdTags} />
              <Route path="/admin/chat"         component={AdminTeamChat} />
              <Route path="/admin/booking-form" component={AdminBookingForm} />
              <Route path="/admin/settings"     component={AdminSettings} />
              <Route path="/admin/ai"           component={AdminAiAssistant} />
              <Route path="/admin/book-pilgrim">
                <AdminBookPilgrim key={profile.id} staffId={profile.id} canApproveCommission={!isStaffOnly || !!myPerms?.permissions?.includes("commission_approve")} canTakePayment={!isStaffOnly || !!myPerms?.permissions?.includes("payments")} />
              </Route>
              <Route path="/admin/passports"    component={AdminPassports} />
              <Route path="/admin/users"        component={AdminUsers} />
              <Route path="/admin/backup">
                {profile?.role === "super_admin" ? <AdminBackup /> : <Redirect to="/admin" replace />}
              </Route>
              <Route><Redirect to="/admin" replace /></Route>
            </Switch>
            </Suspense>}
          </div>
        </main>

        {/* Mobile bottom nav */}
        <nav className="raudah-safe-tabs md:hidden fixed bottom-0 left-0 right-0 z-40 print:hidden">
          <div className="bg-white/95 backdrop-blur-xl border-t border-[#E2E8F0] shadow-[0_-8px_32px_rgba(45,49,153,0.10)]">
            <div className="flex items-stretch h-16">
              {mobileNav.map(item => <MobileNavItem key={item.href} {...item} />)}
              <button onClick={() => setMoreOpen(true)}
                className="flex-1 flex flex-col items-center justify-center gap-1 py-2">
                <div className={`w-12 h-7 rounded-full flex items-center justify-center transition-all duration-200 ${moreOpen ? "bg-[#2D3199]" : ""}`}>
                  <LayoutGrid className={`w-[18px] h-[18px] transition-colors ${moreOpen ? "text-white" : "text-[#52627A]"}`} />
                </div>
                <span className={`text-[10px] font-bold transition-colors ${moreOpen ? "text-[#2D3199]" : "text-[#52627A]"}`}>More</span>
              </button>
            </div>
          </div>
        </nav>

        <AdminMoreSheet open={moreOpen} onClose={() => setMoreOpen(false)} navGroups={NAV_GROUPS} mobileNav={mobileNav} signOut={signOut} />
      </div>
    </SidebarCtx.Provider>
  );
}
