import { FlightPlan, AllocateFlights, needsAir, EditAirlines, initialAirlines, airlineFields, type FlightPackage } from "./PackageFlights";
import { hotelRatingConflict } from "@/lib/publicPackage";
import { useState, useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useListPackages, getListPackagesQueryKey, useCreatePackage, useUpdatePackage, useDeletePackage } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import {
  Plus, Edit2, Trash2, Star, Users, CalendarDays, Package, CheckCircle2,
  TrendingUp, Archive, ArchiveRestore, X, ChevronRight, CreditCard,
  UserCheck, ShieldCheck, ShieldX, BadgeDollarSign, BadgeCheck, BadgeAlert,
  ArrowLeft, Download, Timer,
} from "lucide-react";
import { CountdownBanner, RegistrationClosedBanner } from "@/components/CountdownBanner";
import type { TravelPackage } from "@workspace/api-client-react";

import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";
import { GlobalPackageDatesDialog } from "./GlobalPackageDatesDialog";

type PackageForm = {
  name: string; type: "hajj" | "umrah" | "visa_only" | "ticket_only" | "accommodation_only" | "visa_ticket" | "visa_accommodation" | "accommodation_ticket"; description: string; price: string;
  depositAmount: string; durationDays: string; departureDate: string; returnDate: string;
  maxCapacity: string; starRating: string; inclusions: string;
  countdownEnabled: boolean; countdownExpiry: string; countdownAction: "disable" | "both";
};

const emptyForm: PackageForm = {
  name: "", type: "umrah", description: "", price: "", depositAmount: "",
  durationDays: "", departureDate: "", returnDate: "", maxCapacity: "", starRating: "4", inclusions: "",
  countdownEnabled: false, countdownExpiry: "", countdownAction: "disable" as const,
};

function invalidatePackageRelatedQueries(qc: ReturnType<typeof useQueryClient>) {
  void qc.invalidateQueries({ queryKey: getListPackagesQueryKey() });
  void qc.invalidateQueries({ queryKey: ["/api/packages"] });
  void qc.invalidateQueries({ queryKey: ["packages-for-booking"] });
  void qc.invalidateQueries({ queryKey: ["packages-active"] });
  void qc.invalidateQueries({ queryKey: ["pkg-stats"] });
  void qc.invalidateQueries({ queryKey: ["flight-options"] });
  void qc.invalidateQueries({ queryKey: ["/api/package-dates"] });
  void qc.invalidateQueries({ queryKey: ["pkg-pilgrims"] });
}

function PackageWriter({form,id,apply}:{form:PackageForm;id?:string;apply:(value:string)=>void}){
  const {data}=useListPackages({}, {query:{queryKey:getListPackagesQueryKey()}});
  const [compareId,compare]=useState("");
  const [busy,setBusy]=useState(false);
  const [draft,setDraft]=useState<{input:string;description:string;ai:boolean}>();
  const [error,setError]=useState("");
  const input=JSON.stringify({name:form.name,notes:form.description,inclusions:form.inclusions,durationDays:form.durationDays,compareId});
  async function generate(){
    setBusy(true);setError("");setDraft(undefined);
    try {
      const response=await fetch("/api/admin/packages/description",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:input});
      const result=await response.json();
      if(!response.ok){setError(result.error||"Please try again.");return}
      setDraft({...result,input});
    }catch{setError("Could not reach the writing assistant. Your text is unchanged.")}
    finally{setBusy(false)}
  }
  return <div className="mt-3 rounded-xl border border-indigo-100 bg-indigo-50/50 p-3 text-sm">
    <p className="font-semibold text-primary">Package writing assistant</p>
    <p className="my-1 text-xs text-slate-600">Enter public details above or list inclusions below. Choose a package to explain the difference.</p>
    <div className="mt-2 flex flex-col gap-2 sm:flex-row">
      <select aria-label="Compare with" className="min-w-0 w-full sm:flex-1 rounded-lg border bg-white p-2" value={compareId} onChange={e=>compare(e.target.value)}>
        <option value="">No comparison</option>
        {data?.packages.filter(p=>p.id!==id).map(p=><option key={p.id} value={p.id}>Compare with {p.name}</option>)}
      </select>
      <Button type="button" disabled={busy||!form.name.trim()||!(form.description.trim()||form.inclusions.trim())} onClick={generate}>{busy?"Writing…":"Generate AI draft"}</Button>
    </div>
    {error&&<p role="alert" className="mt-2 text-red-700">{error}</p>}
    {draft?.input===input&&<div className="mt-3 rounded-lg bg-white p-3">
      <strong>{draft.ai?"AI preview":"Template preview · AI unavailable"}</strong>
      <p className="my-3 whitespace-pre-wrap break-words">{draft.description}</p>
      <p className="mb-2 text-xs">Check every detail before replacing your description.</p>
      <Button type="button" onClick={()=>{apply(draft.description);setDraft(undefined)}}>Use draft</Button>
      <Button type="button" variant="ghost" onClick={()=>setDraft(undefined)}>Discard</Button>
    </div>}
  </div>
}

function PackageFormDialog({ open, onClose, initial, cities }: { cities: string[]; open: boolean; onClose: () => void; initial?: FlightPackage }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const createPackage = useCreatePackage();
  const updatePackage = useUpdatePackage();
  const submitLockRef = useRef(false);
  const wasPublished = initial?.status === "active" && initial.isActive;
  const [published, setPublished] = useState(wasPublished);
  const [airlines,setAirlines]=useState(()=>initialAirlines(initial));
  const [form, setForm] = useState<PackageForm>(initial ? {
    name: initial.name, type: initial.type, description: initial.description,
    price: String(initial.price), depositAmount: String(initial.depositAmount),
    durationDays: String(initial.durationDays), departureDate: initial.departureDate,
    returnDate: initial.returnDate, maxCapacity: String(initial.maxCapacity),
    starRating: String(initial.starRating), inclusions: initial.inclusions.join("\n"),
    countdownEnabled: initial.countdownEnabled ?? false,
    countdownExpiry: initial.countdownExpiry ?? "",
    countdownAction: (initial.countdownAction ?? "disable") as "disable" | "both",
  } : emptyForm);
  const [pricingOverrides, setPricingOverrides] = useState<{
    childPrice?: number;
    infantPrice?: number;
  }>(() => {
    if (initial?.pricingOverrides) {
      try {
        return typeof initial.pricingOverrides === 'string' ? JSON.parse(initial.pricingOverrides) : initial.pricingOverrides;
      } catch { return {}; }
    }
    return {};
  });

  const set = (k: keyof PackageForm) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm(f => ({ ...f, [k]: e.target.value }));

  const required = needsAir(form.type);
  const missing = required && published && !airlines.some(row=>row.airline.trim());
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (missing || submitLockRef.current || createPackage.isPending || updatePackage.isPending) return;
    submitLockRef.current = true;
    const data = {
      name: form.name, type: form.type, description: form.description,
      flightRequired: required,
      ...airlineFields(initial,required ? airlines : []),
      price: Number(form.price), depositAmount: Number(form.depositAmount),
      durationDays: Number(form.durationDays), departureDate: form.departureDate,
      returnDate: form.returnDate, maxCapacity: Number(form.maxCapacity),
      starRating: Number(form.starRating),
      inclusions: form.inclusions.split("\n").map(s => s.trim()).filter(Boolean),
      status: published ? "active" as const : "draft" as const,
      isActive: published,
      expectedStatus: initial?.status,
      expectedActive: initial?.isActive,
      countdownEnabled: form.countdownEnabled,
      countdownExpiry: form.countdownEnabled && form.countdownExpiry ? form.countdownExpiry : null,
      countdownAction: form.countdownAction,
      pricingOverrides: (() => {
        const clean: Record<string, unknown> = {};
        if (typeof pricingOverrides.childPrice === "number" && Number.isFinite(pricingOverrides.childPrice)) {
          clean.childPrice = Math.max(0, pricingOverrides.childPrice);
        }
        if (typeof pricingOverrides.infantPrice === "number" && Number.isFinite(pricingOverrides.infantPrice)) {
          clean.infantPrice = Math.max(0, pricingOverrides.infantPrice);
        }
        return JSON.stringify(clean);
      })(),
    };
    const opts = {
      onSuccess: () => {
        toast({ title: initial ? "Package updated" : "Package created" });
        invalidatePackageRelatedQueries(qc);
        if (!initial) setForm(emptyForm);
        setPricingOverrides({});
        onClose();
      },
      onError: (err: any) => {
        const msg = err?.data?.error || err?.data?.message || (err instanceof Error ? err.message : undefined);
        toast({ title: "Error saving package", description: msg, variant: "destructive" as const });
      },
      onSettled: () => {
        submitLockRef.current = false;
      },
    };
    if (initial) updatePackage.mutate({ id: initial.id, data }, opts);
    else createPackage.mutate({ data }, opts);
  };

  const isPending = createPackage.isPending || updatePackage.isPending;

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="sm:max-w-2xl max-h-[90vh] overflow-y-auto rounded-3xl">
        <DialogTitle className="font-black text-[#0F172A] text-lg">
          {initial ? "Edit Package" : "Create New Package"}
        </DialogTitle>
        <form onSubmit={handleSubmit} className="space-y-5 pt-2">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="sm:col-span-2">
              <Label className="text-sm font-bold text-[#334155]">Package Name</Label>
              <Input value={form.name} onChange={set("name")} required className="mt-1.5 rounded-xl" placeholder="e.g. Premium Hajj 2026" />
            </div>
            <div>
              <Label className="text-sm font-bold text-[#334155]">Type</Label>
              <Select value={form.type} onValueChange={(v) => setForm(f => ({ ...f, type: v as any }))}>
                <SelectTrigger className="mt-1.5 rounded-xl"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="hajj">Hajj</SelectItem>
                  <SelectItem value="umrah">Umrah</SelectItem>
                  <SelectItem value="visa_only">Visa Only</SelectItem>
                  <SelectItem value="ticket_only">Ticket Only</SelectItem>
                  <SelectItem value="accommodation_only">Accommodation Only</SelectItem>
                  <SelectItem value="visa_ticket">Visa + Ticket</SelectItem>
                  <SelectItem value="visa_accommodation">Visa + Accommodation</SelectItem>
                  <SelectItem value="accommodation_ticket">Accommodation + Ticket</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label className="text-sm font-bold text-[#334155]">Star Rating</Label>
              <Select value={form.starRating} onValueChange={(v) => setForm(f => ({ ...f, starRating: v }))}>
                <SelectTrigger className="mt-1.5 rounded-xl"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {[3, 4, 5].map(s => <SelectItem key={s} value={String(s)}>{s} Stars</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label className="text-sm font-bold text-[#334155]">Price (₦)</Label>
              <Input type="number" value={form.price} onChange={set("price")} required className="mt-1.5 rounded-xl" placeholder="5000000" />
            </div>
            <div>
              <Label className="text-sm font-bold text-[#334155]">Deposit Amount (₦)</Label>
              <Input type="number" value={form.depositAmount} onChange={set("depositAmount")} required className="mt-1.5 rounded-xl" placeholder="500000" />
            </div>
            <div>
              <Label className="text-sm font-bold text-[#334155]">Duration (days)</Label>
              <Input type="number" value={form.durationDays} onChange={set("durationDays")} required className="mt-1.5 rounded-xl" />
            </div>
            <div>
              <Label className="text-sm font-bold text-[#334155]">Package capacity</Label>
              <Input type="number" value={form.maxCapacity} onChange={set("maxCapacity")} required className="mt-1.5 rounded-xl" />
            </div>
            <div>
              <Label className="text-sm font-bold text-[#334155]">Departure Date</Label>
              <Input type="date" value={form.departureDate} onChange={set("departureDate")} required className="mt-1.5 rounded-xl" />
            </div>
            <div>
              <Label className="text-sm font-bold text-[#334155]">Return Date</Label>
              <Input type="date" value={form.returnDate} onChange={set("returnDate")} required className="mt-1.5 rounded-xl" />
            </div>
            <div className="sm:col-span-2">
              {required && <div className="mb-4"><FlightPlan cities={cities} names={airlines} change={setAirlines} missing={missing}/></div>}
              <Label className="text-sm font-bold text-[#334155]">Description</Label>
              <Textarea value={form.description} onChange={set("description")} rows={3} required className="mt-1.5 rounded-xl" />
              <PackageWriter form={form} id={initial?.id} apply={description=>setForm(prev=>({...prev,description}))}/>
            </div>
            <div className="sm:col-span-2">
              <Label className="text-sm font-bold text-[#334155]">Inclusions <span className="text-[#94A3B8] font-normal">(one per line)</span></Label>
              <Textarea value={form.inclusions} onChange={set("inclusions")} rows={5} className="mt-1.5 rounded-xl font-mono text-sm"
                placeholder={"5-Star Hotel Makkah\nReturn Flights\nVisa Processing\nGround Transportation"} />
            </div>

            {/* Countdown Timer */}
            <div className="sm:col-span-2 border border-[#E2E8F0] rounded-2xl p-4 bg-[#FAFBFF]">
              <div className="flex items-center justify-between mb-1">
                <div className="flex items-center gap-2">
                  <Timer className="w-4 h-4 text-[#FF3B00]" />
                  <Label className="text-sm font-bold text-[#334155] cursor-pointer" htmlFor="countdown-toggle">Countdown Timer</Label>
                </div>
                <Switch
                  id="countdown-toggle"
                  checked={form.countdownEnabled}
                  onCheckedChange={(v) => setForm(f => ({ ...f, countdownEnabled: v }))}
                />
              </div>
              <p className="text-[11px] text-[#94A3B8] mb-3">Show an urgency countdown on all public-facing package cards. Package registration will close when the timer expires.</p>
              {form.countdownEnabled && (
                <div className="space-y-3">
                  <div>
                    <Label className="text-xs font-bold text-[#334155]">Countdown Expires</Label>
                    <Input
                      type="datetime-local"
                      value={form.countdownExpiry}
                      onChange={set("countdownExpiry")}
                      className="mt-1.5 rounded-xl"
                      required={form.countdownEnabled}
                    />
                  </div>
                  <div>
                    <Label className="text-xs font-bold text-[#334155]">On Expiry</Label>
                    <Select
                      value={form.countdownAction}
                      onValueChange={(v) => setForm(f => ({ ...f, countdownAction: v as "disable" | "both" }))}
                    >
                      <SelectTrigger className="mt-1.5 rounded-xl text-sm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="disable">Auto-disable package (hide from public listings)</SelectItem>
                        <SelectItem value="both">Show "Registration Closed" badge + hide from listings</SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-[10px] text-[#94A3B8] mt-1.5">
                      {form.countdownAction === "both"
                        ? "Pilgrims will see a \"Registration Closed\" notice on this package, then it will be removed from listings."
                        : "Package will be automatically removed from public listings when the timer reaches zero."}
                    </p>
                  </div>
                </div>
              )}
            </div>

            {/* Per-Package Pricing Overrides */}
            <div className="sm:col-span-2 space-y-3 pt-4 border-t border-slate-200">
              <h4 className="text-sm font-semibold text-slate-700">Child / Infant Fare Overrides (Optional)</h4>
              <p className="text-xs text-slate-500">Full fare a child (2–11) or infant (0–1) pays for this package. Leave empty to use global site settings.</p>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-slate-600">Child Fare (₦)</label>
                  <input
                    type="number"
                    min={0}
                    value={pricingOverrides.childPrice ?? ""}
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      if (raw === "") {
                        setPricingOverrides(prev => ({ ...prev, childPrice: undefined }));
                        return;
                      }
                      const parsed = Number(raw);
                      if (Number.isFinite(parsed)) {
                        setPricingOverrides(prev => ({ ...prev, childPrice: Math.max(0, parsed) }));
                      }
                    }}
                    placeholder="Global default"
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="text-xs text-slate-600">Infant Fare (₦)</label>
                  <input
                    type="number"
                    min={0}
                    value={pricingOverrides.infantPrice ?? ""}
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      if (raw === "") {
                        setPricingOverrides(prev => ({ ...prev, infantPrice: undefined }));
                        return;
                      }
                      const parsed = Number(raw);
                      if (Number.isFinite(parsed)) {
                        setPricingOverrides(prev => ({ ...prev, infantPrice: Math.max(0, parsed) }));
                      }
                    }}
                    placeholder="Global default"
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm"
                  />
                </div>
              </div>

            </div>
          </div>
          <label className="flex cursor-pointer gap-3 rounded-xl border border-indigo-100 bg-[#F5F7FF] p-4 text-sm text-[#1C1F66]">
            <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-[#2D3199]" checked={published}
              onChange={e => setPublished(e.target.checked)} />
            <span><strong className="block">Publish package</strong>
              {published ? "Show on the website and in eligible booking chats. Registration deadlines still apply."
                : "Save as a draft. Only authorised staff can see it. Existing bookings are kept."}
            </span>
          </label>

          <div className="flex gap-3 justify-end pt-2">
            <Button type="button" variant="outline" onClick={onClose} className="rounded-xl">Cancel</Button>
            <Button type="submit" className="bg-[#2D3199] hover:bg-[#25297F] rounded-xl font-bold" disabled={isPending || missing}>
              {isPending ? "Saving..." : initial ? "Update Package" : "Create Package"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type PackageStats = { total: number; male: number; female: number; hasPassport: number; noPassport: number; paid: number; partial: number; unpaid: number };
type FilterKey = "total" | "male" | "female" | "passport" | "nopassport" | "paid" | "partial" | "unpaid";

type PilgrimRow = {
  hasPassport:boolean;
  flight?:{airline?:string|null;route?:string|null;outbound?:string|null}|null;
  passportExpiry?:string|null; email?:string|null; roomPreference?:string|null; specialRequests?:string|null;
  id: string; fullName?: string | null; reference?: string | null; gender?: string | null;
  passportNumber?: string | null; totalPrice: number; amountPaid: number; status: string;
  departureCity?: string | null; nationality?: string | null; phone?: string | null;
  user?: { email: string; fullName: string; phone?: string | null } | null;
};

async function fetchAllPilgrims(packageId: string, filterKey: FilterKey): Promise<PilgrimRow[]> {
  const params = new URLSearchParams({ exportAll: "true" });
  if (filterKey !== "total") params.set("filter", filterKey);
  const r = await fetch(`/api/admin/packages/${packageId}/pilgrims?${params}`, { credentials: "include" });
  if (!r.ok) throw new Error("Failed to fetch pilgrims");
  const data = await r.json();
  if(!Array.isArray(data.pilgrims)||data.total>data.pilgrims.length)throw new Error("Incomplete export");
  return data.pilgrims;
}

function getPayLabel(p: PilgrimRow) {
  if (p.totalPrice > 0 && p.amountPaid >= p.totalPrice) return "Fully Paid";
  if (p.amountPaid > 0) return "Partial";
  return "Unpaid";
}

function getPayStatus(p: PilgrimRow) {
  if (p.totalPrice > 0 && p.amountPaid >= p.totalPrice) return "paid";
  if (p.amountPaid > 0) return "partial";
  return "unpaid";
}

function slugify(s: string) {
  return s.replace(/\s+/g, "-").replace(/[^a-z0-9-]/gi, "").toLowerCase();
}

async function loadLogoDataUrl(): Promise<string | null> {
  try {
    const r = await fetch("/logo.png");
    if(!r.ok)return null;
    const blob = await r.blob();
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch { return null; }
}

function packageReport(rows:PilgrimRow[],label:string,name:string){
  const date=new Date().toLocaleDateString("en-CA",{timeZone:"Africa/Lagos"});
  const totals={paid:0,due:0};
  const data=rows.map((p,i)=>{
    const due=p.status==="cancelled"?0:Math.max(0,Math.round((p.totalPrice-p.amountPaid)*100)/100);
    totals.paid+=p.amountPaid;
    totals.due+=due;
    return [i+1,p.reference,p.fullName||p.user?.fullName,p.phone||p.user?.phone,p.passportNumber,p.passportExpiry,
      p.flight?.airline,p.flight?.outbound,p.departureCity,p.status,p.totalPrice,p.amountPaid,due,getPayLabel(p),
      p.gender,p.nationality,p.flight?.route,p.roomPreference,p.email||p.user?.email,p.specialRequests].map(x=>x??"");
  });
  const number=(amount:number)=>amount.toLocaleString("en-NG",{maximumFractionDigits:2});
  return {data,number,file:[name,label,date].map(slugify).join("-"),
    summary:[label,date,rows.length+" records","Paid NGN "+number(totals.paid),"Due NGN "+number(totals.due)].join("   |   "),
    headers:["#","Reference","Pilgrim","Phone","Passport","Expiry","Airline","Departure","From","Booking","Price","Paid","Due","Payment","Gender","Nationality","Route","Room","Email","Requests"]};
}

async function exportToExcel(rows:PilgrimRow[],label:string,name:string){
  const report=packageReport(rows,label,name);
  const {default:ExcelJS}=await import("exceljs");
  const book=new ExcelJS.Workbook();
  book.creator="Raudah Travel & Tours";
  const sheet=book.addWorksheet("Pilgrims",{views:[{state:"frozen",xSplit:3,ySplit:3}],
    pageSetup:{orientation:"landscape",fitToPage:true,fitToWidth:1,fitToHeight:0,printTitlesRow:"1:3"}});
  [5,19,28,18,15,13,18,15,14,15,16,16,16,14,11,15,24,14,28,32].forEach((width,i)=>sheet.getColumn(i+1).width=width);
  const fill=(argb:string)=>({type:"pattern" as const,pattern:"solid" as const,fgColor:{argb}});
  for(const [i,title] of ["RAUDAH   /   "+name,report.summary].entries()){
    sheet.mergeCells(i+1,1,i+1,report.headers.length);
    const cell=sheet.getCell(i+1,1);
    cell.value=title;
    cell.fill=fill(i?"FFFDECE4":"FF1C1F66");
    cell.font={bold:true,size:i?10:13,color:{argb:i?"FF1C1F66":"FFFFFFFF"}};
    cell.alignment={vertical:"middle",indent:1};
    sheet.getRow(i+1).height=i?21:28;
  }
  const header=sheet.addRow(report.headers);
  header.height=20;
  header.eachCell(cell=>{cell.fill=fill("FF2D3199");cell.font={size:10,bold:true,color:{argb:"FFFFFFFF"}}});
  for(const line of report.data){
    const row=sheet.addRow(line);
    row.eachCell((cell,col)=>{
      cell.fill=fill(row.number%2?"FFF2F4FC":"FFFFFFFF");
      cell.font={size:10,bold:col===3||col===13,color:{argb:col===13&&Number(cell.value)>0?"FFB33800":"FF1C1F66"}};
      cell.alignment={vertical:"middle",wrapText:[3,7,17,19,20].includes(col)};
      if(col>=11&&col<=13)cell.numFmt="#,##0.00";
    });
  }
  sheet.autoFilter={from:{row:3,column:1},to:{row:3,column:report.headers.length}};
  const url=URL.createObjectURL(new Blob([await book.xlsx.writeBuffer() as BlobPart],{type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}));
  const a=document.createElement("a");
  a.href=url;a.download=report.file+".xlsx";a.click();
  window.setTimeout(()=>URL.revokeObjectURL(url),30000);
}

async function exportToPDF(rows:PilgrimRow[],label:string,name:string,_isHajj:boolean){
  const report=packageReport(rows,label,name);
  const logo=await loadLogoDataUrl();
  const doc=new jsPDF({orientation:"landscape",unit:"mm",format:"a4"});
  const clean=(value:string|number)=>String(value).replace(/₦/g,"NGN ").replace(/[–—]/g,"-");
  const title=doc.setFontSize(14).splitTextToSize(clean(name),205);
  const bar=19+5*title.length;
  autoTable(doc,{
    startY:bar+12,margin:{top:bar+12,left:10,right:10,bottom:17},
    head:[report.headers.slice(0,13)],
    body:report.data.map(row=>row.slice(0,13).map(v=>typeof v==="number"?report.number(v):clean(v))),
    theme:"plain",rowPageBreak:"avoid",
    styles:{fontSize:7.5,cellPadding:1.7,textColor:[28,31,76],overflow:"linebreak",valign:"middle"},
    headStyles:{fillColor:[45,49,153],textColor:255,fontStyle:"bold"},
    alternateRowStyles:{fillColor:[242,244,252]},
    columnStyles:{2:{cellWidth:35,fontStyle:"bold"},10:{halign:"right"},11:{halign:"right"},12:{halign:"right",fontStyle:"bold"}},
  });
  const pages=doc.getNumberOfPages();
  for(let page=1;page<=pages;page++){
    doc.setPage(page);
    doc.setFillColor("#F46421").rect(0,0,297,1.5,"F");
    if(logo)doc.addImage(logo,"PNG",10,5,29,14);
    doc.setTextColor("#2D3199").setFont("helvetica","bold").setFontSize(9).text("RAUDAH    /    PACKAGE REGISTER",45,9);
    doc.setTextColor("#1C1F66").setFontSize(14).text(title,45,16);
    doc.setFontSize(8).text("CONFIDENTIAL",287,10,{align:"right"});
    doc.setFillColor("#EEF0FF").roundedRect(10,bar,277,9,2,2,"F");
    doc.setFontSize(9).text(clean(report.summary),14,bar+6);
    doc.setFillColor("#1C1F66").rect(0,198,297,12,"F");
    doc.setFont("helvetica","normal").setTextColor(255).setFontSize(8).text("contact@flyraudah.com.ng    |    www.flyraudah.com.ng",10,205);
    doc.text("Page "+page+" of "+pages,287,205,{align:"right"});
  }
  doc.save(report.file+".pdf");
}

const PAGE_SIZE = 50;

function PilgrimFilterView({
  packageId, pkgName, filterKey, filterLabel, count, accentColor, isHajj, onBack,
}: {
  packageId: string; pkgName: string; filterKey: FilterKey; filterLabel: string;
  count: number; accentColor: string; isHajj: boolean; onBack: () => void;
}) {
  const {toast}=useToast();
  const filterParam = filterKey === "total" ? "" : filterKey;
  const [exporting, setExporting] = useState<"excel" | "pdf" | null>(null);
  const [page, setPage] = useState(1);

  // Reset to page 1 whenever the filter changes
  useEffect(() => { setPage(1); }, [filterKey]);

  const { data, isLoading } = useQuery<{ pilgrims: PilgrimRow[]; total: number; totalPages: number }>({
    queryKey: ["pkg-pilgrims", packageId, filterParam, page],
    queryFn: async () => {
      const params = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE) });
      if (filterParam) params.set("filter", filterParam);
      const r = await fetch(`/api/admin/packages/${packageId}/pilgrims?${params}`, { credentials: "include" });
      if (!r.ok) throw new Error("Failed to fetch pilgrims");
      return r.json();
    },
  });

  const pilgrims    = data?.pilgrims   ?? [];
  const total       = data?.total      ?? count;
  const totalPages  = data?.totalPages ?? 1;
  const rangeStart  = (page - 1) * PAGE_SIZE + 1;
  const rangeEnd    = Math.min(page * PAGE_SIZE, total);

  const handleExcel = async () => {
    setExporting("excel");
    try {
      const all = await fetchAllPilgrims(packageId, filterKey);
      await exportToExcel(all, filterLabel, pkgName);
    } catch {toast({title:"Could not export the complete list. Please retry.",variant:"destructive"})} finally { setExporting(null); }
  };

  const handlePDF = async () => {
    setExporting("pdf");
    try {
      const all = await fetchAllPilgrims(packageId, filterKey);
      await exportToPDF(all, filterLabel, pkgName, isHajj);
    } catch {toast({title:"Could not export the complete list. Please retry.",variant:"destructive"})} finally { setExporting(null); }
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Sub-header */}
      <div className="flex items-center gap-2 px-4 py-3 border-b border-[#E2E8F0] bg-white shrink-0">
        <button onClick={onBack} className="flex items-center gap-1.5 text-sm font-bold text-[#2D3199] hover:text-[#1C1F66] transition-colors shrink-0">
          <ArrowLeft className="w-4 h-4" /> Back
        </button>
        <div className="flex items-center gap-2 flex-1 min-w-0 mx-1">
          <span className="text-sm font-black text-[#0F172A] truncate">{filterLabel}</span>
          <span className="text-xs font-black px-2 py-0.5 rounded-full text-white shrink-0"
                style={{ background: accentColor }}>{total}</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button onClick={handleExcel} disabled={isLoading || total === 0 || !!exporting}
            className="flex items-center gap-1 px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold rounded-lg transition-colors disabled:opacity-40">
            {exporting === "excel" ? <span className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin" /> : <Download className="w-3 h-3" />}
            Excel
          </button>
          <button onClick={handlePDF} disabled={isLoading || total === 0 || !!exporting}
            className="flex items-center gap-1 px-2.5 py-1.5 bg-[#FF3B00] hover:bg-[#CC2F00] text-white text-[11px] font-bold rounded-lg transition-colors disabled:opacity-40">
            {exporting === "pdf" ? <span className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin" /> : <Download className="w-3 h-3" />}
            PDF
          </button>
        </div>
      </div>

      {/* Paginated list */}
      {isLoading ? (
        <div className="p-4 space-y-2">{[...Array(6)].map((_, i) => <Skeleton key={i} className="h-12 rounded-xl" />)}</div>
      ) : pilgrims.length === 0 ? (
        <div className="flex flex-col items-center justify-center flex-1 text-[#94A3B8]">
          <Users className="w-10 h-10 mb-3 opacity-25" />
          <p className="font-semibold text-sm">No pilgrims match this filter</p>
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto bg-[#F8F9FF] px-4 py-2 space-y-1.5">
          {pilgrims.map((p, idx) => {
            const ps      = getPayStatus(p);
            const name    = p.fullName || p.user?.fullName || "Restricted details";
            const initials = name.split(" ").map((w: string) => w[0]).slice(0, 2).join("").toUpperCase();
            const rowNum  = rangeStart + idx;
            return (
              <div key={p.id ?? idx} className="flex items-center gap-3 bg-white rounded-xl border border-[#E2E8F0] px-3 py-2.5 hover:border-[#2D3199]/30 transition-colors">
                <span className="text-[10px] text-[#CBD5E1] font-bold w-6 shrink-0 text-right">{rowNum}</span>
                <div className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0 text-[10px] font-black text-white"
                     style={{ background: accentColor }}>
                  {initials}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-bold text-[#0F172A] truncate">{name}</p>
                  <p className="text-[10px] text-[#94A3B8] truncate">{p.reference ?? p.user?.email ?? "—"}</p>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {p.gender && (
                    <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded-full ${p.gender === "male" ? "bg-blue-50 text-blue-700" : "bg-pink-50 text-pink-700"}`}>
                      {p.gender === "male" ? "M" : "F"}
                    </span>
                  )}
                  <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded-full ${p.hasPassport ? "bg-slate-100 text-slate-600" : "bg-red-50 text-red-600"}`}>
                    {p.hasPassport ? "✓ Passport" : "No Passport"}
                  </span>
                  <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded-full ${
                    ps === "paid" ? "bg-emerald-50 text-emerald-700" : ps === "partial" ? "bg-amber-50 text-amber-700" : "bg-red-50 text-red-600"
                  }`}>
                    {ps === "paid" ? "Paid" : ps === "partial" ? "Partial" : "Unpaid"}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Pagination bar */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between px-4 py-2.5 border-t border-[#E2E8F0] bg-white shrink-0">
          <span className="text-[11px] text-[#64748B]">
            Showing <span className="font-bold text-[#0F172A]">{rangeStart}–{rangeEnd}</span> of <span className="font-bold text-[#0F172A]">{total.toLocaleString()}</span>
          </span>
          <div className="flex items-center gap-1">
            <button
              onClick={() => setPage(p => Math.max(1, p - 1))}
              disabled={page === 1}
              className="px-2.5 py-1 rounded-lg border border-[#E2E8F0] text-[11px] font-bold text-[#2D3199] disabled:opacity-30 hover:bg-[#F0F2FF] transition-colors"
            >← Prev</button>
            <span className="px-2 text-[11px] font-bold text-[#0F172A]">{page} / {totalPages}</span>
            <button
              onClick={() => setPage(p => Math.min(totalPages, p + 1))}
              disabled={page === totalPages}
              className="px-2.5 py-1 rounded-lg border border-[#E2E8F0] text-[11px] font-bold text-[#2D3199] disabled:opacity-30 hover:bg-[#F0F2FF] transition-colors"
            >Next →</button>
          </div>
        </div>
      )}
    </div>
  );
}

function PackageStatsDialog({ pkg, onClose }: { pkg: TravelPackage; onClose: () => void }) {
  const [activeFilter, setActiveFilter] = useState<FilterKey | null>(null);
  const isHajj = pkg.type === "hajj";
  const accentColor = isHajj ? "#2D3199" : "#FF3B00";

  const { data: stats, isLoading } = useQuery<PackageStats>({
    queryKey: ["pkg-stats", pkg.id],
    queryFn: async () => {
      const r = await fetch(`/api/admin/packages/${pkg.id}/stats`, { credentials: "include" });
      if (!r.ok) throw new Error("Failed to fetch package stats");
      return r.json();
    },
  });

  type StatRow = { key: FilterKey; label: string; value: number; badge: string };
  const statRows: StatRow[] = stats ? [
    { key: "total",      label: "Total number of pilgrims",   value: stats.total,       badge: "bg-[#2D3199]"   },
    { key: "male",       label: "Number of male pilgrims",    value: stats.male,        badge: "bg-blue-500"    },
    { key: "female",     label: "Number of female pilgrims",  value: stats.female,      badge: "bg-pink-500"    },
    { key: "passport",   label: "Passport",                   value: stats.hasPassport, badge: "bg-slate-600"   },
    { key: "nopassport", label: "They don't have a passport.", value: stats.noPassport, badge: "bg-[#FF3B00]"   },
    { key: "unpaid",     label: "No payment has been made.",  value: stats.unpaid,      badge: "bg-red-500"     },
    { key: "partial",    label: "Payment is being made.",     value: stats.partial,     badge: "bg-amber-500"   },
    { key: "paid",       label: "Payment is complete.",       value: stats.paid,        badge: "bg-emerald-500" },
  ] : [];

  const {toast}=useToast();
  const [exportingRowKey, setExportingRowKey] = useState<FilterKey | null>(null);

  const handleRowExportExcel = async (row: StatRow, e: React.MouseEvent) => {
    e.stopPropagation();
    setExportingRowKey(row.key);
    try {
      const pilgrims = await fetchAllPilgrims(pkg.id, row.key);
      await exportToExcel(pilgrims, row.label, pkg.name);
    } catch {toast({title:"Could not export the complete list. Please retry.",variant:"destructive"})} finally { setExportingRowKey(null); }
  };

  const activeRow = statRows.find(r => r.key === activeFilter);

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="sm:max-w-xl max-h-[90vh] overflow-hidden rounded-3xl p-0 flex flex-col">
        <DialogTitle className="sr-only">{pkg.name} — Package Stats</DialogTitle>

        {/* ── Gradient header ── */}
        <div className="relative shrink-0 overflow-hidden rounded-t-3xl"
             style={{ background: isHajj ? "linear-gradient(135deg, #12145C 0%, #2D3199 60%, #4C56B8 100%)" : "linear-gradient(135deg, #7C1B00 0%, #C23000 55%, #FF3B00 100%)" }}>
          <div className="absolute -top-4 -right-4 w-28 h-28 rounded-full opacity-[.08] bg-white" />
          <div className="absolute -bottom-8 left-1/3 w-40 h-40 rounded-full opacity-[.04] bg-white" />
          <div className="relative z-10 flex items-center justify-between gap-3 px-5 py-4">
            <div className="flex-1 min-w-0">
              <p className="text-white/55 text-[10px] font-black uppercase tracking-widest mb-1">{pkg.type} Package</p>
              <h2 className="text-lg font-black text-white leading-tight truncate">{pkg.name}</h2>
              <p className="text-white/50 text-xs mt-0.5">
                {new Date(pkg.departureDate).toLocaleDateString("en-GB", { day:"2-digit", month:"short", year:"numeric" })}
                {" · "}{pkg.durationDays}d · {pkg.currentBookings}/{pkg.maxCapacity} booked
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {stats && (
                <span className="text-lg font-black text-white bg-white/15 px-3 py-1 rounded-xl border border-white/20">
                  {stats.total}
                </span>
              )}
              <button onClick={onClose} className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-white/70 hover:text-white transition-all">
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>

        {/* ── Body ── */}
        <div className="flex-1 overflow-hidden flex flex-col min-h-0">
          {activeFilter && activeRow ? (
            <PilgrimFilterView
              packageId={pkg.id}
              pkgName={pkg.name}
              filterKey={activeFilter}
              filterLabel={activeRow.label}
              count={activeRow.value}
              accentColor={accentColor}
              isHajj={isHajj}
              onBack={() => setActiveFilter(null)}
            />
          ) : (
            <div className="flex-1 overflow-y-auto bg-white">
              {isLoading ? (
                <div className="p-4 space-y-1">
                  {[...Array(8)].map((_, i) => <Skeleton key={i} className="h-12 rounded-lg" />)}
                </div>
              ) : (
                <div>
                  {statRows.map((row, idx) => (
                    <div key={row.key}>
                      {/* Use div+role to avoid nested-button HTML error */}
                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => setActiveFilter(row.key)}
                        onKeyDown={(e) => e.key === "Enter" && setActiveFilter(row.key)}
                        className="w-full flex items-center gap-3 px-5 py-3.5 hover:bg-[#F8F9FF] transition-colors group cursor-pointer"
                      >
                        <span className="flex-1 text-sm font-semibold text-[#334155] group-hover:text-[#0F172A] transition-colors select-none">
                          {row.label}
                        </span>
                        <div className="flex items-center gap-2 shrink-0">
                          {/* Excel quick-export icon on hover */}
                          <button
                            onClick={(e) => handleRowExportExcel(row, e)}
                            title={`Quick export as Excel`}
                            disabled={exportingRowKey === row.key}
                            className="w-6 h-6 rounded-lg flex items-center justify-center text-[#CBD5E1] hover:text-emerald-600 hover:bg-emerald-50 transition-all opacity-0 group-hover:opacity-100 disabled:opacity-50"
                          >
                            {exportingRowKey === row.key
                              ? <span className="w-2.5 h-2.5 border-2 border-emerald-600 border-t-transparent rounded-full animate-spin" />
                              : <Download className="w-3 h-3" />}
                          </button>
                          <span className={`text-xs font-black text-white px-2.5 py-0.5 rounded-full min-w-[36px] text-center ${row.badge}`}>
                            {row.value}
                          </span>
                          <ChevronRight className="w-3.5 h-3.5 text-[#CBD5E1] group-hover:text-[#2D3199] transition-colors" />
                        </div>
                      </div>
                      {idx < statRows.length - 1 && <div className="h-px bg-[#F1F5F9] mx-5" />}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default function AdminPackages() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const { data, isLoading } = useListPackages({}, { query: { queryKey: getListPackagesQueryKey() } });
  const deletePackage = useDeletePackage();
  const updatePackage = useUpdatePackage();
  const actionLockRef = useRef(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [datesOpen, setDatesOpen] = useState(false);
  const [airlineEdit,setAirlineEdit]=useState<TravelPackage>();
  const [allocate,setAllocate]=useState<TravelPackage>();
  const [editing, setEditing] = useState<TravelPackage | null>(null);
  const [statsFor, setStatsFor] = useState<TravelPackage | null>(null);
  const [tab, setTab] = useState<"active" | "archived">("active");

  const allPackages = data?.packages || [];
  const cities = allPackages.filter(p => p.status !== "archived").flatMap(p => p.departureCities ?? []);
  const packages = allPackages.filter(p => tab === "archived" ? p.status === "archived" : p.status !== "archived");

  const handleDelete = (id: string) => {
    if (actionLockRef.current || deletePackage.isPending) return;
    actionLockRef.current = true;
    deletePackage.mutate({ id }, {
      onSuccess: () => { toast({ title: "Package deleted" }); invalidatePackageRelatedQueries(qc); },
      onError: (err: any) => {
        const msg = err?.data?.error || err?.data?.message || (err instanceof Error ? err.message : undefined);
        toast({ title: "Could not delete package", description: msg, variant: "destructive" });
      },
      onSettled: () => { actionLockRef.current = false; },
    });
  };

  const handleArchive = (pkg: TravelPackage) => {
    if (actionLockRef.current || updatePackage.isPending) return;
    actionLockRef.current = true;
    const isArchived = pkg.status === "archived";
    updatePackage.mutate({ id: pkg.id, data: { status: isArchived ? "draft" : "archived", isActive: false, expectedStatus: pkg.status, expectedActive: pkg.isActive } as any }, {
      onSuccess: () => {
        toast({ title: isArchived ? "Restored as draft" : "Package archived" });
        invalidatePackageRelatedQueries(qc);
      },
      onError: (err: any) => {
        const msg = err?.data?.error || err?.data?.message || (err instanceof Error ? err.message : undefined);
        toast({ title: "Error updating package", description: msg, variant: "destructive" });
      },
      onSettled: () => { actionLockRef.current = false; },
    });
  };

  const activeCount   = allPackages.filter(p => p.status !== "archived").length;
  const archivedCount = allPackages.filter(p => p.status === "archived").length;

  return (
    <div className="space-y-6" data-testid="page-admin-packages">

      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <p className="text-[#2D3199] text-xs font-bold uppercase tracking-widest mb-1">Management</p>
          <h1 className="text-2xl font-black text-[#0F172A]">Packages</h1>
          <p className="text-[#64748B] text-sm mt-0.5">Manage all Hajj & Umrah packages</p>
        </div>
        <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:gap-3">
          <button onClick={() => setDatesOpen(true)}
            className="flex min-h-11 items-center justify-center gap-1.5 px-1 py-2.5 text-xs sm:gap-2 sm:px-5 sm:text-sm bg-white border border-[#DCE3F0] hover:bg-slate-50 text-[#0F172A] font-bold rounded-2xl transition-colors shrink-0">
            <CalendarDays className="w-4 h-4 text-[#2D3199]" /> Flight Schedules
          </button>
          <button onClick={() => setCreateOpen(true)}
            className="flex min-h-11 items-center justify-center gap-1.5 px-1 py-2.5 text-xs sm:gap-2 sm:px-5 sm:text-sm bg-[#FF3B00] hover:bg-[#E03500] text-white font-bold rounded-2xl transition-colors shadow-[0_4px_16px_rgba(255,59,0,0.3)] shrink-0">
            <Plus className="w-4 h-4" /> New Package
          </button>
        </div>
      </div>

      {createOpen && <PackageFormDialog cities={cities} open={createOpen} onClose={() => setCreateOpen(false)} />}
      {airlineEdit && <EditAirlines cities={cities} pkg={airlineEdit} close={()=>setAirlineEdit(undefined)} saved={()=>{
        invalidatePackageRelatedQueries(qc);
        setAirlineEdit(undefined);
        toast({title:"Airline saved"});
      }}/>}
      {allocate && <AllocateFlights pkg={allocate} close={()=>setAllocate(undefined)}/>}
      <GlobalPackageDatesDialog packages={allPackages.filter(p=>p.status!=="archived" && needsAir(p.type))} edit={setAirlineEdit} open={datesOpen} onClose={() => setDatesOpen(false)} />
      {editing && <PackageFormDialog cities={cities} open={!!editing} onClose={() => setEditing(null)} initial={editing} />}
      {statsFor && <PackageStatsDialog pkg={statsFor} onClose={() => setStatsFor(null)} />}

      {/* Stats row */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        {[
          { label: "Total Packages",  value: allPackages.length,                                          color: "#2D3199" },
          { label: "Published", value: allPackages.filter(p => p.status === "active" && p.isActive).length,                                                  color: "#10B981" },
          { label: "Archived",        value: archivedCount,                                                color: "#94A3B8" },
          { label: "Total Capacity",  value: allPackages.filter(p=>p.status!=="archived").reduce((s,p)=>s+p.maxCapacity,0), color: "#F59E0B" },
        ].map(stat => (
          <div key={stat.label} className="bg-white rounded-2xl border border-[#DCE3F0] p-4 shadow-[0_2px_12px_rgba(45,49,153,0.04)]">
            <p className="text-2xl font-black" style={{ color: stat.color }}>{stat.value.toLocaleString()}</p>
            <p className="text-[#94A3B8] text-xs font-semibold uppercase tracking-widest mt-1">{stat.label}</p>
          </div>
        ))}
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 bg-[#F1F5F9] p-1 rounded-2xl w-fit">
        {([
          { id: "active",   label: "Current",  count: activeCount },
          { id: "archived", label: "Archived", count: archivedCount },
        ] as const).map(t => (
          <button key={t.id} onClick={() => setTab(t.id)}
            className={`flex items-center gap-2 px-5 py-2 rounded-xl text-sm font-bold transition-all ${
              tab === t.id ? "bg-white text-[#0F172A] shadow-sm" : "text-[#94A3B8] hover:text-[#64748B]"
            }`}>
            {t.id === "archived" && <Archive className="w-3.5 h-3.5" />}
            {t.label}
            <span className={`text-[10px] font-black px-1.5 py-0.5 rounded-full ${
              tab === t.id ? "bg-[#2D3199] text-white" : "bg-[#DCE3F0] text-[#64748B]"
            }`}>{t.count}</span>
          </button>
        ))}
      </div>

      {/* Package list */}
      {isLoading ? (
        <div className="space-y-4">{[...Array(3)].map((_, i) => <Skeleton key={i} className="h-36 rounded-2xl" />)}</div>
      ) : packages.length === 0 ? (
        <div className="flex flex-col items-center py-20 text-center bg-white rounded-2xl border border-dashed border-[#DCE3F0]">
          <div className="w-16 h-16 rounded-2xl bg-[#EEF0FF] flex items-center justify-center mb-4">
            {tab === "archived" ? <Archive className="w-7 h-7 text-[#2D3199]/40" /> : <Package className="w-7 h-7 text-[#2D3199]/40" />}
          </div>
          <p className="text-[#0F172A] font-bold mb-2">{tab === "archived" ? "No archived packages" : "No packages yet"}</p>
          <p className="text-[#94A3B8] text-sm mb-6">
            {tab === "archived" ? "Archived packages will appear here" : "Create your first Hajj or Umrah package"}
          </p>
          {tab === "active" && (
            <button onClick={() => setCreateOpen(true)}
              className="flex items-center gap-2 px-5 py-2.5 bg-[#2D3199] text-white font-bold rounded-xl">
              <Plus className="w-4 h-4" /> Create Package
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {packages.map((pkg) => {
            const fillPct = pkg.maxCapacity > 0 ? Math.min(100, (pkg.currentBookings / pkg.maxCapacity) * 100) : 0;
            const isHajj = pkg.type === "hajj";
            const isArchived = pkg.status === "archived";
            return (
              <div key={pkg.id}
                className={`bg-white rounded-2xl border shadow-[0_2px_12px_rgba(45,49,153,0.04)] overflow-hidden transition-shadow hover:shadow-[0_4px_24px_rgba(45,49,153,0.1)] ${isArchived ? "border-[#E2E8F0] opacity-75" : "border-[#DCE3F0]"}`}>
                <div className="flex items-stretch">
                  {/* Left accent */}
                  <div className={`w-1.5 shrink-0 ${isArchived ? "bg-[#CBD5E1]" : isHajj ? "bg-[#2D3199]" : "bg-[#FF3B00]"}`} />
                  <div className="flex-1 p-5">
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex-1 min-w-0">
                        {/* Badges */}
                        <div className="flex items-center gap-2 flex-wrap mb-2">
                          <span className={`text-[10px] px-2.5 py-1 rounded-full font-black uppercase tracking-wider ${isHajj ? "bg-[#EEF0FF] text-[#2D3199]" : "bg-[#FFF0ED] text-[#FF3B00]"}`}>
                            {pkg.type}
                          </span>
                          {isArchived ? (
                            <span className="text-[10px] px-2.5 py-1 rounded-full font-bold border bg-slate-100 text-slate-500 border-slate-200 flex items-center gap-1">
                              <Archive className="w-2.5 h-2.5" /> Archived
                            </span>
                          ) : (
                            <span className={`text-[10px] px-2.5 py-1 rounded-full font-bold border ${pkg.status === "active" && pkg.isActive ? "bg-emerald-50 text-emerald-700 border-emerald-200" : "bg-gray-100 text-gray-500 border-gray-200"}`}>
                              {pkg.status === "active" && pkg.isActive ? "Published" : "Draft"}
                            </span>
                          )}
                          <div className="flex items-center gap-0.5">
                            {[...Array(pkg.starRating)].map((_, i) => <Star key={i} className="w-3 h-3 fill-amber-400 text-amber-400" />)}
                          </div>
                        </div>

                        <h3 className="font-black text-[#0F172A] text-base mb-2">{pkg.name}</h3>
                        {!isArchived && needsAir(pkg.type) && (
                          <div className="mb-3 mt-2 space-y-2">
                            {!pkg.packageDates?.length && pkg.isActive && <p className="text-xs text-amber-800">Sales paused until an airline is available.</p>}
                            <div className="flex flex-wrap items-center gap-2">
                              {pkg.packageDates?.map(f=><span key={f.id} className="rounded-lg bg-indigo-50 px-2 py-1 text-xs font-semibold text-[#1C1F66]">{f.airline} {f.outboundRoute}</span>)}
                              <button onClick={()=>setAirlineEdit(pkg)} className="rounded-lg bg-[#2D3199] text-white px-3 py-2 text-xs font-bold">
                                {(pkg as FlightPackage).flightScheduleIds?.length?"Edit airline":"Add airline"}
                              </button>
                              {!!pkg.packageDates?.length && <button onClick={()=>setAllocate(pkg)} className="rounded-lg border border-indigo-200 bg-white px-3 py-2 text-xs font-bold text-[#2D3199]">Assign flights</button>}
                            </div>
                          </div>
                        )}
                        {hotelRatingConflict(pkg) && (
                          <p className="mb-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-900">
                            Review hotel stars. The rating differs from the inclusions and is hidden from travellers.
                          </p>
                        )}

                        {pkg.countdownEnabled && pkg.countdownExpiry && (
                          <div className="mb-3">
                            {pkg.isRegistrationClosed
                              ? <RegistrationClosedBanner variant="card" />
                              : <CountdownBanner expiry={pkg.countdownExpiry} variant="card" onExpired={pkg.countdownAction === "both" ? "show-closed" : "hide"} />}
                          </div>
                        )}

                        <div className="flex items-center gap-5 text-xs text-[#94A3B8] flex-wrap">
                          <span className="flex items-center gap-1.5"><CalendarDays className="w-3.5 h-3.5" />{new Date(pkg.departureDate).toLocaleDateString("en-GB")}</span>
                          <span className="flex items-center gap-1.5"><Users className="w-3.5 h-3.5" />{pkg.currentBookings}/{pkg.maxCapacity} booked</span>
                          <span className="flex items-center gap-1.5"><TrendingUp className="w-3.5 h-3.5" />{pkg.durationDays} days</span>
                        </div>

                        {/* Capacity bar */}
                        {!isArchived && (
                          <div className="mt-3">
                            <div className="flex items-center justify-between text-xs mb-1.5">
                              <span className="text-[#94A3B8]">Capacity</span>
                              <span className="font-bold" style={{ color: fillPct >= 90 ? "#EF4444" : fillPct >= 70 ? "#F59E0B" : "#10B981" }}>{fillPct.toFixed(0)}% filled</span>
                            </div>
                            <div className="h-1.5 bg-[#F1F5F9] rounded-full overflow-hidden">
                              <div className="h-full rounded-full transition-all"
                                style={{ width: `${fillPct}%`, background: fillPct >= 90 ? "#EF4444" : fillPct >= 70 ? "#F59E0B" : "#10B981" }} />
                            </div>
                          </div>
                        )}

                        {/* Inclusions preview */}
                        {pkg.inclusions.length > 0 && (
                          <div className="flex items-center gap-2 flex-wrap mt-3">
                            {pkg.inclusions.slice(0, 3).map((inc, i) => (
                              <span key={i} className="flex items-center gap-1 text-[10px] text-[#64748B] bg-[#F8F9FF] border border-[#DCE3F0] px-2 py-0.5 rounded-full">
                                <CheckCircle2 className="w-2.5 h-2.5 text-emerald-500" /> {inc}
                              </span>
                            ))}
                            {pkg.inclusions.length > 3 && <span className="text-[10px] text-[#94A3B8]">+{pkg.inclusions.length - 3} more</span>}
                          </div>
                        )}
                      </div>

                      {/* Right side */}
                      <div className="flex flex-col items-end gap-3 shrink-0">
                        <div className="text-right">
                          <p className="font-black text-[#0F172A] text-xl">₦{Number(pkg.price).toLocaleString()}</p>
                          <p className="text-[#94A3B8] text-xs">per person</p>
                        </div>
                        <div className="flex items-center gap-2">
                          {/* View stats */}
                          <button onClick={() => setStatsFor(pkg)}
                            className="flex items-center gap-1.5 h-9 px-3 rounded-xl bg-[#EEF0FF] hover:bg-[#E0E3FF] text-[#2D3199] text-xs font-bold transition-colors">
                            <Users className="w-3.5 h-3.5" /> Stats
                          </button>

                          {/* Edit (only non-archived) */}
                          {!isArchived && (
                            <button aria-label={`Edit ${pkg.name}`} onClick={() => setEditing(pkg)}
                              className="w-9 h-9 rounded-xl bg-[#F0F2FF] hover:bg-[#EEF0FF] flex items-center justify-center transition-colors">
                              <Edit2 className="w-4 h-4 text-[#2D3199]" />
                            </button>
                          )}

                          {/* Archive / Unarchive */}
                          <button onClick={() => handleArchive(pkg)}
                            title={isArchived ? "Restore as draft" : "Archive package"}
                            className={`w-9 h-9 rounded-xl flex items-center justify-center transition-colors ${
                              isArchived ? "bg-emerald-50 hover:bg-emerald-100" : "bg-amber-50 hover:bg-amber-100"
                            }`}>
                            {isArchived
                              ? <ArchiveRestore className="w-4 h-4 text-emerald-600" />
                              : <Archive className="w-4 h-4 text-amber-600" />
                            }
                          </button>

                          {/* Delete */}
                          <AlertDialog>
                            <AlertDialogTrigger asChild>
                              <button className="w-9 h-9 rounded-xl bg-red-50 hover:bg-red-100 flex items-center justify-center transition-colors">
                                <Trash2 className="w-4 h-4 text-red-500" />
                              </button>
                            </AlertDialogTrigger>
                            <AlertDialogContent className="rounded-3xl">
                              <AlertDialogHeader>
                                <AlertDialogTitle className="font-black text-[#0F172A]">Delete package?</AlertDialogTitle>
                                <AlertDialogDescription>This will permanently delete "{pkg.name}". This cannot be undone. Consider archiving instead.</AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogCancel className="rounded-xl">Cancel</AlertDialogCancel>
                                <AlertDialogAction onClick={() => handleDelete(pkg.id)} className="bg-destructive text-destructive-foreground rounded-xl">Delete</AlertDialogAction>
                              </AlertDialogFooter>
                            </AlertDialogContent>
                          </AlertDialog>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
