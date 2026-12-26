import { Link } from "wouter";
import { ArrowUpRight, Plus, type LucideIcon } from "lucide-react";

const surfaces = {
  "indigo-hero": "raudah-gradient text-white",
  "orange-action": "bg-[var(--raudah-orange-text)] text-white",
  "soft-indigo": "bg-[var(--raudah-indigo-tint)] text-[var(--raudah-navy)]",
  "crisp-white": "border border-[#DCE3F0] bg-white text-[#1C1F66]",
};

const iconBadges: Record<keyof typeof surfaces, string> = {
  "indigo-hero": "bg-white/15 text-white",
  "orange-action": "bg-white/15 text-white",
  "soft-indigo": "bg-white text-[#2D3199] shadow-xs",
  "crisp-white": "bg-[#EEF0FF] text-[#2D3199]",
};

export function BentoTile({
  label,
  detail,
  variant,
  icon: Icon,
  ...action
}: {
  label: string;
  detail?: string;
  variant: keyof typeof surfaces;
  icon: LucideIcon;
} & ({ href: string } | { onClick: () => void })) {
  const className = `block w-full min-h-11 rounded-[20px] p-4 text-left transition-shadow hover:shadow-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2D3199] ${surfaces[variant]}`;
  const content = (
    <>
      <span className="mb-5 flex items-center justify-between">
        <span
          className={`grid size-10 place-items-center rounded-xl ${iconBadges[variant]}`}
        >
          <Icon size={22} aria-hidden />
        </span>
        {"href" in action ? (
          <ArrowUpRight size={20} aria-hidden />
        ) : (
          <Plus size={20} aria-hidden />
        )}
      </span>
      <span className="block text-lg font-bold">{label}</span>
      {detail && <span className="block text-sm opacity-90 tabular-nums">{detail}</span>}
    </>
  );
  return "href" in action ? (
    <Link className={className} href={action.href}>
      {content}
    </Link>
  ) : (
    <button type="button" className={className} onClick={action.onClick}>
      {content}
    </button>
  );
}
