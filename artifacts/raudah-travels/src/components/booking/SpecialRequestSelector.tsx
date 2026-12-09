import { BedDouble, Car, Check, Sparkles } from "lucide-react";
import {
  type SpecialRequestAddonConfig,
  type SpecialRequestCategory,
  calculateSpecialRequestsTotal,
} from "@/lib/specialRequests";

export interface SpecialRequestSelectorProps {
  addons: SpecialRequestAddonConfig[];
  selectedIds: string[];
  onChange: (nextIds: string[]) => void;
  multiplier?: number;
  compact?: boolean;
}

function getCategoryIcon(category: SpecialRequestCategory) {
  switch (category) {
    case "accommodation":
      return BedDouble;
    case "transport":
      return Car;
    default:
      return Sparkles;
  }
}

function getCategoryBadgeClasses(category: SpecialRequestCategory, selected: boolean) {
  if (selected) {
    return "bg-[#2D3199] text-white";
  }
  switch (category) {
    case "accommodation":
      return "bg-[#EEF0FF] text-[#2D3199]";
    case "transport":
      return "bg-[#FFF1EB] text-[#F46421]";
    default:
      return "bg-slate-100 text-slate-600";
  }
}

export function SpecialRequestSelector({
  addons,
  selectedIds,
  onChange,
  multiplier = 1,
  compact = false,
}: SpecialRequestSelectorProps) {
  const enabledAddons = addons.filter((a) => a.enabled);
  if (enabledAddons.length === 0) return null;

  const safeMultiplier =
    Number.isFinite(multiplier) && multiplier > 1 ? Math.floor(multiplier) : 1;
  const selectedSet = new Set(selectedIds);
  const selectedCount = enabledAddons.filter((a) => selectedSet.has(a.id)).length;
  const unitTotal = calculateSpecialRequestsTotal(enabledAddons, selectedIds);
  const grandTotal = unitTotal * safeMultiplier;

  const toggleAddon = (id: string) => {
    const next = selectedSet.has(id)
      ? selectedIds.filter((item) => item !== id)
      : [...selectedIds, id];
    onChange(next);
  };

  return (
    <div
      className={compact ? "space-y-2" : "space-y-3"}
      data-testid="special-request-selector"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p
            className={
              compact
                ? "text-[10px] font-black uppercase tracking-wider text-[#1C1F66]"
                : "text-sm font-bold text-[#1C1F66]"
            }
          >
            Special Requests{" "}
            <span className="font-normal text-[#64748B]">(Optional Add-ons)</span>
          </p>
          {!compact && (
            <p className="text-xs text-[#64748B] mt-0.5">
              Customize your pilgrimage experience with optional upgrades.
            </p>
          )}
        </div>

        {selectedCount > 0 && (
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border border-[#F46421]/30 bg-[#F46421]/10 font-bold text-[#F46421] ${
              compact ? "px-2.5 py-0.5 text-[10px]" : "px-3 py-1 text-xs"
            }`}
            data-testid="special-request-total-badge"
          >
            <span>
              {selectedCount} selected · +₦{grandTotal.toLocaleString()}
            </span>
          </span>
        )}
      </div>

      <div
        className={`grid grid-cols-1 sm:grid-cols-2 ${
          compact ? "gap-2" : "gap-3"
        }`}
      >
        {enabledAddons.map((addon) => {
          const isSelected = selectedSet.has(addon.id);
          const Icon = getCategoryIcon(addon.category);
          const lineTotal = addon.price * safeMultiplier;

          return (
            <button
              key={addon.id}
              type="button"
              onClick={() => toggleAddon(addon.id)}
              aria-pressed={isSelected}
              data-testid={`special-request-addon-${addon.id}`}
              className={`group relative w-full text-left transition-all border-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#2D3199]/40 ${
                compact ? "rounded-xl p-2.5" : "rounded-2xl p-3.5"
              } ${
                isSelected
                  ? "border-[#2D3199] bg-[#EEF0FF]/70 shadow-sm"
                  : "border-[#DCE3F0] bg-white hover:border-[#2D3199]/40 hover:bg-[#FAFBFF]"
              }`}
            >
              <div className="flex items-start gap-2.5">
                <div
                  className={`flex shrink-0 items-center justify-center rounded-xl transition-colors ${
                    compact ? "h-8 w-8" : "h-10 w-10"
                  } ${getCategoryBadgeClasses(addon.category, isSelected)}`}
                >
                  <Icon className={compact ? "h-4 w-4" : "h-5 w-5"} />
                </div>

                <div className="min-w-0 flex-1 pr-6">
                  <p
                    className={`font-bold leading-snug ${
                      compact ? "text-xs" : "text-sm"
                    } ${isSelected ? "text-[#1C1F66]" : "text-[#0F172A]"}`}
                  >
                    {addon.name}
                  </p>
                  {addon.description && (
                    <p
                      className={`text-[#64748B] leading-snug mt-0.5 ${
                        compact ? "text-[11px] line-clamp-2" : "text-xs"
                      }`}
                    >
                      {addon.description}
                    </p>
                  )}

                  <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span
                      className={`font-black tabular-nums ${
                        compact ? "text-xs" : "text-sm"
                      } ${isSelected ? "text-[#2D3199]" : "text-[#F46421]"}`}
                    >
                      +₦{addon.price.toLocaleString()}
                      {safeMultiplier > 1 && (
                        <span className="font-semibold text-[11px] text-[#64748B]">
                          {" "}
                          / pilgrim
                        </span>
                      )}
                    </span>
                    {safeMultiplier > 1 && (
                      <span className="text-[11px] font-semibold text-[#64748B] tabular-nums">
                        (+₦{lineTotal.toLocaleString()} total)
                      </span>
                    )}
                  </div>
                </div>

                <span
                  aria-hidden="true"
                  className={`absolute flex items-center justify-center rounded-full border-2 transition-all ${
                    compact ? "right-2.5 top-2.5 h-5 w-5" : "right-3 top-3 h-5 w-5"
                  } ${
                    isSelected
                      ? "border-[#2D3199] bg-[#2D3199] text-white"
                      : "border-[#CBD5E1] bg-white text-transparent group-hover:border-[#2D3199]/40"
                  }`}
                >
                  <Check className="h-3 w-3 stroke-[3]" />
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default SpecialRequestSelector;
