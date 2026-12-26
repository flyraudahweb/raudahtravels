import { Link } from "wouter";
import { ArrowUpRight, Plus, type LucideIcon } from "lucide-react";

const surfaces = {
  "indigo-hero": "raudah-gradient text-white",
  "orange-action": "bg-[var(--raudah-orange-text)] text-white",
  "soft-indigo": "bg-[var(--raudah-indigo-tint)] text-[var(--raudah-navy)]",
  "crisp-white": "border border-[#DCE3F0] bg-white text-[#1C1F66]",
};

export function BentoTile({ label, detail, variant, icon: Icon, ...action }: {
  label: string; detail?: string; variant: keyof typeof surfaces; icon: LucideIcon;
} & ({ href: string } | { onClick: () => void })) {
  const className = `block min-h-11 rounded-[20px] p-4 text-left transition-shadow hover:shadow-lg ${surfaces[variant]}`;
  const content = <>
    <span className="mb-5 flex justify-between">
      <span className="grid size-10 place-items-center rounded-xl bg-[#EEF0FF] text-[#2D3199]"><Icon size={22} /></span>
      {"href" in action ? <ArrowUpRight /> : <Plus />}
    </span>
    <span className="block text-lg font-bold">{label}</span>
    {detail && <span className="text-sm tabular-nums">{detail}</span>}
  </>;
  return "href" in action
    ? <Link className={className} href={action.href}>{content}</Link>
    : <button type="button" className={className} onClick={action.onClick}>{content}</button>;
}
