import { useState, type ReactNode } from "react";
import { Link } from "wouter";
import { LayoutGrid, PanelLeftClose, PanelLeftOpen, type LucideIcon } from "lucide-react";
import { BottomSheet } from "./BottomSheet";

export type PortalNavItem = {
  label: string;
  href: string;
  icon: LucideIcon;
  exact?: boolean;
};

type Props = {
  title: string;
  activeHref: string;
  // The caller supplies only links authorised for the current account.
  groups: { title: string; items: PortalNavItem[] }[];
  // Supports 1 to 4 mobile quick tabs (e.g. restricted staff roles) plus "More".
  tabs: PortalNavItem[];
  spotlight?: boolean;
  topbar?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
};

const railKey = "raudah:collapsed-rail";
const PORTAL_ROOTS = new Set(["/", "/dashboard", "/agent", "/admin", "/app"]);

function normalizePath(path: string) {
  const clean = path.split(/[?#]/)[0].replace(/\/+$/, "");
  return clean || "/";
}

function isRouteActive(href: string, activeHref: string, exact?: boolean) {
  const target = normalizePath(href);
  const current = normalizePath(activeHref);
  if (exact || PORTAL_ROOTS.has(target)) return current === target;
  return current === target || current.startsWith(`${target}/`);
}

export function PortalShell({
  title,
  activeHref,
  groups,
  tabs,
  spotlight,
  topbar,
  actions,
  children,
}: Props) {
  const [more, setMore] = useState(false);
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(railKey) === "1";
    } catch {
      return false;
    }
  });

  function toggle() {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(railKey, next ? "1" : "0");
      } catch {
        /* storage disabled */
      }
      return next;
    });
  }

  function links(rail: boolean) {
    const compact = rail && collapsed;
    return groups.map((group) => (
      <div key={group.title} className="mb-5 space-y-1">
        <p
          className={
            compact
              ? "sr-only"
              : `px-3 text-[11px] font-bold uppercase tracking-[.14em] ${
                  rail ? "text-[#DCE3F0]" : "text-[#64748B]"
                }`
          }
        >
          {group.title}
        </p>
        {group.items.map(({ href, label, icon: Icon, exact }) => {
          const active = isRouteActive(href, activeHref, exact);
          return (
            <Link
              key={href}
              href={href}
              title={label}
              onClick={() => setMore(false)}
              aria-current={active ? "page" : undefined}
              className={`flex min-h-11 items-center rounded-xl transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2D3199] ${
                compact ? "justify-center px-0" : "gap-3 px-3"
              } ${
                rail
                  ? "text-white/90 hover:bg-white/10 hover:text-white aria-[current=page]:bg-[#EEF0FF] aria-[current=page]:font-bold aria-[current=page]:text-[#2D3199]"
                  : "text-[#334155] hover:bg-[#F8FAFF] hover:text-[#2D3199] aria-[current=page]:bg-[#EEF0FF] aria-[current=page]:font-bold aria-[current=page]:text-[#2D3199]"
              }`}
            >
              <Icon size={20} aria-hidden className="shrink-0" />
              <span className={compact ? "sr-only" : "truncate"}>{label}</span>
            </Link>
          );
        })}
      </div>
    ));
  }

  const Toggle = collapsed ? PanelLeftOpen : PanelLeftClose;
  const visibleTabs = tabs.slice(0, 4);

  return (
    <div className="raudah-surface min-h-[100dvh] bg-[var(--raudah-canvas)] text-[var(--raudah-body)] print:bg-white">
      <aside
        className={`raudah-gradient fixed inset-y-0 left-0 z-30 hidden overflow-y-auto p-3 text-white lg:block print:!hidden ${
          collapsed ? "w-[72px]" : "w-[248px]"
        }`}
      >
        <div
          className={`mb-6 flex items-center gap-2 ${
            collapsed ? "flex-col justify-center" : "justify-between"
          }`}
        >
          <img
            src="/logo.png"
            alt="Raudah Travels & Tours"
            className={`${collapsed ? "w-11" : "w-28"} h-auto max-w-full object-contain brightness-0 invert`}
          />
          <button
            type="button"
            onClick={toggle}
            aria-label="Toggle sidebar"
            aria-expanded={!collapsed}
            className="grid size-11 shrink-0 place-items-center rounded-xl hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-white"
          >
            <Toggle size={20} aria-hidden />
          </button>
        </div>
        <nav aria-label="Portal">{links(true)}</nav>
      </aside>

      <div className={collapsed ? "lg:ml-[72px] print:!ml-0" : "lg:ml-[248px] print:!ml-0"}>
        <header className="sticky top-0 z-30 border-b border-[#DCE3F0] bg-white/95 pt-[var(--raudah-safe-top)] backdrop-blur-xl print:hidden">
          <div className="mx-auto flex min-h-14 items-center justify-between gap-3 px-4 lg:max-w-[116rem] lg:px-8">
            <div className="truncate font-bold text-[#1C1F66]">{title}</div>
            {topbar}
            {actions}
          </div>
        </header>
        <main className="min-w-0 px-4 pt-5 pb-[calc(5.5rem+var(--raudah-safe-bottom))] lg:px-8 lg:pb-10 print:p-0">
          {children}
        </main>
      </div>

      <nav
        aria-label="Quick links"
        className="raudah-safe-tabs fixed inset-x-0 bottom-0 z-40 flex items-stretch border-t border-[#DCE3F0] text-[11px] font-bold text-[#64748B] lg:hidden print:hidden"
      >
        {visibleTabs.map(({ href, label, icon: Icon, exact }, index) => {
          const active = isRouteActive(href, activeHref, exact);
          const isSpotlight = Boolean(spotlight && index === 2 && visibleTabs.length >= 3);
          return (
            <Link
              key={href}
              href={href}
              aria-current={active ? "page" : undefined}
              className="flex min-h-16 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-1 aria-[current=page]:text-[#2D3199]"
            >
              <span
                className={
                  isSpotlight
                    ? `grid size-9 place-items-center rounded-xl bg-[#2D3199] text-white ${
                        active ? "ring-2 ring-[#FF3B00] ring-offset-2" : ""
                      }`
                    : `grid size-9 place-items-center rounded-xl ${
                        active ? "bg-[#EEF0FF] text-[#2D3199]" : ""
                      }`
                }
              >
                <Icon size={20} aria-hidden />
              </span>
              <span className="truncate max-w-full">{label}</span>
            </Link>
          );
        })}
        <button
          type="button"
          aria-expanded={more}
          aria-haspopup="dialog"
          onClick={() => setMore(true)}
          className="flex min-h-16 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-1"
        >
          <span className="grid size-9 place-items-center">
            <LayoutGrid size={20} aria-hidden />
          </span>
          <span>More</span>
        </button>
      </nav>

      <BottomSheet open={more} onOpenChange={setMore} title="More">
        <nav aria-label="All portal sections">{links(false)}</nav>
      </BottomSheet>
    </div>
  );
}
