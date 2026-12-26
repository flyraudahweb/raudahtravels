import { useState, type ReactNode } from "react";
import { Link } from "wouter";
import { LayoutGrid, PanelLeftClose, PanelLeftOpen, type LucideIcon } from "lucide-react";
import { BottomSheet } from "./BottomSheet";

type Item = { label: string; href: string; icon: LucideIcon };
type Props = {
  title: string;
  activeHref: string;
  // The caller supplies only links authorised for the current account.
  groups: { title: string; items: Item[] }[];
  tabs: [Item, Item, Item, Item];
  spotlight?: boolean;
  topbar?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
};

const railKey = "raudah:collapsed-rail";

export function PortalShell({ title, activeHref, groups, tabs, spotlight, topbar, actions, children }: Props) {
  const [more, setMore] = useState(false);
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(railKey) === "1"; } catch { return false; }
  });
  function toggle() {
    setCollapsed(!collapsed);
    try { localStorage.setItem(railKey, collapsed ? "0" : "1"); } catch { /* storage disabled */ }
  }
  function links(rail: boolean) {
    const compact = rail && collapsed;
    return groups.map(group => (
      <div key={group.title} className="mb-5 space-y-1">
        <h2 className={compact ? "sr-only" : `px-3 text-[11px] font-bold uppercase tracking-[.14em] ${rail ? "text-[#DCE3F0]" : "text-[#64748B]"}`}>{group.title}</h2>
        {group.items.map(({ href, label, icon: Icon }) => (
          <Link key={href} href={href} title={label} onClick={() => setMore(false)}
            aria-current={href === activeHref ? "page" : undefined}
            className="flex min-h-11 items-center gap-3 rounded-xl px-3 hover:underline aria-[current=page]:bg-[#EEF0FF] aria-[current=page]:text-[#2D3199]">
            <Icon size={20} aria-hidden /><span className={compact ? "sr-only" : ""}>{label}</span>
          </Link>
        ))}
      </div>
    ));
  }
  const Toggle = collapsed ? PanelLeftOpen : PanelLeftClose;
  return (
    <div className="raudah-surface min-h-[100dvh] bg-[var(--raudah-canvas)] text-[var(--raudah-body)] print:bg-white">
      <aside className={`raudah-gradient fixed inset-y-0 left-0 z-30 hidden overflow-y-auto p-3 text-white lg:block print:!hidden ${collapsed ? "w-[72px]" : "w-[248px]"}`}>
        <div className={`mb-6 flex items-center justify-between ${collapsed ? "flex-col" : ""}`}>
          <img src="/logo.png" alt="Raudah Travels & Tours" className="w-28 max-w-full brightness-0 invert" />
          <button type="button" onClick={toggle} aria-label="Toggle sidebar" aria-expanded={!collapsed} className="grid size-11 place-items-center"><Toggle size={20} /></button>
        </div>
        <nav aria-label="Portal">{links(true)}</nav>
      </aside>
      <div className={collapsed ? "lg:ml-[72px] print:!ml-0" : "lg:ml-[248px] print:!ml-0"}>
        <header className="sticky top-0 z-30 border-b border-[#DCE3F0] bg-white/95 pt-[var(--raudah-safe-top)] backdrop-blur-xl print:hidden">
          <div className="flex min-h-14 items-center justify-between gap-3 px-4 lg:px-8">
            <div className="font-bold text-[#1C1F66]">{title}</div>{topbar}{actions}
          </div>
        </header>
        <main className="min-w-0 px-4 pt-5 pb-[calc(5.5rem+var(--raudah-safe-bottom))] lg:px-8 lg:pb-10 print:p-0">{children}</main>
      </div>
      <nav aria-label="Quick links" className="raudah-safe-tabs fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t border-[#DCE3F0] text-[11px] font-bold text-[#64748B] lg:hidden print:hidden">
        {tabs.map(({ href, label, icon: Icon }, index) => (
          <Link key={href} href={href} aria-current={href === activeHref ? "page" : undefined}
            className="flex min-h-16 flex-col items-center justify-center aria-[current=page]:text-[#2D3199]">
            <span className={spotlight && index === 2 ? "grid size-9 place-items-center rounded-xl bg-[#2D3199] text-white" : "grid size-9 place-items-center"}><Icon size={20} /></span>{label}
          </Link>
        ))}
        <button type="button" aria-expanded={more} onClick={() => setMore(true)} className="flex flex-col items-center justify-center"><span className="grid size-9 place-items-center"><LayoutGrid size={20} /></span>More</button>
      </nav>
      <BottomSheet open={more} onOpenChange={setMore} title="More"><nav>{links(false)}</nav></BottomSheet>
    </div>
  );
}
