import { publicCategory } from "@/lib/publicPackage";
import { useEffect, useState } from "react";
import {
  useListPackages,
  listPackages,
  type ListPackagesParams,
  getListPackagesQueryKey,
} from "@workspace/api-client-react";
import { Link, useSearch } from "wouter";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { Navbar } from "@/components/layout/Navbar";
import { Footer } from "@/components/layout/Footer";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { MapPin, Check, SlidersHorizontal, X } from "lucide-react";
import PackageCard from "@/components/packages/PackageCard";
import { packageTypeLabels as TYPE_LABELS } from "@/lib/packagePresentation";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";

const shortcuts = [
  ["All", "all", "all"],
  ["Hajj", "hajj", "all"],
  ["Umrah", "umrah", "all"],
  ["Ramadan", "all", "Ramadan"],
  ["Visa Only", "visa_only", "all"],
] as const;

export default function Packages() {
  const searchString = useSearch();
  const searchParams = new URLSearchParams(searchString);
  const requested = searchParams.get("type") ?? "all";
  const initialType = Object.prototype.hasOwnProperty.call(TYPE_LABELS, requested) ? requested : "all";

  const [typeFilter, setTypeFilter] = useState<string>(initialType || "all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [seasonFilter, setSeasonFilter] = useState<string | "all">("all");
  const [maxPrice, setMaxPrice] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  const [showMobileFilters, setShowMobileFilters] = useState(false);

  useEffect(() => {
    setTypeFilter(initialType);
    setCategoryFilter("all");
    setSeasonFilter("all");
    setMaxPrice(null);
    setSearch("");
  }, [initialType]);

  const params = {
    type: typeFilter === "all" ? undefined : typeFilter as ListPackagesParams["type"],
    available: true, limit: 200,
  };
  const { data, isLoading, isError, refetch } = useListPackages(params, {
    query: {
      queryKey: [...getListPackagesQueryKey(params), "catalogue"],
      queryFn: async ({ signal }) => {
        const first = await listPackages(params, { signal });
        const rows = [...first.packages];
        while (rows.length && rows.length < first.total) {
          const page = await listPackages({ ...params, offset: rows.length }, { signal });
          if (!page.packages.length) break;
          rows.push(...page.packages);
        }
        return { ...first, packages: Array.from(new Map(rows.map(p => [p.id, p])).values()) };
      },
    },
  });

  const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const priceLimit = (data?.packages ?? []).reduce((limit, pkg) =>
    Math.max(limit, Math.ceil(pkg.price / 500_000) * 500_000), Math.max(10_000_000, maxPrice ?? 0));
  const categories = Array.from(new Set((data?.packages ?? []).map(publicCategory)));
  const packages = (data?.packages ?? []).filter((pkg) => {
    if (categoryFilter !== "all" && publicCategory(pkg) !== categoryFilter)
      return false;
    if (seasonFilter !== "all") {
      if (seasonFilter === "hajj" && pkg.type !== "hajj") return false;
      if (seasonFilter !== "hajj" && pkg.season !== seasonFilter) return false;
    }
    if (maxPrice !== null && pkg.price > maxPrice) return false;
    if (!terms.length) return true;
    const text = [pkg.name, publicCategory(pkg), TYPE_LABELS[pkg.type], pkg.season,
      ...(pkg.departureCities ?? []), ...(pkg.airlines ?? []),
      ...(pkg.packageDates ?? []).flatMap(d => [d.airline, d.outboundRoute]),
    ].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  });

  const activeFilters =
    (typeFilter !== "all" ? 1 : 0) +
    (categoryFilter !== "all" ? 1 : 0) +
    (seasonFilter !== "all" ? 1 : 0) +
    (maxPrice !== null ? 1 : 0) + (terms.length ? 1 : 0);

  const clearAll = () => {
    setTypeFilter("all");
    setCategoryFilter("all");
    setSeasonFilter("all");
    setMaxPrice(null);
    setSearch("");
  };

  const filterPanel = (
    <div className="space-y-5">
      {/* Package Type */}
      <div>
        <p className="text-sm font-semibold text-slate-700 mb-3">
          Package Type
        </p>
        <div className="grid grid-cols-2 gap-1">
          {(["all", "hajj", "umrah"] as const).map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={typeFilter === t}
              onClick={() => { setTypeFilter(t); setCategoryFilter("all"); }}
              className={`flex min-h-11 items-center justify-between px-2 py-2 rounded-xl text-sm font-medium transition-colors ${
                typeFilter === t
                  ? "bg-[#EEF0FF] text-[#2D3199]"
                  : "bg-white text-[#334155] hover:bg-[#F8FAFC] hover:text-[#2D3199]"
              }`}
            >
              <span className="capitalize">{TYPE_LABELS[t]}</span>
              {typeFilter === t && <Check className="w-3.5 h-3.5" />}
            </button>
          ))}
          <Select
            value={
              ["hajj", "umrah", "all"].includes(typeFilter) ? "" : typeFilter
            }
            onValueChange={(v) => { setTypeFilter(v); setCategoryFilter("all"); }}
          >
            <SelectTrigger
              aria-label="Other services"
              className={`col-span-2 min-h-11 px-3 py-2.5 rounded-xl text-sm font-semibold transition-all h-auto ${!["hajj", "umrah", "all"].includes(typeFilter) ? "bg-[#EEF0FF] text-[#2D3199]" : "bg-white text-[#334155] hover:bg-[#F8FAFC] hover:text-[#2D3199] border-none"}`}
            >
              <SelectValue
                placeholder={
                  !["hajj", "umrah", "all"].includes(typeFilter)
                    ? TYPE_LABELS[typeFilter]
                    : "Other Services"
                }
              />
            </SelectTrigger>
            <SelectContent className="z-[70] max-h-[min(48dvh,var(--radix-select-content-available-height))] [&_[role=option]]:min-h-11">
              <SelectItem value="visa_only">Visa Only</SelectItem>
              <SelectItem value="ticket_only">Ticket Only</SelectItem>
              <SelectItem value="accommodation_only">
                Accommodation Only
              </SelectItem>
              <SelectItem value="visa_ticket">Visa + Ticket</SelectItem>
              <SelectItem value="visa_accommodation">
                Visa + Accommodation
              </SelectItem>
              <SelectItem value="accommodation_ticket">
                Accommodation + Ticket
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* Category */}
      <div>
        <p className="text-sm font-semibold text-slate-700 mb-3">Category</p>
        <div className="grid grid-cols-2 gap-1">
          {["all", ...categories].map((c) => (
            <button
              key={c}
              type="button"
              aria-pressed={categoryFilter === c}
              onClick={() => setCategoryFilter(c)}
              className={`flex min-h-11 items-center justify-between px-2 py-2 rounded-xl text-sm font-medium transition-colors ${
                categoryFilter === c
                  ? "bg-[#EEF0FF] text-[#2D3199]"
                  : "bg-white text-[#334155] hover:bg-[#F8FAFC] hover:text-[#2D3199]"
              }`}
            >
              <span className="capitalize">
                {c === "all" ? "All Categories" : c}
              </span>
              {categoryFilter === c && <Check className="w-3.5 h-3.5" />}
            </button>
          ))}
        </div>
      </div>

      {/* Season */}
      <div>
        <p className="text-sm font-semibold text-slate-700 mb-3">Season</p>
        <div className="grid grid-cols-2 gap-1">
          {(["all", "hajj", "Ramadan", "Sha'ban"] as const).map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={seasonFilter === s}
              onClick={() => setSeasonFilter(s)}
              className={`flex min-h-11 items-center justify-between px-2 py-2 rounded-xl text-sm font-medium transition-colors ${
                seasonFilter === s
                  ? "bg-[#EEF0FF] text-[#2D3199]"
                  : "bg-white text-[#334155] hover:bg-[#F8FAFC] hover:text-[#2D3199]"
              }`}
            >
              <span>{s === "all" ? "All Seasons" : s === "hajj" ? "Hajj" : s}</span>
              {seasonFilter === s && <Check className="w-3.5 h-3.5" />}
            </button>
          ))}
        </div>
      </div>

      {/* Max Price */}
      <div>
        <p className="text-sm font-semibold text-slate-700 mb-3">Max Price</p>
        <div className="px-1">
          <Slider
            value={[maxPrice ?? priceLimit]}
            max={priceLimit}
            step={500_000}
            onValueChange={(val) => setMaxPrice(val[0] === priceLimit ? null : val[0])}
            className="mb-1 min-h-11"
            aria-label="Maximum package price"
          />
          <div className="flex justify-between text-xs font-semibold text-[#64748B]">
            <span>₦0</span>
            <span className="text-[#2D3199]">
              {maxPrice === null ? "Any price" : `₦${maxPrice.toLocaleString()}`}
            </span>
          </div>
        </div>
      </div>

      {activeFilters > 0 && (
        <button
          onClick={clearAll}
          className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-semibold text-[#C42D00] border border-[#FF3B00]/30 hover:bg-[#FF3B00]/5 transition-all"
        >
          <X className="w-3.5 h-3.5" /> Clear all filters
        </button>
      )}
    </div>
  );

  return (
    <Sheet open={showMobileFilters} onOpenChange={setShowMobileFilters}>
      <div className="min-h-[100dvh] flex flex-col bg-white">
        <Navbar />

        <div className="border-b border-[#DCE3F0] bg-[#F8F9FF] pt-24 md:pt-28">
          <div className="mx-auto max-w-7xl px-4 pb-5 md:px-8 md:pb-7">
            <h1 className="text-3xl font-bold tracking-tight text-[#1C1F66] md:text-4xl">
              Hajj &amp; Umrah Packages
            </h1>
            <p className="mt-2 text-sm text-slate-600 md:text-base">
              Compare prices, departure dates and what each package includes.
            </p>
            <input type="search" value={search} onChange={e => setSearch(e.target.value)}
              aria-label="Search packages" placeholder="Search by package, city or airline"
              className="mt-5 block min-h-12 w-full max-w-xl rounded-xl border border-[#DCE3F0] bg-white px-4 text-base text-[#1C1F66] placeholder:text-slate-500 focus-visible:outline-[#2D3199]" />
            <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
              <div role="group" aria-label="Quick filters" className="flex w-full flex-wrap gap-1 py-1 sm:w-auto sm:gap-2">
                {shortcuts.map(([label, type, season]) => (
                  <button type="button" key={label}
                    aria-pressed={type === "all" && season === "all" ? activeFilters === 0 : typeFilter === type && seasonFilter === season}
                    onClick={() => {
                      if (type === "all" && season === "all") return clearAll();
                      setTypeFilter(type);
                      setCategoryFilter("all");
                      setSeasonFilter(season);
                    }}
                    className="min-h-11 min-w-11 rounded-full border border-[#DCE3F0] bg-white px-2 text-[13px] font-bold text-[#334155] sm:px-4 sm:text-sm hover:border-[#2D3199] focus-visible:outline-offset-[-4px] aria-pressed:border-[#2D3199] aria-pressed:bg-[#2D3199] aria-pressed:text-white">
                    {label}
                  </button>
                ))}
              </div>
              <p aria-live="polite" className="text-sm font-semibold text-slate-600">
                {isLoading ? "Loading…" : isError ? null : `${packages.length} ${packages.length === 1 ? "package" : "packages"} found`}
              </p>
              <SheetTrigger asChild>
                <button
                  type="button"
                  className="lg:hidden flex min-h-11 items-center gap-2 px-4 py-2 bg-[#2D3199] text-white text-xs font-bold rounded-xl"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  Filters{" "}
                  {activeFilters > 0 && (
                    <span className="bg-white text-[#1C1F66] text-xs px-1.5 py-0.5 rounded-full">
                      {activeFilters}
                    </span>
                  )}
                </button>
              </SheetTrigger>
            </div>
          </div>
        </div>

        <SheetContent
          side="bottom"
          aria-describedby={undefined}
          className="z-[60] flex max-h-[85dvh] flex-col gap-0 rounded-t-[28px] bg-white p-0 [&>button]:top-3 [&>button]:grid [&>button]:size-11 [&>button]:place-items-center"
        >
          <SheetHeader className="border-b border-[#DCE3F0] px-6 py-5 text-left">
            <SheetTitle>Filters</SheetTitle>
          </SheetHeader>
          <div className="min-h-0 overflow-y-auto overscroll-contain px-6 py-4">
            {filterPanel}
          </div>
          <div className="border-t border-[#DCE3F0] px-6 pt-4 pb-[calc(1rem+var(--raudah-safe-bottom))]">
            <Button type="button" onClick={() => setShowMobileFilters(false)}
              className="min-h-12 w-full rounded-xl bg-[#2D3199] text-white hover:bg-[#25297F]">
              Show packages
            </Button>
          </div>
        </SheetContent>

        <main className="flex-1">
          <div className="mx-auto max-w-7xl px-4 md:px-8 py-7 md:py-9">
            <div className="flex gap-6">
              {/* Sidebar filters (desktop) */}
              <aside className="hidden lg:block lg:w-72 shrink-0">
                <div className="sticky top-20 max-h-[calc(100dvh-6rem)] overflow-y-auto rounded-3xl border border-[#DCE3F0] bg-white p-4">
                  <div className="flex items-center justify-between mb-5">
                    <h3 className="font-black text-[#0F172A]">Filters</h3>
                    {activeFilters > 0 && (
                      <span className="text-xs font-bold bg-[#EEF0FF] text-[#2D3199] px-2 py-0.5 rounded-full">
                        {activeFilters}
                      </span>
                    )}
                  </div>
                  {filterPanel}
                </div>
              </aside>

              {/* Package grid */}
              <div className="flex-1 min-w-0">
                {isLoading ? (
                  <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
                    {[1, 2, 3, 4].map((i) => (
                      <div
                        key={i}
                        className="h-[460px] rounded-3xl bg-white animate-pulse border border-[#DCE3F0]"
                      />
                    ))}
                  </div>
                ) : isError ? (
                  <div
                    role="alert"
                    className="rounded-2xl bg-slate-50 px-6 py-16 text-center"
                  >
                    <h2 className="text-xl font-bold text-slate-900">
                      Unable to load packages
                    </h2>
                    <p className="mt-3 text-slate-600">Please try again.</p>
                    <button
                      type="button"
                      onClick={() => refetch()}
                      className="mt-5 min-h-11 rounded-lg bg-[#2D3199] px-6 text-sm font-semibold text-white"
                    >
                      Try again
                    </button>
                  </div>
                ) : packages.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-24 text-center">
                    <div className="w-20 h-20 rounded-full bg-[#EEF0FF] flex items-center justify-center mb-6">
                      <MapPin className="w-8 h-8 text-[#2D3199]" />
                    </div>
                    <h3 className="text-xl font-black text-[#0F172A] mb-2">
                      No packages found
                    </h3>
                    <p className="text-[#64748B] mb-6">
                      Try adjusting your filters to see more options.
                    </p>
                    <button
                      onClick={() => {
                        clearAll();
                        window.scrollTo({ top: 0, behavior: "instant" });
                      }}
                      className="px-6 py-2.5 bg-[#2D3199] text-white text-sm font-bold rounded-full hover:bg-[#25297F] transition-colors"
                    >
                      Clear filters
                    </button>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
                    {packages.map((pkg) => (
                      <PackageCard key={pkg.id} pkg={pkg} detailed />
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </main>

        <Footer />
      </div>
    </Sheet>
  );
}
