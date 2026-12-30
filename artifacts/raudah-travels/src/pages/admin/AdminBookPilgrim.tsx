import { useFollowups } from "@/components/BookingHelp";
import { JourneyStepper } from "@/components/nusuk/JourneyStepper";
import { portraitCrop, portraitAspect } from "@/lib/portrait";
import FlightSchedulePicker, { FlightSummary, PackageTravelDates } from "@/components/FlightSchedulePicker";
import AgentPicker, { type BookingAgent } from "@/components/booking/AgentPicker";
import { checkPayment, fullyPaid, loadPaystack, payBooking } from "@/lib/pilgrim-checkout";
import WalletApprovals from "@/components/booking/WalletApprovals";
import { uploadScannedImage } from "@/lib/upload";
import { useState, useEffect, useRef, useMemo } from "react";
import { uploadFile } from "@/lib/upload";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  CheckCircle2, ChevronRight, ChevronLeft, UserPlus, Package, User,
  CreditCard, BookOpen, Phone, Camera, FileText, Upload, X, AlertTriangle, Search,
  WifiOff, Wifi, Baby, AlertCircle, Loader2, Trash2, Users
} from "lucide-react";
import PassportScanner from "@/components/PassportScanner";
import BatchPassportUpload, { type BatchPilgrim } from "@/components/BatchPassportUpload";
import ChannelRegistrationCard from "@/components/ChannelRegistrationCard";
import { SpecialRequestSelector } from "@/components/booking/SpecialRequestSelector";
import { batchDetailsIssue, useBookingSchedule, childCategory, onlineRegistration, registrationDepartureCity, detectPilgrimType, childPricing, resolveChildFare, resolveTravellerFare } from "@/lib/package-registration";
import { roomPreference, parseSpecialRequestAddons, calculateSpecialRequestsTotal } from "@/lib/specialRequests";
import { useToast } from "@/hooks/use-toast";
import { Link } from "wouter";
import { useFormFieldConfig, validateRequiredFields } from "@/hooks/useFormFieldConfig";
import { useOnlineStatus } from "@/hooks/useOnlineStatus";
import ReactCrop, { type Crop } from "react-image-crop";
import "react-image-crop/dist/ReactCrop.css";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";

declare global {
  interface Window {
    PaystackPop?: new () => {
      resumeTransaction(
        accessCode: string,
        options?: {
          onSuccess?: (transaction: { reference: string }) => void;
          onCancel?: () => void;
          onError?: (error: Error) => void;
        }
      ): void;
    };
  }
}

interface PackageOption {
  id: string; name: string; type: string; price: number;
  departureDate: string; capacity: number; currentBookings: number; isRegistrationClosed?: boolean;
  packageDates?: any[];
  pricingOverrides?: { childPrice?: number; infantPrice?: number };
}

const STEPS = [
  { id: 1, label: "Package",  icon: Package },
  { id: 2, label: "Passport", icon: BookOpen },
  { id: 3, label: "Personal", icon: User },
  { id: 4, label: "Contact",  icon: Phone },
  { id: 5, label: "Payment",  icon: CreditCard },
];

const CIVILITY_OPTIONS = ["Mr", "Mrs", "Miss", "Dr", "Prof", "Alhaji", "Alhaja", "Mal.", "Hajiya"];
const GENDERS         = ["male", "female"];
const NATIONALITIES   = ["Nigerian", "Burkinabe", "Nigerien", "Ghanaian", "Senegalese", "Cameroonian", "Other"];
const MARITAL_STATUS  = ["Single", "Married", "Divorced", "Widowed"];
const LEVEL_OF_STUDY  = ["None", "Primary", "Secondary", "Tertiary", "Postgraduate"];

const ETHNIC_GROUPS = [
  "Hausa", "Fulani", "Yoruba", "Igbo", "Ijaw", "Kanuri",
  "Ibibio", "Tiv", "Edo", "Nupe", "Efik", "Itsekiri",
];

const PHONE_CODES = [
  { code: "+234", flag: "🇳🇬", label: "Nigeria" },
  { code: "+226", flag: "🇧🇫", label: "Burkina Faso" },
  { code: "+227", flag: "🇳🇪", label: "Niger" },
  { code: "+233", flag: "🇬🇭", label: "Ghana" },
  { code: "+221", flag: "🇸🇳", label: "Senegal" },
  { code: "+237", flag: "🇨🇲", label: "Cameroon" },
  { code: "+229", flag: "🇧🇯", label: "Benin" },
  { code: "+225", flag: "🇨🇮", label: "Côte d'Ivoire" },
  { code: "+966", flag: "🇸🇦", label: "Saudi Arabia" },
];

async function fetchPackages(): Promise<{ packages: PackageOption[] }> {
  const r = await fetch("/api/packages?status=active&limit=50", { credentials: "include" });
  if (!r.ok) throw new Error("Failed");
  return r.json();
}

async function submitPilgrim(data: any, scans: Map<string, Promise<unknown>>): Promise<{ booking: any; reference: string }> {
  // Reuse uploaded URLs on retries so the same registration has the same payload.
  async function upload(value: unknown, folder: "passports" | "photos") {
    if (typeof value !== "string" || !value.startsWith("data:")) return value;
    const key = folder + ":" + value;
    const pending = scans.get(key) ?? uploadScannedImage(value, folder);
    scans.set(key, pending);
    try { return await pending; }
    catch (error) { scans.delete(key); throw error; }
  }
  const [passportCopyUrl, profilePhotoUrl] = await Promise.all([
    upload(data.passportCopyUrl, "passports"),
    upload(data.profilePhotoUrl, "photos"),
  ]);
  const r = await fetch("/api/admin/book-pilgrim", {
    method: "POST", credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...data, passportCopyUrl, profilePhotoUrl }),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error || "Failed to create booking");
  return r.json();
}



function FileUploadBox({
  label, accept, value, onChange, previewType = "image", folder = "documents",
}: {
  label: string; accept: string; value: string; onChange: (v: string) => void; previewType?: "image" | "file"; folder?: "passports" | "photos" | "receipts" | "documents";
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    try {
      const url = await uploadFile(file, folder);
      onChange(url);
    } catch (err: any) {
      alert(err.message || "Upload failed");
    } finally {
      setUploading(false);
    }
    e.target.value = "";
  };

  const isImage = value && (value.startsWith("data:image") || /\.(jpg|jpeg|png|webp)$/i.test(value));
  const isPdf   = value && (value.startsWith("data:application/pdf") || /\.pdf$/i.test(value));

  return (
    <div>
      <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{label}</Label>
      <div className="mt-1">
        {value ? (
          <div className="rounded-xl border-2 border-[#2D3199] overflow-hidden bg-[#EEF0FF]">
            <div className="relative">
              {isImage && previewType === "image" ? (
                <img src={value} alt="preview" className="w-full h-32 object-cover" />
              ) : (
                <div className="flex items-center gap-3 p-4">
                  <FileText className="w-8 h-8 text-[#2D3199]" />
                  <div>
                    <p className="text-xs font-bold text-[#2D3199]">File uploaded</p>
                    <p className="text-[10px] text-[#64748B]">{isPdf ? "PDF document" : "Document"}</p>
                  </div>
                </div>
              )}
              <button
                type="button"
                onClick={() => { onChange(""); if (inputRef.current) inputRef.current.value = ""; }}
                className="absolute top-2 right-2 w-6 h-6 bg-white rounded-full flex items-center justify-center shadow border border-[#DCE3F0] hover:bg-red-50"
              >
                <X className="w-3 h-3 text-[#64748B]" />
              </button>
            </div>
            <div className="flex items-center gap-2 px-3 py-2 border-t border-[#C7CCF5] bg-[#EEF0FF]">
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                className="flex items-center gap-1.5 text-[10px] font-bold text-[#2D3199] hover:text-[#1C1F66] transition-colors"
              >
                <Upload className="w-3 h-3" />
                Change
              </button>
              <span className="text-[#C7CCF5] text-xs">·</span>
              <button
                type="button"
                onClick={() => { onChange(""); if (inputRef.current) inputRef.current.value = ""; }}
                className="flex items-center gap-1.5 text-[10px] font-bold text-red-500 hover:text-red-600 transition-colors"
              >
                <X className="w-3 h-3" />
                Remove
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            className="w-full rounded-xl border-2 border-dashed border-[#DCE3F0] hover:border-[#2D3199]/40 bg-[#F8FAFC] hover:bg-[#EEF0FF] transition-all p-5 flex flex-col items-center gap-2 text-center"
          >
            <Upload className="w-6 h-6 text-[#94A3B8]" />
            <span className="text-xs font-semibold text-[#64748B]">{uploading ? "Uploading…" : "Click to upload"}</span>
            <span className="text-[10px] text-[#94A3B8]">JPG or PNG up to 3 MB{accept.includes("pdf") && " · PDF under 2 MB"}</span>
          </button>
        )}
        <input ref={inputRef} type="file" accept={accept} onChange={handleFile} className="hidden" />
      </div>
    </div>
  );
}

function Divider({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-3 my-1">
      <div className="flex-1 h-px bg-[#F1F5F9]" />
      <span className="text-[10px] font-black uppercase tracking-widest text-[#94A3B8]">{label}</span>
      <div className="flex-1 h-px bg-[#F1F5F9]" />
    </div>
  );
}

function isPdfPassportUrl(url?: string | null): boolean {
  return Boolean(url && (/^data:application\/pdf/i.test(url) || /\.pdf(?:$|[?#])/i.test(url)));
}

function passportExpiryWarning(expiry: string): { type: "expired" | "soon" } | null {
  if (!expiry) return null;
  const d = new Date(expiry);
  const now = new Date();
  if (d < now) return { type: "expired" };
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() + 3);
  if (d <= cutoff) return { type: "soon" };
  return null;
}

function PassportExpiryAlert({ expiry }: { expiry: string }) {
  const w = passportExpiryWarning(expiry);
  if (!w) return null;
  const isExpired = w.type === "expired";
  const expiryStr = new Date(expiry).toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric" });
  return (
    <div className="rounded-2xl border-2 border-red-200 bg-gradient-to-br from-red-50 to-orange-50 p-5">
      <div className="flex gap-4">
        <div className="w-11 h-11 rounded-xl bg-red-100 border border-red-200 flex items-center justify-center flex-shrink-0">
          <AlertTriangle className="w-5 h-5 text-red-600" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="font-black text-red-800 text-sm uppercase tracking-wide mb-2">
            {isExpired ? "Passport Expired — Registration Blocked" : "Passport Expiring Soon — Registration Blocked"}
          </p>
          <p className="text-red-700 text-sm leading-relaxed">
            {isExpired
              ? `This passport expired on ${expiryStr}. An expired passport cannot be used for Hajj or Umrah visa applications.`
              : `This passport expires on ${expiryStr}, which is within 3 months from today.`
            }
            {" "}Saudi Arabia requires all passport holders to have a minimum of 6 months validity beyond the travel date. Additionally, visa processing can take several weeks — if a delay occurs, the pilgrim may be unable to travel.
          </p>
          <p className="text-red-600 text-xs mt-3 font-bold border-t border-red-200 pt-2">
            To proceed, the pilgrim must obtain a renewed or replacement passport before registration can continue.
          </p>
        </div>
      </div>
    </div>
  );
}

type PilgrimState = {
  civility: string; firstName: string; lastName: string;
  passportNumber: string; passportIssueDate: string; passportExpiry: string; passportIssuingAuthority: string;
  passportCopyUrl: string; profilePhotoUrl: string;
  dateOfBirth: string; placeOfBirth: string; gender: string; nationality: string;
  ethnicGroup: string; maritalStatus: string; levelOfStudy: string;
  visaNumber: string; partner: string; underCover: string; observation: string;
  phone: string; email: string; occupation: string; country: string; city: string; address: string;
};

const DEFAULT_PILGRIM: PilgrimState = {
  civility: "", firstName: "", lastName: "",
  passportNumber: "", passportIssueDate: "", passportExpiry: "", passportIssuingAuthority: "",
  passportCopyUrl: "", profilePhotoUrl: "",
  dateOfBirth: "", placeOfBirth: "", gender: "", nationality: "Nigerian",
  ethnicGroup: "", maritalStatus: "", levelOfStudy: "",
  visaNumber: "", partner: "", underCover: "", observation: "",
  phone: "", email: "", occupation: "", country: "Nigeria", city: "", address: "",
};

type BatchPilgrimWithAddons = BatchPilgrim & { specialRequestAddonIds?: string[] };

import { deskDraft } from "@/lib/deskDraft";

type DeskProps = { canTakePayment: boolean; staffId: string; canApproveCommission: boolean };

export default function AdminBookPilgrim(props: DeskProps) {
  const query = new URLSearchParams(window.location.search);
  const id = query.get("paidBookingId");
  const reference = query.get("reference") || query.get("trxref");
  if (props.canTakePayment && id && reference)
    return <DeskPaymentReturn key={id + reference} bookingId={id} reference={reference} />;
  return <RegistrationDesk {...props} />;
}

function DeskPaymentReturn({ bookingId, reference }: { bookingId: string; reference: string }) {
  const [status, setStatus] = useState("Checking payment…");
  useEffect(() => {
    let here = true;
    void checkPayment(bookingId, reference).then(({ settlement }) => {
      if (here) setStatus(fullyPaid(settlement) ? "Payment verified and booking fully paid"
        : settlement ? "Payment received. Review this booking with Finance." : "Payment verification pending");
    });
    return () => { here = false; };
  }, [bookingId, reference]);
  return <div className="mx-auto max-w-lg rounded-xl bg-white p-6 text-center">
    <h2 role="status" className="text-xl font-bold">{status}</h2>
    <p className="my-4 break-all">{reference}</p>
    <p>Return to the registration tab and select Check payment status.</p>
    <Button className="mt-4" onClick={() => window.location.reload()}>Check again</Button>
  </div>;
}

function RegistrationDesk({ canTakePayment, staffId, canApproveCommission }: DeskProps) {
  const draftKey = "admin_pilgrim_draft:" + staffId;
  const [waitForAgent, setWaitForAgent] = useState(false);
  const { toast } = useToast();
  const [step, setStep]     = useState(1);
  const [result, setResult] = useState<{ reference: string; bookingId: string; linked: string[]; failed: number } | null>(null);
  const [paidIds, setPaidIds] = useState<string[]>([]);
  const [paying, setPaying] = useState(false);
  const paymentLock = useRef(false);
  const registering = useRef(false);
  const registrationId = useRef("");
  const scans = useRef(new Map<string, Promise<unknown>>());
  const bookPilgrim = (data: Record<string, unknown>) => submitPilgrim(data, scans.current);
  const batchKeys = useRef(new Map<string, string>());
  function keyFor(person: string) {
    if (!batchKeys.current.has(person)) batchKeys.current.set(person, crypto.randomUUID());
    return batchKeys.current.get(person)!;
  }

  const [packageId, setPackageId] = useState("");
  const [packageDateId, setPackageDateId] = useState("");
  const [pilgrim, setPilgrim]     = useState<PilgrimState>(DEFAULT_PILGRIM);
  const [travel, setTravel]       = useState({
    departureCity: "", roomPreference: "Quad", specialRequests: "", specialRequestAddonIds: [] as string[],
  });
  const [pkgTab, setPkgTab]     = useState<"all" | "hajj" | "umrah" | "other">("all");
  const [pkgSearch, setPkgSearch] = useState("");
  const [phoneCode, setPhoneCode] = useState("+234");
  const [isRestored, setIsRestored] = useState(false);
  const [pilgrimType, setPilgrimType] = useState<"adult" | "child" | "infant">("adult");
  const [aiFields, setAiFields] = useState<string[]>([]);
  const [addingAgent, setAddingAgent] = useState(false);
  const [changingAgent, setChangingAgent] = useState(false);
  const [editingCommission, setEditingCommission] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [commissionReason, setCommissionReason] = useState("");
  const [customCommission, setCustomCommission] = useState<string>("");
  // Child / Infant entries for single mode
  const [childEntries, setChildEntries] = useState<Array<{
    id: string;
    type: "child" | "infant";
    firstName: string;
    lastName: string;
    dateOfBirth: string;
    gender: string;
    nationality: string;
    passportNumber: string;
    passportIssueDate: string;
    passportExpiry: string;
    passportCopyUrl: string;
    profilePhotoUrl: string;
    aiFields?: string[];
  }>>([]);
  const [batchMode, setBatchMode] = useState(false);
  const [batchPilgrims, setBatchPilgrims] = useState<BatchPilgrimWithAddons[]>([]);
  const [batchStep, setBatchStep] = useState<"upload" | "details" | "payment">("upload");
  const [batchActiveIndex, setBatchActiveIndex] = useState(0);
  const [batchCropTarget, setBatchCropTarget] = useState<{ index: number; imageUrl: string } | null>(null);
  const [batchCropLoadError, setBatchCropLoadError] = useState(false);
  const [batchCropState, setBatchCropState] = useState<any>(null);
  const [batchCropUploading, setBatchCropUploading] = useState(false);
  const batchCropLockRef = useRef(false);
  const batchCropImgRef = useRef<HTMLImageElement>(null);
  const qc = useQueryClient();

  const invalidateAfterBooking = (bookedCount = 0) => {
    if (bookedCount > 0 && packageId) {
      qc.setQueryData<{ packages: PackageOption[] }>(["packages-for-booking"], (prev) => {
        if (!prev?.packages) return prev;
        return {
          ...prev,
          packages: prev.packages.map((p) =>
            p.id === packageId && Number.isFinite(p.currentBookings)
              ? { ...p, currentBookings: p.currentBookings + bookedCount }
              : p,
          ),
        };
      });
    }
    void qc.invalidateQueries({ queryKey: ["/api/packages"] });
    void qc.invalidateQueries({ queryKey: ["packages-active"] });
    void qc.invalidateQueries({ queryKey: ["pkg-stats"] });
    void qc.invalidateQueries({ queryKey: ["/api/bookings"] });
    void qc.invalidateQueries({ queryKey: ["/api/payments"] });
    void qc.invalidateQueries({ queryKey: ["payments", "stats"] });
    void qc.invalidateQueries({ queryKey: ["payments", "outstanding"] });
    void qc.invalidateQueries({ queryKey: ["/api/admin/overview"] });
  };
  const [isBatchSubmitting, setIsBatchSubmitting] = useState(false);
  const [batchProgress, setBatchProgress] = useState(0);
  const [batchResults, setBatchResults] = useState<{ name: string; success: boolean; reference?: string; bookingId?: string; error?: string }[]>([]);
  const deskActive = useRef(false);
  const [pendingPayments, setPendingPayments] = useState<Record<string, { reference: string; url?: string }>>({});
  const [passportHistory, setPassportHistory] = useState<{
    found: boolean;
    normalizedPassport: string | null;
    previousCount: number;
    nextRegistrationNumber: number;
    ordinalLabel: string;
    latestRecord: {
      bookingId: string;
      reference: string | null;
      fullName: string | null;
      firstName: string | null;
      lastName: string | null;
      civility: string | null;
      gender: string | null;
      dateOfBirth: string | null;
      placeOfBirth: string | null;
      nationality: string | null;
      ethnicGroup: string | null;
      maritalStatus: string | null;
      levelOfStudy: string | null;
      phone: string | null;
      email: string | null;
      country: string | null;
      city: string | null;
      address: string | null;
      passportNumber: string | null;
      passportIssueDate: string | null;
      passportExpiry: string | null;
      passportIssuingAuthority: string | null;
      passportCopyUrl: string | null;
      profilePhotoUrl: string | null;
      packageName: string | null;
      packageType: string | null;
      status: string;
      createdAt: string;
    } | null;
    history: Array<{
      bookingId: string;
      reference: string | null;
      fullName: string | null;
      packageName: string | null;
      status: string;
      createdAt: string;
    }>;
  } | null>(null);
  const [passportHistoryLoading, setPassportHistoryLoading] = useState(false);
  const [passportDuplicateChoice, setPassportDuplicateChoice] = useState<"pending" | "reused" | "new">("pending");
  const { isOnline, wasOffline } = useOnlineStatus();

  // Soft duplicate passport detection — never blocks registration; shows previous record sneak peek + ordinal count (2nd, 3rd, 5th...)
  useEffect(() => {
    const cleaned = pilgrim.passportNumber.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
    if (cleaned.length < 5) {
      setPassportHistory(null);
      setPassportDuplicateChoice("pending");
      setPassportHistoryLoading(false);
      return;
    }
    setPassportHistory(null);
    setPassportDuplicateChoice("pending");
    let cancelled = false;
    setPassportHistoryLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(`/api/admin/passports/history?passport=${encodeURIComponent(cleaned)}`, {
          credentials: "include",
        });
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (cancelled) return;
        setPassportHistory(data?.found ? data : null);
        setPassportDuplicateChoice("pending");
      } catch {
        // Non-blocking lookup — never interrupt registration
      } finally {
        if (!cancelled) setPassportHistoryLoading(false);
      }
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [pilgrim.passportNumber]);

  const applyPreviousPilgrimRecord = () => {
    const rec = passportHistory?.latestRecord;
    if (!rec || passportHistory.normalizedPassport !== pilgrim.passportNumber.replace(/[^A-Za-z0-9]/g, "").toUpperCase()) return;
    const rawPhone = rec.phone || "";
    const matchedCode = PHONE_CODES.find((pc) => rawPhone.startsWith(pc.code));
    if (matchedCode) setPhoneCode(matchedCode.code);
    const localPhone = matchedCode ? rawPhone.slice(matchedCode.code.length).trim() : rawPhone.replace(/^\+234/, "").trim();
    const parts = (rec.fullName || "").trim().split(/\s+/);
    const fallbackFirst = rec.firstName || parts[0] || "";
    const fallbackLast = rec.lastName || parts.slice(1).join(" ") || "";
    if (rec.dateOfBirth) setPilgrimType(detectPilgrimType(rec.dateOfBirth));
    setPilgrim((prev) => ({
      ...prev,
      civility: rec.civility || prev.civility,
      firstName: fallbackFirst || prev.firstName,
      lastName: fallbackLast || prev.lastName,
      gender: rec.gender || prev.gender,
      dateOfBirth: rec.dateOfBirth || prev.dateOfBirth,
      placeOfBirth: rec.placeOfBirth || prev.placeOfBirth,
      nationality: rec.nationality || prev.nationality,
      ethnicGroup: rec.ethnicGroup || prev.ethnicGroup,
      maritalStatus: rec.maritalStatus || prev.maritalStatus,
      levelOfStudy: rec.levelOfStudy || prev.levelOfStudy,
      phone: localPhone || prev.phone,
      email: rec.email || prev.email,
      country: rec.country || prev.country,
      city: rec.city || prev.city,
      address: rec.address || prev.address,
      passportIssueDate: rec.passportIssueDate || prev.passportIssueDate,
      passportExpiry: rec.passportExpiry || prev.passportExpiry,
      passportIssuingAuthority: rec.passportIssuingAuthority || prev.passportIssuingAuthority,
    }));
    setPassportDuplicateChoice("reused");
    toast({
      title: `Loaded previous pilgrim info (${passportHistory.ordinalLabel})`,
      description: "Review the personal details. Upload current passport and photo files if needed.",
    });
  };

  // Restore draft on mount
  useEffect(() => {
    try {
      // An unscoped legacy draft cannot be attributed safely on a shared desk.
      const draft = deskDraft.getItem(draftKey);
      if (draft) {
        const parsed = JSON.parse(draft);
        if (parsed.packageId) setPackageId(parsed.packageId);
        if (parsed.packageDateId) setPackageDateId(parsed.packageDateId);
        if (parsed.pilgrim) setPilgrim({ ...DEFAULT_PILGRIM, ...parsed.pilgrim });
        if (parsed.travel) {
          setTravel({
            departureCity: "",
            roomPreference: "Quad",
            specialRequests: "",
            ...parsed.travel,
            specialRequestAddonIds: Array.isArray(parsed.travel.specialRequestAddonIds)
              ? parsed.travel.specialRequestAddonIds.filter((id: string) => id !== "vip_transport")
              : [],
          });
        }
        if (Number.isInteger(parsed.step) && parsed.step >= 1 && parsed.step <= 5) setStep(parsed.step);
        if (typeof parsed.registrationId === "string") registrationId.current = parsed.registrationId;
        if (parsed.phoneCode) setPhoneCode(parsed.phoneCode);
        if (parsed.pilgrimType) setPilgrimType(parsed.pilgrimType);
        if (parsed.childEntries) setChildEntries(parsed.childEntries);
        if (parsed.selectedAgentId) {
          setSelectedAgentId(parsed.selectedAgentId);
          setWaitForAgent(parsed.waitForAgent === true && canTakePayment);
          if (canApproveCommission && parsed.customCommission != null) {
            setCustomCommission(String(parsed.customCommission));
            setCommissionReason(parsed.commissionReason || "");
          }
        }
      }
    } catch (e) {
      // ignore
    }
    setIsRestored(true);
  }, []);

  // Save draft on changes
  useEffect(() => {
    if (!isRestored) return;
    if (step === 6 && result?.failed) return;
    try {
      if (step === 6) {
        deskDraft.removeItem(draftKey);
        return;
      }
      registrationId.current ||= crypto.randomUUID();
      deskDraft.setItem(draftKey, JSON.stringify({ registrationId: registrationId.current, packageId, packageDateId, pilgrim, travel, step, phoneCode, pilgrimType, childEntries, selectedAgentId, waitForAgent, commissionReason, customCommission }));
    } catch { /* Keep the in-memory form usable when storage is unavailable. */ }
  }, [packageId, packageDateId, pilgrim, travel, step, result?.failed, phoneCode, isRestored, pilgrimType, childEntries, selectedAgentId, waitForAgent, commissionReason, customCommission]);

  const { data: pkgData, isError: packageError, refetch: retryPackages } = useQuery({ queryKey: ["packages-for-booking"], queryFn: fetchPackages });

  const { data: agentsList, isError: agentsError, refetch: retryAgents } = useQuery({
    enabled: addingAgent || !!selectedAgentId,
    queryKey: ["admin-agents-list"],
    queryFn: async () => {
      const res = await fetch("/api/admin/agents-list", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch agents");
      return res.json();
    },
  });
  

  // Fetch room surcharges and child/infant pricing from admin settings
  const { data: pubSettings } = useQuery<Record<string, any>>({
    queryKey: ["public-settings"],
    queryFn: () => fetch("/api/public/settings").then(r => r.json()),
    staleTime: 60_000,
  });
  const defaultChildPricing = childPricing(pubSettings?.child_infant_pricing);

  const { data: appConfig } = useQuery<{ paystackPublicKey: string; paystackEnabled: boolean }>({
    queryKey: ["app-config"],
    queryFn: () => fetch("/api/config").then(r => r.json()),
    staleTime: 30000,
  });
  const paystackEnabled = appConfig?.paystackEnabled === true;
  const activeAgents: BookingAgent[] = Array.isArray(agentsList?.agents)
    ? agentsList.agents.filter((agent: BookingAgent) => agent?.status === "active" && agent.id)
    : [];
  const selectedAgent = activeAgents.find(agent => agent.id === selectedAgentId);
  function chooseAgent(id: string) {
    setAddingAgent(false);
    setChangingAgent(false);
    setSelectedAgentId(id);
    setWaitForAgent(false);
    setCustomCommission(""); setCommissionReason("");
    setEditingCommission(false);
  }
  const invalidCommission = !!selectedAgentId && customCommission !== "" && (!canApproveCommission || !commissionReason.trim() || !/^\d+(\.\d{1,2})?$/.test(customCommission));
  const agentIssue = addingAgent || changingAgent ? "Choose an agent or cancel the selection."
    : selectedAgentId && agentsError ? "Couldn’t verify the agent. Retry or remove the agent."
    : selectedAgentId && !agentsList ? "Checking agent…"
    : selectedAgentId && !selectedAgent ? "This agent is unavailable. Change or remove the agent."
    : invalidCommission ? "Enter a valid commission amount and approval reason." : "";
  const approvalRequested = Boolean(canTakePayment && selectedAgentId && waitForAgent);
  const canRegister = !agentIssue && isOnline && !!pkgData && !packageError && (!canTakePayment || paystackEnabled || approvalRequested);

  useEffect(() => {
    deskActive.current = true;
    if (canTakePayment) void loadPaystack();
    return () => { deskActive.current = false; };
  }, [canTakePayment]);
  const packages = useMemo(() => (pkgData?.packages ?? []).filter(p => !p.isRegistrationClosed && !(p.capacity > 0 && p.currentBookings >= p.capacity)), [pkgData]);
  const selectedPkg = packages.find(p => p.id === packageId);
  const schedule = useBookingSchedule(selectedPkg);
  const specialRequestAddons = useMemo(
    () => parseSpecialRequestAddons(pubSettings?.["special_request_addons"], selectedPkg?.name, selectedPkg?.type),
    [pubSettings?.["special_request_addons"], selectedPkg?.name, selectedPkg?.type],
  );

  // Calculate single mode total price
  // Child and infant prices are full fares (identical across website, admin, agent, chat, and upgrades).
  const childFare = resolveChildFare(selectedPkg?.pricingOverrides, defaultChildPricing, "child");
  const infantFare = resolveChildFare(selectedPkg?.pricingOverrides, defaultChildPricing, "infant");
  const travellerFare = (type: "adult" | "child" | "infant") =>
    selectedPkg ? resolveTravellerFare(Number(selectedPkg.price || 0), selectedPkg.pricingOverrides, defaultChildPricing, type) : 0;
  const singleBaseFare = travellerFare(pilgrimType);
  const selectedSingleAddons = travel.specialRequestAddonIds.filter(id => specialRequestAddons.some(item => item.enabled && item.id === id));
  const singleSpecialRequestsTotal = calculateSpecialRequestsTotal(specialRequestAddons, selectedSingleAddons);
  const singleSelectedAddonObjects = specialRequestAddons.filter(a => a.enabled && selectedSingleAddons.includes(a.id));
  const childrenTotalSingle = childEntries.reduce((sum, c) => {
    const t = c.dateOfBirth ? detectPilgrimType(c.dateOfBirth) : c.type;
    const actualType = t === "adult" ? c.type : t;
    return sum + travellerFare(actualType);
  }, 0);
  const singleTotalPrice = singleBaseFare + singleSpecialRequestsTotal + childrenTotalSingle;

  const hajjCount  = useMemo(() => packages.filter(p => p.type === "hajj").length,  [packages]);
  const umrahCount = useMemo(() => packages.filter(p => p.type === "umrah").length, [packages]);
  const otherCount = useMemo(() => packages.filter(p => p.type !== "hajj" && p.type !== "umrah").length, [packages]);

  const visiblePackages = useMemo(() => {
    let list = packages;
    if (pkgTab !== "all") {
      if (pkgTab === "other") {
        list = list.filter(p => p.type !== "hajj" && p.type !== "umrah");
      } else {
        list = list.filter(p => p.type === pkgTab);
      }
    }
    if (pkgSearch.trim()) {
      const q = pkgSearch.toLowerCase();
      list = list.filter(p => p.name.toLowerCase().includes(q));
    }
    return list;
  }, [packages, pkgTab, pkgSearch]);

  const aiClass = (k: string) => aiFields.includes(k) ? "border-emerald-500 bg-emerald-50/50 shadow-[0_0_0_2px_rgba(16,185,129,0.3)] text-emerald-950 transition-all focus:border-emerald-600" : "border-[#E2E8F0] bg-white";

  const set = (key: keyof PilgrimState) => (v: string) => {
    if (aiFields.includes(key as string)) setAiFields(prev => prev.filter(f => f !== key));
    setPilgrim(p => ({ ...p, [key]: v }));
  };
  const setInput = (key: keyof PilgrimState) =>
    (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set(key)(e.target.value);

  const addChildEntry = (type: "child" | "infant") => {
    setChildEntries(prev => [...prev, {
      id: crypto.randomUUID(), type, firstName: "", lastName: "", dateOfBirth: "",
      gender: "", nationality: "", passportNumber: "", passportIssueDate: "",
      passportExpiry: "", passportCopyUrl: "", profilePhotoUrl: ""
    }]);
  };
  const removeChildEntry = (id: string) => setChildEntries(prev => prev.filter(c => c.id !== id));
  const updateChildEntry = (id: string, updates: Partial<typeof childEntries[0]>) => {
    setChildEntries(prev => prev.map(c => c.id === id ? { ...c, ...updates } : c));
  };
  const childAiClass = (child: any, k: string) => child.aiFields?.includes(k) ? "border-emerald-500 bg-emerald-50/50 shadow-[0_0_0_2px_rgba(16,185,129,0.3)] text-emerald-950 transition-all focus:border-emerald-600" : "";

  const fieldsConfig = useFormFieldConfig();
  const requirePhone = useFollowups();
  const cfg = (name: string) => requirePhone && name === "phone" ? { ...fieldsConfig(name), visible: true, required: true } : fieldsConfig(name);
  const show = (name: string) => cfg(name).visible;
  const req  = (name: string) => cfg(name).visible && cfg(name).required;
  const lbl  = (name: string, label: string) => (
    <>{label}{req(name) && <span className="text-red-500 ml-0.5 font-black normal-case">*</span>}</>
  );

  const showIdentitySection   = show("civility") || show("gender") || show("firstName") || show("lastName") || show("dateOfBirth") || show("placeOfBirth") || show("nationality") || show("ethnicGroup");
  const showAdditionalSection = show("maritalStatus") || show("levelOfStudy") || show("partner") || show("underCover") || show("observation");

  const handlePaystackPayment = async (bookingId: string) => {
    const pending = pendingPayments[bookingId];
    if (!isOnline || !canTakePayment || paymentLock.current || (!pending && !paystackEnabled) || paidIds.includes(bookingId)) return;
    paymentLock.current = true;
    setPaying(true);
    let url: string | undefined;
    try {
      // Preserve all family and batch references in this tab during hosted checkout.
      const result = pending
        ? await checkPayment(bookingId, pending.reference)
        : await payBooking(bookingId, "", () => deskActive.current, href => { url = href; });
      if (!deskActive.current) return;
      if (!result) {
        toast({ title: "Checkout closed", description: "The booking is saved. Check its status before trying again." });
      } else if (fullyPaid(result.settlement)) {
        setPaidIds(ids => [...ids, bookingId]);
        invalidateAfterBooking();
      } else {
        setPendingPayments(prev => ({ ...prev, [bookingId]: {
          reference: result.reference, url: result.settlement ? undefined : url ?? pending?.url,
        } }));
        toast({ title: result.settlement ? "Booking needs review" : url ? "Open Paystack to continue" : "Payment verification pending",
          description: result.settlement ? "Payment received. Check the balance with Finance." : "Check payment status before paying again." });
      }
    } catch (err) {
      toast({ title: "Payment unavailable", description: err instanceof Error ? err.message : "Check the saved booking.", variant: "destructive" });
    } finally {
      paymentLock.current = false;
      setPaying(false);
    }
  };

  const bookMutation = useMutation({
    mutationFn: bookPilgrim,
    onSuccess: async (data) => {
      const linked: string[] = [];
      if (childEntries.length > 0) {
        const batchId = registrationId.current;
        for (const child of childEntries) {
          try {
            const childType = detectPilgrimType(child.dateOfBirth);
            const savedChild = await bookPilgrim({
              packageId,
              packageDateId: packageDateId || undefined,
              pilgrimCount: 1,
              fullName: `${child.firstName} ${child.lastName}`.trim(),
              firstName: child.firstName,
              lastName: child.lastName,
              dateOfBirth: child.dateOfBirth,
              gender: child.gender,
              nationality: child.nationality,
              passportNumber: child.passportNumber,
              passportIssueDate: child.passportIssueDate,
              passportExpiry: child.passportExpiry,
              passportCopyUrl: child.passportCopyUrl,
              profilePhotoUrl: child.profilePhotoUrl,
              phone: pilgrim.phone ? `${phoneCode}${pilgrim.phone}` : "",
              email: pilgrim.email,
              country: pilgrim.country,
              city: pilgrim.city,
              roomPreference: roomPreference(selectedSingleAddons),
              pilgrimType: childType === "adult" ? child.type : childType,
              parentBookingId: data.booking.id,
              registrationId: child.id,
              requestWalletApproval: approvalRequested,
              agentId: selectedAgentId || undefined,
              batchId,
              departureCity: registrationDepartureCity(selectedPkg?.packageDates, packageDateId, travel.departureCity),
              ...onlineRegistration,
            } as any);
            linked.push(savedChild.booking.id);
          } catch {
            // Report incomplete registrations without logging a child's personal data.
          }
        }
      }

      // Save the reference before opening Paystack. Cancellation resumes this
      // booking instead of sending the registration request again.
      const failed = childEntries.length - linked.length;
      if (failed) registering.current = false;
      setResult({ reference: data.reference, bookingId: data.booking.id, linked, failed });
      invalidateAfterBooking(1 + linked.length);
      setStep(6);
      const savedTotal = Number(data.booking?.totalPrice ?? (singleBaseFare + singleSpecialRequestsTotal));
      if (!failed && canTakePayment && !approvalRequested && savedTotal > 0) await handlePaystackPayment(data.booking.id);
    },
    onError: (error: Error) => {
      registering.current = false;
      toast({ title: "Failed to create booking", description: error.message, variant: "destructive" });
    },
  });

  const checkChildren = () => {
    const index = childEntries.findIndex(child => !child.firstName?.trim() || !child.lastName?.trim() || !childCategory(child.dateOfBirth));
    if (index < 0) return true;
    setStep(3);
    toast({ title: "Check child or infant " + (index + 1), description: "Enter both names and a valid date of birth for a traveller under 12.", variant: "destructive" });
    return false;
  };

  const handleFinish = () => {
    if (!checkChildren()) return;
    if (!selectedPkg || !schedule.valid(packageDateId)) {
      setStep(1);
      toast({ title: "Check your package and departure", description: "Choose an available package and flight before continuing.", variant: "destructive" });
      return;
    }
    if (req("firstName") && !pilgrim.firstName) { toast({ title: "First name is required", variant: "destructive" }); return; }
    if (req("lastName") && !pilgrim.lastName) { toast({ title: "Last name is required", variant: "destructive" }); return; }
    if (req("gender") && !pilgrim.gender) { toast({ title: "Sex is required", variant: "destructive" }); return; }
    if (req("phone") && !pilgrim.phone) { toast({ title: "Phone number is required", variant: "destructive" }); return; }
    if (registering.current || !canRegister) return;
    registering.current = true;
    bookMutation.mutate({
      packageId,
      packageDateId: packageDateId || undefined,
      ...pilgrim,
      phone: pilgrim.phone ? `${phoneCode}${pilgrim.phone}` : "",
      fullName: `${pilgrim.firstName} ${pilgrim.lastName}`.trim(),
      ...travel,
      roomPreference: roomPreference(selectedSingleAddons),
      specialRequestAddonIds: selectedSingleAddons,
      departureCity: registrationDepartureCity(selectedPkg?.packageDates, packageDateId, travel.departureCity),
      ...onlineRegistration,
      requestWalletApproval: approvalRequested,
      reusedPreviousProfile: passportDuplicateChoice === "reused",
      registrationId: registrationId.current ||= crypto.randomUUID(),
      totalPrice: singleTotalPrice,
      pilgrimType,
      agentId: selectedAgentId || undefined,
      commissionReason: customCommission ? commissionReason.trim() : undefined, customCommission: customCommission !== "" ? Number(customCommission) : undefined,
      customData: {
        childrenExtra: childrenTotalSingle,
        childrenCount: childEntries.length,
      },
    });
  };

  const handleNext = () => {
    if (step === 1) {
      if (!selectedPkg) {
        toast({ title: "Please select a package", variant: "destructive" }); return;
      }
      if (!schedule.valid(packageDateId)) {
        toast({ title: "Please select a flight schedule", variant: "destructive" }); return;
      }
    }
    if (step === 2) {
      const { valid, missingFields } = validateRequiredFields(cfg, pilgrim,
        ["passportNumber", "passportIssueDate", "passportExpiry", "passportIssuingAuthority", "passportCopyUrl", "profilePhotoUrl", "visaNumber"]);
      if (!valid) {
        toast({ title: "Required fields missing", description: missingFields.map(f => f.label).join(", "), variant: "destructive" }); return;
      }
      if (pilgrim.passportExpiry) {
        const expiryCheck = passportExpiryWarning(pilgrim.passportExpiry);
        if (expiryCheck) {
          toast({
            title: expiryCheck.type === "expired" ? "Passport is expired" : "Passport expiring too soon",
            description: "Please renew the passport before continuing registration.",
            variant: "destructive",
          });
          return;
        }
      }
    }
    if (step === 3) {
      if (!checkChildren()) return;
      const { valid, missingFields } = validateRequiredFields(cfg, pilgrim,
        ["firstName", "lastName", "dateOfBirth", "gender", "nationality", "placeOfBirth", "maritalStatus", "partner"]);
      if (!valid) {
        toast({ title: "Required fields missing", description: missingFields.map(f => f.label).join(", "), variant: "destructive" }); return;
      }
    }
    if (step === 4) {
      const { valid, missingFields } = validateRequiredFields(cfg, pilgrim,
        ["phone", "email", "country", "city", "address"]);
      if (!valid) {
        toast({ title: "Required fields missing", description: missingFields.map(f => f.label).join(", "), variant: "destructive" }); return;
      }
    }
    setStep(s => s + 1);
  };

  const resetForm = () => {
    registering.current = false;
    registrationId.current = "";
    batchKeys.current.clear();
    scans.current.clear();
    setPhoneCode("+234");
    setAiFields([]);
    setPaidIds([]);
    setPendingPayments({});
    try { deskDraft.removeItem(draftKey); } catch { /* Storage is optional. */ }
    setStep(1); setResult(null); setPackageId(""); setPackageDateId("");
    chooseAgent("");
    setPilgrim(DEFAULT_PILGRIM);
    setTravel({ departureCity: "", roomPreference: "Quad", specialRequests: "", specialRequestAddonIds: [] });
    setPilgrimType("adult");
    setChildEntries([]);
    setBatchMode(false); setBatchPilgrims([]); setBatchStep("upload");
    setIsBatchSubmitting(false); setBatchProgress(0); setBatchResults([]);
    setBatchCropTarget(null); setBatchActiveIndex(0);
  };

  const registerAnother = () => {
    registering.current = false;
    registrationId.current = "";
    batchKeys.current.clear();
    scans.current.clear();
    setPhoneCode("+234");
    setAiFields([]);
    setPaidIds([]);
    setPendingPayments({});
    chooseAgent("");
    // Keep the package but require a fresh agency choice for a new traveller.
    setResult(null);
    setPilgrim(DEFAULT_PILGRIM);
    setTravel(t => ({ ...t, specialRequests: "", specialRequestAddonIds: [] }));
    setPilgrimType("adult");
    setChildEntries([]);
    setBatchCropTarget(null); setBatchActiveIndex(0);
    setStep(selectedAgentId ? 1 : 2);
  };

  if (result || batchResults.length > 0) {
    const isBatch = batchResults.length > 0;
    const payAction = (id: string) => {
      if (!canTakePayment) return <span className="text-sm text-slate-600">Awaiting online payment</span>;
      if (paidIds.includes(id)) return <span className="text-sm font-semibold text-emerald-700">Payment verified</span>;
      const pending = pendingPayments[id];
      if (pending) return <div className="flex flex-wrap justify-center gap-2">
        {pending.url && <a className="rounded-lg bg-indigo-800 px-3 py-2 text-sm text-white" href={pending.url} target="_blank" rel="noopener noreferrer">Open Paystack</a>}
        <Button size="sm" disabled={paying || !isOnline} onClick={() => void handlePaystackPayment(id)}>Check payment status</Button>
        <Button variant="outline" size="sm" disabled={paying} onClick={() => setPendingPayments(old => {
          const next = { ...old }; delete next[id]; return next;
        })}>{pending.url ? "Start new checkout" : "Review payment options"}</Button>
      </div>;
      if (approvalRequested) return <span className="text-sm font-semibold text-indigo-900">Awaiting agent wallet payment</span>;
      return <Button size="sm" disabled={paying || !paystackEnabled || !isOnline} onClick={() => void handlePaystackPayment(id)}>Pay Online</Button>;
    };
    const successes = batchResults.filter(r => r.success);
    return (
      <div className="max-w-lg mx-auto text-center space-y-6 py-12" data-testid="page-admin-book-pilgrim">
        <div className="w-20 h-20 bg-emerald-100 rounded-full flex items-center justify-center mx-auto">
          <CheckCircle2 className="w-10 h-10 text-emerald-600" />
        </div>
        <div>
          <h2 className="text-2xl font-black text-[#0F172A]">
            {isBatch ? `${successes.length} Booking${successes.length !== 1 ? "s" : ""} Created!` : result?.failed ? "Family registration incomplete" : "Booking Created!"}
          </h2>
          <p className="text-[#64748B] mt-1">
            {isBatch
              ? `${successes.length} of ${batchResults.length} pilgrim(s) registered successfully`
              : result?.failed ? "The main booking is saved. Retry to finish registering the family." : "The pilgrim has been successfully registered"}
          </p>
        </div>
        {isBatch ? (
          <div className="bg-[#F0F2FF] rounded-2xl p-4 space-y-2 text-left">
            <p className="text-xs font-bold text-[#2D3199] uppercase tracking-widest mb-2">Batch Results</p>
            {batchResults.map((r, i) => (
              <div key={i} className={`flex flex-wrap items-center gap-2 text-sm ${r.success ? "text-emerald-700" : "text-red-600"}`}>
                {r.success ? <CheckCircle2 className="w-4 h-4 flex-shrink-0" /> : <AlertTriangle className="w-4 h-4 flex-shrink-0" />}
                <span className="font-medium">{r.name}</span>
                {r.reference && <span className="ml-auto font-mono text-xs text-[#64748B]">{r.reference}</span>}
                {r.bookingId && payAction(r.bookingId)}
                {r.error && <span className="ml-auto text-xs">{r.error}</span>}
              </div>
            ))}
          </div>
        ) : (
          <div className="bg-[#F0F2FF] rounded-2xl p-6">
            <p className="text-xs font-bold text-[#2D3199] uppercase tracking-widest mb-2">Reference Number</p>
            <p className="text-3xl font-black text-[#0F172A] font-mono">{result!.reference}</p>
            {!result?.failed && <div className="mt-3">{payAction(result!.bookingId)}</div>}
          </div>
        )}
        {!!result?.linked.length && !result.failed && !approvalRequested && <div className="space-y-2 text-sm">
          {result.linked.map((child, index) => <div key={child} className="flex items-center justify-between">
            Child or infant {index + 1}{payAction(child)}
          </div>)}
        </div>}
        {!!result?.failed && <Button disabled={bookMutation.isPending || !canRegister} onClick={handleFinish}>Retry family registration</Button>}
        {!!result?.failed && <p role="alert" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-950">
          {result.failed} child or infant registration(s) could not be confirmed. Retrying will reuse your saved booking references.
        </p>}
        {approvalRequested && !result?.failed && <WalletApprovals
          bookingIds={result ? [result.bookingId, ...result.linked] : successes.flatMap(r => r.bookingId ? [r.bookingId] : [])}
          onPaid={id => setPaidIds(prev => [...prev, id])} />}
        <div className="flex flex-col sm:flex-row gap-3">
          {!isBatch && !paying && !bookMutation.isPending && (
            <Button variant="outline" onClick={registerAnother} className="flex-1 rounded-xl border-[#DCE3F0]">
              <UserPlus className="w-4 h-4 mr-2" />
              Register Another for this Package
            </Button>
          )}
          <Button variant="outline" onClick={resetForm} disabled={paying || bookMutation.isPending} className="flex-1 rounded-xl border-[#DCE3F0]">
            Start New Booking
          </Button>
          <Link href="/admin/pilgrims" className="flex-1">
            <Button className="w-full bg-[#2D3199] hover:bg-[#1C1F66] text-white rounded-xl">View Pilgrims</Button>
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl" data-testid="page-admin-book-pilgrim">
      <div className="mb-6">
        <p className="text-[#2D3199] text-xs font-bold uppercase tracking-widest mb-1">Direct Registration</p>
        <h1 className="text-2xl font-black text-[#0F172A]">Register Pilgrim</h1>
        <p className="text-[#64748B] text-sm mt-0.5">Keep this tab open until you finish. Refreshing or signing out clears the draft.</p>
      </div>

      <ChannelRegistrationCard mode="staff" compact className="mb-4" />

      <div className="bg-white rounded-2xl border border-[#DCE3F0] p-6">
        {/* Offline/Online status */}
        {!isOnline && (
          <div className="flex items-center gap-2 bg-amber-50 border border-amber-200 rounded-lg p-3 mb-4">
            <WifiOff className="w-4 h-4 text-amber-600 flex-shrink-0" />
            <div>
              <p className="text-sm font-medium text-amber-800">No internet connection</p>
              <p className="text-xs text-amber-600">Keep this page open. You can submit when your connection returns.</p>
            </div>
          </div>
        )}
        {wasOffline && isOnline && (
          <div className="flex items-center gap-2 bg-green-50 border border-green-200 rounded-lg p-3 mb-4">
            <Wifi className="w-4 h-4 text-green-600 flex-shrink-0" />
            <p className="text-sm font-medium text-green-800">Connection restored ✓</p>
          </div>
        )}
        {step === 1 && canTakePayment && <div className="mb-5"><WalletApprovals /></div>}
        <div className="mb-5">
          <div className="hidden lg:block">
            <JourneyStepper steps={STEPS} current={step - 1} />
          </div>
          <div className="lg:hidden" aria-label="Registration progress">
            <p className="mb-2 text-sm font-bold text-[#1C1F66]">Step {step} of {STEPS.length} · {STEPS[step - 1]?.label}</p>
            <div className="flex gap-1.5">{STEPS.map(s => <span key={s.id} className={"h-1.5 flex-1 rounded-full " + (s.id <= step ? "bg-[#2D3199]" : "bg-slate-200")} />)}</div>
          </div>
        </div>
        {selectedPkg && step > 1 && !batchMode && <div className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-indigo-100 bg-indigo-50 px-4 py-3 text-sm font-semibold text-[#1C1F66] lg:sticky lg:top-2 lg:z-10">
          <span className="truncate" title={selectedPkg.name}>{selectedPkg.name}</span>
          <span className="shrink-0 tabular-nums">₦{singleTotalPrice.toLocaleString()}</span>
        </div>}
        {packageError && <div role="alert" className="my-3 rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
          Packages could not be loaded. <Button variant="link" onClick={() => void retryPackages()}>Try again</Button>
        </div>}

        {/* ── Step 1: Package ──────────────────────────────────────── */}
        {step === 1 && (
          <div className="space-y-4">
            <h2 className="font-black text-[#0F172A] text-lg">Select Package</h2>
            {/* Registration mode toggle */}
            <div className="flex rounded-xl bg-[#F1F5F9] p-1 gap-1">
              <button type="button" onClick={() => setBatchMode(false)}
                className={`px-4 py-2 rounded-lg text-xs font-bold transition-all ${!batchMode ? "bg-white text-[#2D3199] shadow-sm" : "text-[#64748B] hover:text-[#0F172A]"}`}>
                👤 Single Pilgrim
              </button>
              <button type="button" onClick={() => setBatchMode(true)}
                className={`px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${batchMode ? "bg-white text-[#2D3199] shadow-sm" : "text-[#64748B] hover:text-[#0F172A]"}`}>
                👥 Batch Registration (up to 10)
                <span className={`px-1.5 py-0.5 rounded text-[9px] uppercase tracking-wider ${batchMode ? "bg-[#2D3199]/10" : "bg-[#64748B]/10"}`}>Beta</span>
              </button>
            </div>

            {packages.length === 0 ? (
              <div className="text-center py-8 text-[#94A3B8]">
                <Package className="w-10 h-10 mx-auto mb-2" />
                <p>No active packages available</p>
              </div>
            ) : (
              <>
                {/* Tabs + Search row */}
                <div className="flex flex-col sm:flex-row gap-3">
                  {/* Tabs */}
                  <div className="flex max-w-full snap-x overflow-x-auto rounded-xl bg-[#F1F5F9] p-1 gap-1 [&>button]:min-h-11 [&>button]:shrink-0 [&>button]:snap-start">
                    {([
                      { key: "all",   label: "All",   count: packages.length },
                      { key: "hajj",  label: "Hajj",  count: hajjCount  },
                      { key: "umrah", label: "Umrah", count: umrahCount },
                      { key: "other", label: "Other Services", count: otherCount },
                    ] as const).map(tab => (
                      <button key={tab.key} onClick={() => setPkgTab(tab.key)}
                        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${pkgTab === tab.key ? "bg-white text-[#2D3199] shadow-sm" : "text-[#64748B] hover:text-[#2D3199]"}`}>
                        {tab.label}
                        <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-black ${pkgTab === tab.key ? (tab.key === "hajj" ? "bg-emerald-100 text-emerald-700" : tab.key === "umrah" ? "bg-blue-100 text-blue-700" : "bg-[#EEF0FF] text-[#2D3199]") : "bg-[#E2E8F0] text-[#94A3B8]"}`}>
                          {tab.count}
                        </span>
                      </button>
                    ))}
                  </div>
                  {/* Search */}
                  <div className="relative flex-1">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[#94A3B8]" />
                    <input
                      value={pkgSearch} onChange={e => setPkgSearch(e.target.value)}
                      placeholder="Search packages…"
                      className="w-full pl-9 pr-3 py-2 text-sm rounded-xl border border-[#DCE3F0] bg-white focus:outline-none focus:ring-2 focus:ring-[#2D3199]/20 focus:border-[#2D3199]"
                    />
                  </div>
                </div>

                {/* Package list */}
                {!pkgData ? (packageError ? null : <p role="status">Loading packages…</p>) : visiblePackages.length === 0 ? (
                  <div className="text-center py-8 text-[#94A3B8]">
                    <Package className="w-8 h-8 mx-auto mb-2" />
                    <p className="text-sm">No packages match your search</p>
                  </div>
                ) : (
                  <div className="space-y-2.5 max-h-[360px] overflow-y-auto pr-1">
                    {visiblePackages.map(pkg => (
                      <div key={pkg.id} onClick={() => {
                        if (packageId === pkg.id) return;
                        setPackageId(pkg.id);
                        setPackageDateId("");
                        setTravel(t => ({ ...t, departureCity: "", specialRequestAddonIds: [] }));
                        setBatchPilgrims(prev => prev.map(p => ({ ...p, packageDateId: "", specialRequestAddonIds: [] })));
                      }}
                        className={`cursor-pointer rounded-2xl border-2 p-4 transition-all ${packageId === pkg.id ? "border-[#2D3199] bg-[#EEF0FF]" : "border-[#DCE3F0] hover:border-[#2D3199]/30"}`}>
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 mb-1">
                              <span className="font-black text-[#0F172A] break-words min-w-0">{pkg.name}</span>
                              <span className={`shrink-0 text-[10px] px-2 py-0.5 rounded-full font-bold uppercase ${pkg.type === "hajj" ? "bg-emerald-100 text-emerald-700" : "bg-blue-100 text-blue-700"}`}>{pkg.type}</span>
                            </div>
                            <p className="text-xs text-[#64748B]">
                              {pkg.packageDates?.length ? "Choose a flight below" : "Departs " + pkg.departureDate}
                              {pkg.capacity > 0 && Number.isFinite(pkg.currentBookings) && <> · {pkg.capacity - pkg.currentBookings} slots left</>}
                            </p>
                          </div>
                          <div className="flex items-center justify-between sm:block sm:text-right shrink-0">
                            <p className="font-black text-[#2D3199] text-lg">₦{Number(pkg.price).toLocaleString()}</p>
                            {packageId === pkg.id && <CheckCircle2 className="w-5 h-5 text-[#2D3199] ml-auto mt-1" />}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {(schedule.required || packageDateId) && (
                  <div className="mt-4 border-t pt-4">
                    <FlightSchedulePicker key={packageId} optional={!schedule.required} dates={schedule.available} unavailableCities={schedule.unavailableCities} value={packageDateId} onChange={setPackageDateId} />
                  </div>
                )}
              </>
            )}

            <div className="mt-4 border-t border-slate-200 pt-2">
              {!addingAgent && !selectedAgentId ? (
                <button type="button" onClick={() => setAddingAgent(true)}
                  className="inline-flex min-h-11 items-center gap-2 rounded-lg text-sm font-semibold text-[#2D3199] hover:underline">
                  <UserPlus aria-hidden className="h-4 w-4" /> Add agent
                  <span className="font-normal text-slate-500">(optional)</span>
                </button>
              ) : (
                <div className="space-y-2 text-sm">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-800">Agent</span>
                    <button type="button" onClick={() => chooseAgent("")} className="min-h-10 font-medium text-[#2D3199] hover:underline">
                      {selectedAgentId ? "Remove agent" : "Cancel"}
                    </button>
                  </div>
                  {agentsError ? (
                    <p role="alert">Couldn’t load agents. <button type="button" className="font-semibold text-[#2D3199] underline" onClick={() => retryAgents()}>Retry</button></p>
                  ) : (
                    agentsList ? <AgentPicker agents={activeAgents} value={selectedAgentId} onSelect={chooseAgent} onEditing={setChangingAgent} />
                      : <p role="status">Loading agents…</p>
                  )}
                  {selectedAgent && !changingAgent && !agentsError && (
                    <>
                      {canTakePayment && (
                        <div className="rounded-xl border border-[#DCE3F0] bg-[#F8FAFF] p-3 space-y-2">
                          <p className="text-[11px] font-black uppercase tracking-wider text-[#1C1F66]">
                            How will this agency booking be paid?
                          </p>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <label
                              className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-2.5 transition-all ${
                                !waitForAgent
                                  ? "border-[#2D3199] bg-white ring-2 ring-[#2D3199]/15"
                                  : "border-[#DCE3F0] bg-white/70 hover:bg-white"
                              }`}
                            >
                              <input
                                type="radio"
                                name="agent-wallet-payment-mode"
                                className="mt-0.5 h-4 w-4 accent-[#2D3199] shrink-0"
                                checked={!waitForAgent}
                                onChange={() => setWaitForAgent(false)}
                              />
                              <span className="min-w-0">
                                <span className="block text-xs font-bold text-[#0F172A]">
                                  Pay Online (Paystack)
                                </span>
                                <span className="block text-[11px] text-slate-500 mt-0.5 leading-snug">
                                  Opens Paystack checkout immediately after booking for full online payment.
                                </span>
                              </span>
                            </label>
                            <label
                              className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-2.5 transition-all ${
                                waitForAgent
                                  ? "border-[#2D3199] bg-[#EEF0FF]/70 ring-2 ring-[#2D3199]/15"
                                  : "border-[#DCE3F0] bg-white/70 hover:bg-white"
                              }`}
                            >
                              <input
                                type="radio"
                                name="agent-wallet-payment-mode"
                                className="mt-0.5 h-4 w-4 accent-[#2D3199] shrink-0"
                                checked={waitForAgent}
                                onChange={() => setWaitForAgent(true)}
                              />
                              <span className="min-w-0">
                                <span className="block text-xs font-bold text-[#0F172A]">
                                  Request agent wallet approval
                                </span>
                                <span className="block text-[11px] text-slate-500 mt-0.5 leading-snug">
                                  Skips Paystack and alerts the agent to approve wallet deduction; click Charge Wallet once approved.
                                </span>
                              </span>
                            </label>
                          </div>
                        </div>
                      )}
                      {editingCommission || customCommission !== "" ? (
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <label htmlFor="agent-commission" className="text-slate-700">Commission (₦)</label>
                            <button type="button" className="min-h-10 font-semibold text-[#2D3199]" onClick={() => { setCustomCommission(""); setCommissionReason(""); setEditingCommission(false); }}>Use default</button>
                          </div>
                          <Input id="agent-commission" type="number" min="0" step="0.01" value={customCommission}
                            onChange={event => setCustomCommission(event.target.value)} placeholder="Enter amount" />
                          <Input aria-label="Commission approval reason" className="mt-2" maxLength={300}
                            value={commissionReason} onChange={e => setCommissionReason(e.target.value)}
                            placeholder="Reason for changing commission" />
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center justify-between gap-2 text-slate-600">
                          <span>Default commission · {selectedAgent.commissionType === "fixed"
                            ? "₦" + Number(selectedAgent.commissionRate).toLocaleString("en-NG")
                            : selectedAgent.commissionRate + "%"}</span>
                          {canApproveCommission && <button type="button" className="min-h-10 font-semibold text-[#2D3199] hover:underline"
                            onClick={() => setEditingCommission(true)}>Edit commission</button>}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ── Step 2: Passport (or Batch Upload) ──────────────────── */}
        {step === 2 && batchMode && (
          <div className="space-y-4">
              <h2 className="font-black text-[#0F172A] text-lg flex items-center gap-2">
                Batch Passport Upload
                <span className="bg-amber-100 text-amber-700 text-xs px-2 py-0.5 rounded-full font-bold ml-2 uppercase tracking-widest">Beta</span>
              </h2>
            <p className="text-sm text-[#64748B]">
              Upload passport images for multiple pilgrims. AI will extract details from each passport automatically.
            </p>
            {batchStep === "upload" && (
              <BatchPassportUpload
                maxPilgrims={10}
                formConfig={cfg}
                packageDates={schedule.available} unavailableCities={schedule.unavailableCities}
                initialPilgrims={batchPilgrims}
                defaultPackageDateId={packageDateId}
                onBatchReady={(pilgrims) => {
                  setBatchPilgrims(pilgrims.map(p => ({
                    ...p,
                    packageDateId: p.packageDateId || packageDateId || undefined,
                    specialRequestAddonIds: p.specialRequestAddonIds ?? [],
                  })));
                  setBatchActiveIndex(0);
                  setBatchStep("details");
                }}
                onCancel={() => {
                  setBatchPilgrims([]);
                  setBatchMode(false);
                  setStep(1);
                }}
              />
            )}

            {/* BATCH STEP: Details (Personal + Contact per pilgrim) */}
            {batchStep === "details" && batchPilgrims.length > 0 && (
              <div className="space-y-4">
                <p className="text-xs text-[#64748B]">Complete details for each pilgrim. Click a pilgrim tab to edit their info.</p>
                {/* Pilgrim selector tabs */}
                <div className="flex gap-2 flex-wrap">
                  {batchPilgrims.map((p, i) => {
                    const isComplete = !!(p.firstName && p.lastName && p.dateOfBirth && p.gender);
                    const isActive = batchActiveIndex === i;
                    const detType = detectPilgrimType(p.dateOfBirth);
                    return (
                      <button key={p.id} type="button" onClick={() => setBatchActiveIndex(i)}
                        className={`flex items-center gap-1.5 px-3 py-2 rounded-xl border-2 text-xs font-bold transition-all ${
                          isActive ? "border-[#2D3199] bg-[#EEF0FF] text-[#2D3199]"
                          : isComplete ? "border-emerald-300 bg-emerald-50 text-emerald-700"
                          : "border-[#DCE3F0] text-[#64748B] hover:border-[#2D3199]/30"
                        }`}>
                        {p.profilePhotoUrl && <img src={p.profilePhotoUrl} alt="" className="w-5 h-5 rounded-full object-cover" />}
                        <span>{i + 1}. {(p.firstName || p.lastName) ? `${p.firstName} ${p.lastName}`.trim() : "Pilgrim"}</span>
                        {detType !== "adult" && <span className="text-[9px] bg-amber-100 text-amber-700 px-1 rounded font-black uppercase">{detType}</span>}
                        <span>{isComplete ? "✓" : "●"}</span>
                      </button>
                    );
                  })}
                </div>

                {/* Active pilgrim editor */}
                {(() => {
                  const ap = batchPilgrims[batchActiveIndex];
                  if (!ap) return null;
                  const updateAP = (updates: Partial<BatchPilgrimWithAddons>) =>
                    setBatchPilgrims(prev => prev.map((p, i) => i === batchActiveIndex ? { ...p, ...updates } : p));

                  const detType = detectPilgrimType(ap.dateOfBirth);
                  const unitFare = travellerFare(detType);

                  return (
                    <div className="border border-[#E2E8F0] rounded-2xl p-4 space-y-3 bg-[#FAFBFF]">
                      <div className="flex items-center justify-between">
                        <h3 className="font-black text-[#1C1F66] text-sm">Pilgrim {batchActiveIndex + 1} of {batchPilgrims.length}</h3>
                        {ap.passportCopyUrl && !isPdfPassportUrl(ap.passportCopyUrl) ? (
                          <button type="button" onClick={() => { setBatchCropState(null); setBatchCropLoadError(false); setBatchCropTarget({ index: batchActiveIndex, imageUrl: ap.passportCopyUrl }); }}
                            className="flex items-center gap-1 text-xs font-bold text-[#2D3199] bg-[#EEF0FF] px-3 py-1.5 rounded-lg hover:bg-[#2D3199] hover:text-white transition-all">
                            ✂ Crop Profile Photo
                          </button>
                        ) : ap.passportCopyUrl && isPdfPassportUrl(ap.passportCopyUrl) ? (
                          <span className="text-[11px] font-medium text-[#64748B]">PDF uploaded — crop requires an image</span>
                        ) : null}
                      </div>
                      {ap.profilePhotoUrl && (
                        <div className="flex items-center gap-3">
                          <img src={ap.profilePhotoUrl} alt="Profile" className="w-14 h-14 rounded-full object-cover border-2 border-[#2D3199]/20" />
                          <p className="text-xs text-[#64748B]">Profile photo set{ap.passportCopyUrl ? " — click Crop to adjust" : ""}</p>
                        </div>
                      )}
                      <div className="grid grid-cols-2 gap-3">
                        {show("civility") && (
                          <div className="col-span-2"><label className="text-[10px] font-bold text-[#64748B] uppercase">Title</label>
                            <select className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.civility} onChange={e => updateAP({ civility: e.target.value })}>
                              <option value="">—</option>
                              {["Mr", "Mrs", "Miss", "Alhaji", "Hajiya", "Imam", "Dr", "Prof"].map(c => <option key={c} value={c}>{c}</option>)}
                            </select></div>
                        )}
                        <div><label className="text-[10px] font-bold text-[#64748B] uppercase">First Name *</label>
                          <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.firstName} onChange={e => updateAP({ firstName: e.target.value })} /></div>
                        <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Last Name *</label>
                          <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.lastName} onChange={e => updateAP({ lastName: e.target.value })} /></div>
                        <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Date of Birth *</label>
                          <input type="date" className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.dateOfBirth} onChange={e => updateAP({ dateOfBirth: e.target.value })} /></div>
                        <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Gender *</label>
                          <select className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.gender} onChange={e => updateAP({ gender: e.target.value })}>
                            <option value="">Select…</option><option value="male">Male</option><option value="female">Female</option>
                          </select></div>
                        {show("maritalStatus") && (
                          <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Marital Status</label>
                            <select className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.maritalStatus} onChange={e => updateAP({ maritalStatus: e.target.value })}>
                              <option value="">—</option>
                              {["Single", "Married", "Divorced", "Widowed"].map(s => <option key={s} value={s}>{s}</option>)}
                            </select></div>
                        )}
                        {show("nationality") && (
                          <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Nationality</label>
                            <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.nationality} onChange={e => updateAP({ nationality: e.target.value })} placeholder="Nigerian" /></div>
                        )}
                        {show("placeOfBirth") && (
                          <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Place of Birth</label>
                            <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.placeOfBirth} onChange={e => updateAP({ placeOfBirth: e.target.value })} placeholder="City / State" /></div>
                        )}
                        {show("ethnicGroup") && (
                          <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Ethnic Group</label>
                            <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.ethnicGroup} onChange={e => updateAP({ ethnicGroup: e.target.value })} placeholder="e.g. Hausa" /></div>
                        )}
                        {show("levelOfStudy") && (
                          <div className="col-span-2"><label className="text-[10px] font-bold text-[#64748B] uppercase">Level of Study</label>
                            <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.levelOfStudy} onChange={e => updateAP({ levelOfStudy: e.target.value })} placeholder="e.g. BSc, MSc…" /></div>
                        )}
                        
                        <div className="col-span-2"><p className="text-[10px] font-black text-[#2D3199] border-b border-[#2D3199]/10 pb-1 mt-2 mb-1">Passport Details</p></div>
                        {show("passportNumber") && (
                          <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Passport No.</label>
                            <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm font-mono" value={ap.passportNumber} onChange={e => updateAP({ passportNumber: e.target.value })} /></div>
                        )}
                        {show("passportExpiry") && (
                          <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Passport Expiry</label>
                            <input type="date" className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.passportExpiry} onChange={e => updateAP({ passportExpiry: e.target.value })} /></div>
                        )}
                        {show("passportIssueDate") && (
                          <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Date of Issue</label>
                            <input type="date" className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.passportIssueDate} onChange={e => updateAP({ passportIssueDate: e.target.value })} /></div>
                        )}
                        {show("passportIssuingAuthority") && (
                          <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Issuing Authority</label>
                            <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.passportIssuingAuthority} onChange={e => updateAP({ passportIssuingAuthority: e.target.value })} placeholder="e.g. Immigration" /></div>
                        )}
                        {show("visaNumber") && (
                          <div className="col-span-2"><label className="text-[10px] font-bold text-[#64748B] uppercase">N° Visa</label>
                            <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm font-mono" value={ap.visaNumber} onChange={e => updateAP({ visaNumber: e.target.value })} placeholder="Visa number" /></div>
                        )}

                        <div className="col-span-2"><p className="text-[10px] font-black text-[#2D3199] border-b border-[#2D3199]/10 pb-1 mt-2 mb-1">Contacts & Address</p></div>
                        {show("phone") && (
                          <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Phone</label>
                            <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.phone} onChange={e => updateAP({ phone: e.target.value })} placeholder="080…" /></div>
                        )}
                        {show("email") && (
                          <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Email</label>
                            <input type="email" className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.email} onChange={e => updateAP({ email: e.target.value })} /></div>
                        )}
                        {show("country") && (
                          <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Country</label>
                            <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.country} onChange={e => updateAP({ country: e.target.value })} placeholder="Nigeria" /></div>
                        )}
                        {show("city") && (
                          <div><label className="text-[10px] font-bold text-[#64748B] uppercase">City</label>
                            <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.city} onChange={e => updateAP({ city: e.target.value })} /></div>
                        )}
                        {show("occupation") && (
                          <div className="col-span-2"><label className="text-[10px] font-bold text-[#64748B] uppercase">Occupation</label>
                            <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.occupation} onChange={e => updateAP({ occupation: e.target.value })} placeholder="e.g. Teacher" /></div>
                        )}
                        {show("address") && (
                          <div className="col-span-2"><label className="text-[10px] font-bold text-[#64748B] uppercase">Address</label>
                            <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.address} onChange={e => updateAP({ address: e.target.value })} placeholder="Full residential address" /></div>
                        )}

                        <div className="col-span-2"><p className="text-[10px] font-black text-[#2D3199] border-b border-[#2D3199]/10 pb-1 mt-2 mb-1">Preferences & Other</p></div>
                        <div className="col-span-2">
                          <SpecialRequestSelector
                            addons={specialRequestAddons}
                            selectedIds={ap.specialRequestAddonIds || []}
                            onChange={(nextIds) => updateAP({ specialRequestAddonIds: nextIds })}
                            compact
                          />
                        </div>
                        {(schedule.required || ap.packageDateId) && (
                          <div className="col-span-2 min-w-0">
                            <FlightSchedulePicker key={ap.id} optional={!schedule.required} dates={schedule.available} unavailableCities={schedule.unavailableCities} value={ap.packageDateId}
                              onChange={id => updateAP({ packageDateId: id })} />
                          </div>
                        )}
                        {show("underCover") && (
                          <div className="col-span-2"><label className="text-[10px] font-bold text-[#64748B] uppercase">Under Cover</label>
                            <input className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm" value={ap.underCover} onChange={e => updateAP({ underCover: e.target.value })} placeholder="e.g. RAUDAH FUNTUA" /></div>
                        )}
                        {show("observation") && (
                          <div className="col-span-2"><label className="text-[10px] font-bold text-[#64748B] uppercase">Observation</label>
                            <textarea rows={2} className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-sm resize-none" value={ap.observation} onChange={e => updateAP({ observation: e.target.value })} placeholder="Any notes…" /></div>
                        )}

                        {detType !== "adult" && (
                          <div className="col-span-2 bg-amber-50 border border-amber-200 rounded-xl p-3 space-y-2">
                            <p className="text-xs font-black text-amber-700 uppercase">{detType === "infant" ? "👶 Infant" : "🧒 Child"} — Separate Booking</p>
                            <p className="text-xs text-amber-700 font-semibold">
                              {detType === "infant" ? "Infant" : "Child"} fare: ₦{unitFare.toLocaleString()}{selectedAgentId ? " (before agency discounts)" : ""}
                            </p>
                            <div><label className="text-[10px] font-bold text-[#64748B] uppercase">Link to Parent (optional)</label>
                              <select className="w-full mt-1 px-3 py-2 rounded-xl border border-[#DCE3F0] text-xs" value={ap.partner} onChange={e => updateAP({ partner: e.target.value })}>
                                <option value="">None / Add later</option>
                                {batchPilgrims.filter((_, j) => j !== batchActiveIndex).map((pp) => (
                                  <option key={pp.id} value={`${pp.firstName} ${pp.lastName}`.trim()}>{`${pp.firstName} ${pp.lastName}`.trim() || "Pilgrim"}</option>
                                ))}
                              </select></div>
                          </div>
                        )}
                      </div>
                      <div className="flex gap-2 pt-2 border-t border-[#F1F5F9]">
                        <Button type="button" variant="outline" onClick={() => setBatchStep("upload")} className="rounded-xl text-xs font-bold h-9">← Back to Passports</Button>
                        {batchActiveIndex > 0 && (
                          <Button type="button" variant="outline" onClick={() => setBatchActiveIndex(i => Math.max(0, i - 1))} className="rounded-xl text-xs font-bold h-9">← Prev</Button>
                        )}
                        <div className="flex-1" />
                        {batchActiveIndex < batchPilgrims.length - 1 ? (
                          <Button type="button" onClick={() => setBatchActiveIndex(i => i + 1)} className="rounded-xl text-xs font-black h-9 bg-[#2D3199] text-white">Next →</Button>
                        ) : (
                          <Button type="button" onClick={() => {
                            const issue = batchDetailsIssue(batchPilgrims, cfg);
                            if (issue) {
                              setBatchActiveIndex(issue.index);
                              toast({ title: "Check traveller " + (issue.index + 1), description: issue.message, variant: "destructive" });
                              return;
                            }
                            {
                              const missingDate = batchPilgrims.find(p => !schedule.valid(p.packageDateId));
                              if (missingDate) {
                                const idx = batchPilgrims.indexOf(missingDate);
                                setBatchActiveIndex(idx);
                                toast({ title: "Flight schedule required", description: `Please select a flight schedule for pilgrim ${idx + 1}.`, variant: "destructive" });
                                return;
                              }
                            }
                            setBatchStep("payment");
                          }} className="rounded-xl text-xs font-black h-9 bg-[#FF3B00] text-white">Continue to Payment →</Button>
                        )}
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}

            {/* BATCH STEP: Payment per pilgrim */}
            {batchStep === "payment" && batchPilgrims.length > 0 && (
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <h3 className="font-black text-[#1C1F66] text-sm">Payment — {batchPilgrims.length} Pilgrim{batchPilgrims.length !== 1 ? "s" : ""}</h3>
                  <Button type="button" variant="outline" disabled={isBatchSubmitting} onClick={() => { setBatchActiveIndex(batchPilgrims.length - 1); setBatchStep("details"); }} className="rounded-xl text-xs font-bold h-8">← Back to Details</Button>
                </div>
                <p className="text-sm text-slate-600">{approvalRequested ? "Each booking needs a separate approval in the agent’s Wallet." : !canTakePayment ? "Bookings will be saved for online payment by an authorized colleague." : paystackEnabled ? "Pay the full balance of each booking separately after registration." : "Online payment is currently unavailable."}</p>
                {batchPilgrims.map((p, i) => {
                  const detType = detectPilgrimType(p.dateOfBirth);
                  const unitFare = travellerFare(detType);
                  const validBatchAddons = (p.specialRequestAddonIds || []).filter(id =>
                    specialRequestAddons.some(a => a.enabled && a.id === id),
                  );
                  const specialReqTotal = calculateSpecialRequestsTotal(specialRequestAddons, validBatchAddons);
                  const selectedBatchAddons = specialRequestAddons.filter(a => a.enabled && validBatchAddons.includes(a.id));
                  const totalPrice = unitFare + specialReqTotal;
                  return (
                    <div key={p.id} className="border border-[#E2E8F0] rounded-2xl p-4 space-y-3 bg-white">
                      <div className="flex items-center gap-3">
                        {p.profilePhotoUrl && <img src={p.profilePhotoUrl} alt="" className="w-10 h-10 rounded-full object-cover" />}
                        <div className="flex-1">
                          <p className="font-black text-[#1C1F66] text-sm">{i + 1}. {`${p.firstName} ${p.lastName}`.trim() || "Pilgrim"}</p>
                          <p className="text-xs text-[#64748B]">{specialRequestAddons.some(item => item.id === "two_person_room") ? roomPreference(validBatchAddons) + " room" : "No room included"}{detType !== "adult" ? ` · ${detType}` : ""}</p>
                          {selectedBatchAddons.length > 0 && (
                            <p className="text-[11px] font-semibold text-[#2D3199] mt-0.5">
                              Add-ons: {selectedBatchAddons.map(a => a.name).join(", ")}
                            </p>
                          )}
                        </div>
                        <div className="text-right">
                          <p className="font-black text-[#2D3199]">₦{totalPrice.toLocaleString()}</p>
                          {detType !== "adult" && <p className="text-[10px] text-amber-600">{detType === "infant" ? "Infant" : "Child"} fare: ₦{unitFare.toLocaleString()}</p>}
                          {specialReqTotal > 0 && <p className="text-[10px] font-semibold text-[#F46421]">+₦{specialReqTotal.toLocaleString()} add-ons</p>}
                        </div>
                      </div>
                      <p className="text-sm font-semibold text-[#2D3199]">{approvalRequested ? "Agent wallet · Approval required" : "Pay Online"}</p>
                    </div>
                  );
                })}
                {isBatchSubmitting && (
                  <div className="mt-2">
                    <div className="flex items-center gap-2 text-sm font-bold text-[#2D3199]"><Loader2 className="w-4 h-4 animate-spin" />Creating {batchProgress}/{batchPilgrims.length}...</div>
                    <div className="w-full bg-[#E2E8F0] rounded-full h-2 mt-2"><div className="bg-[#2D3199] h-2 rounded-full transition-all" style={{ width: `${(batchProgress / batchPilgrims.length) * 100}%` }} /></div>
                  </div>
                )}
                <Button type="button" disabled={isBatchSubmitting || !canRegister} onClick={async () => {
                  if (registering.current || !canRegister) return;
                  const invalidFlight = batchPilgrims.findIndex(p => !schedule.valid(p.packageDateId));
                  if (!selectedPkg || invalidFlight >= 0) {
                    setBatchActiveIndex(Math.max(0, invalidFlight));
                    setBatchStep("details");
                    toast({ title: "Check the flight schedules", description: "Select an available departure for each traveller.", variant: "destructive" });
                    return;
                  }
                  registering.current = true;
                  setIsBatchSubmitting(true); setBatchProgress(0);
                  const batchId = keyFor("batch");
                  const results: { name: string; success: boolean; reference?: string; bookingId?: string; error?: string }[] = [];
                  for (let i = 0; i < batchPilgrims.length; i++) {
                    const p = batchPilgrims[i];
                    setBatchProgress(i + 1);
                    const detType = detectPilgrimType(p.dateOfBirth);
                    const validBatchAddons = (p.specialRequestAddonIds || []).filter(id =>
                      specialRequestAddons.some(a => a.enabled && a.id === id),
                    );
                    try {
                      const data = await bookPilgrim({
                        packageId, packageDateId: p.packageDateId || undefined,
                        agentId: selectedAgentId || undefined, commissionReason: customCommission ? commissionReason.trim() : undefined, customCommission: customCommission === "" ? undefined : Number(customCommission),
                        civility: p.civility, firstName: p.firstName, lastName: p.lastName,
                        fullName: `${p.firstName} ${p.lastName}`.trim(),
                        passportNumber: p.passportNumber, passportIssueDate: p.passportIssueDate,
                        passportExpiry: p.passportExpiry, passportIssuingAuthority: p.passportIssuingAuthority,
                        dateOfBirth: p.dateOfBirth, placeOfBirth: p.placeOfBirth, gender: p.gender,
                        nationality: p.nationality, maritalStatus: p.maritalStatus, occupation: p.occupation,
                        ethnicGroup: p.ethnicGroup, levelOfStudy: p.levelOfStudy, visaNumber: p.visaNumber,
                        partner: p.partner, underCover: p.underCover, observation: p.observation,
                        passportCopyUrl: p.passportCopyUrl, profilePhotoUrl: p.profilePhotoUrl,
                        phone: p.phone, email: p.email, country: p.country, city: p.city, address: p.address,
                        roomPreference: roomPreference(validBatchAddons),
                        departureCity: registrationDepartureCity(selectedPkg?.packageDates, p.packageDateId, p.departureCity),
                        specialRequestAddonIds: validBatchAddons,
                        ...onlineRegistration, pilgrimType: detType, batchId,
                        registrationId: keyFor("row-" + p.id), requestWalletApproval: approvalRequested,
                      });
                      results.push({ name: `${p.firstName} ${p.lastName}`, success: true, reference: data.reference, bookingId: data.booking.id });
                    } catch (err: any) {
                      results.push({ name: `${p.firstName} ${p.lastName}`, success: false, error: err.message || "Failed" });
                    }
                  }
                  setIsBatchSubmitting(false);
                  registering.current = false;
                  const successes = results.filter(r => r.success);
                  if (successes.length > 0) { invalidateAfterBooking(successes.length); setBatchResults(results); setStep(6); }
                  const failures = results.filter(r => !r.success);
                  if (failures.length > 0) toast({ title: `${failures.length} booking(s) failed`, description: failures.map(f => f.name).join(", "), variant: "destructive" });
                }} className="w-full bg-[#FF3B00] hover:bg-[#CC2E00] text-white rounded-xl font-black h-11">
                  <UserPlus className="w-4 h-4 mr-2" />
                  {isBatchSubmitting ? `Creating ${batchProgress}/${batchPilgrims.length}…` : `Create ${batchPilgrims.length} Booking${batchPilgrims.length !== 1 ? "s" : ""}`}
                </Button>
              </div>
            )}
          </div>
        )}
        {step === 2 && !batchMode && (
          <div className="space-y-4">
            <h2 className="font-black text-[#0F172A] text-lg mb-4">Passport Details</h2>

            <PassportScanner values={pilgrim}
              onExtracted={data => {
                const extracted: string[] = [];
                if (data.firstName) extracted.push("firstName");
                if (data.lastName) extracted.push("lastName");
                if (data.passportNumber) extracted.push("passportNumber");
                if (data.passportIssueDate) extracted.push("passportIssueDate");
                if (data.passportExpiry) extracted.push("passportExpiry");
                if (data.dateOfBirth) extracted.push("dateOfBirth");
                if (data.gender) extracted.push("gender");
                if (data.nationality) extracted.push("nationality");
                if (data.dateOfBirth) setPilgrimType(detectPilgrimType(data.dateOfBirth));
                setAiFields(prev => Array.from(new Set([...prev, ...extracted])));
                setPilgrim(prev => ({
                  ...prev,
                  firstName:             data.firstName        || prev.firstName,
                  lastName:              data.lastName         || prev.lastName,
                  passportNumber:        data.passportNumber   || prev.passportNumber,
                  passportIssueDate:     data.passportIssueDate || prev.passportIssueDate,
                  passportExpiry:        data.passportExpiry   || prev.passportExpiry,
                  dateOfBirth:           data.dateOfBirth      || prev.dateOfBirth,
                  gender:                data.gender           || prev.gender,
                  nationality:           data.nationality      || prev.nationality,
                  passportCopyUrl:       data.passportImageDataUrl || prev.passportCopyUrl,
                }));
              }}
              onProfilePhoto={dataUrl => {
                setPilgrim(prev => ({ ...prev, profilePhotoUrl: dataUrl }));
              }}
            />

            <PassportExpiryAlert expiry={pilgrim.passportExpiry} />
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {show("passportNumber") && (
                <div className="md:col-span-2">
                  <div className="flex items-center justify-between gap-2">
                    <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("passportNumber", "Passport Number")}</Label>
                    {passportHistoryLoading && (
                      <span className="text-[11px] text-[#64748B] font-medium">Checking previous records…</span>
                    )}
                    {!passportHistoryLoading && passportHistory?.found && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 border border-amber-300 px-2.5 py-0.5 text-[11px] font-extrabold text-amber-900">
                        ⚑ Flagged · {passportHistory.ordinalLabel}
                      </span>
                    )}
                  </div>
                  <Input value={pilgrim.passportNumber} onChange={setInput("passportNumber")}
                    placeholder="e.g. A12345678" className={`mt-1 rounded-xl font-mono ${aiClass("passportNumber")}`} />

                  {passportHistory?.found && passportHistory.latestRecord && (
                    <div
                      role="status"
                      className="mt-3 rounded-2xl border-2 border-amber-300 bg-gradient-to-br from-amber-50 via-white to-indigo-50/40 p-4 space-y-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="inline-flex items-center rounded-full bg-amber-500 px-2.5 py-0.5 text-[11px] font-black text-white uppercase tracking-wide">
                              {passportHistory.ordinalLabel}
                            </span>
                            <span className="text-xs font-black text-amber-950">
                              Returning Pilgrim Detected ({passportHistory.previousCount} prior {passportHistory.previousCount === 1 ? "booking" : "bookings"})
                            </span>
                          </div>
                          <p className="text-xs text-slate-600 mt-1">
                            This passport is already on file. You can proceed normally — this booking will be flagged as their{" "}
                            <strong className="text-amber-900">{passportHistory.ordinalLabel}</strong>.
                          </p>
                        </div>
                      </div>

                      {/* Previous record sneak peek */}
                      <div className="rounded-xl border border-amber-200/80 bg-white p-3 grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
                        <div>
                          <span className="text-[10px] font-bold uppercase text-slate-400 block">Previous Name</span>
                          <span className="font-bold text-slate-900">{passportHistory.latestRecord.fullName || "—"}</span>
                        </div>
                        <div>
                          <span className="text-[10px] font-bold uppercase text-slate-400 block">Phone</span>
                          <span className="font-semibold text-slate-800">{passportHistory.latestRecord.phone || "—"}</span>
                        </div>
                        <div>
                          <span className="text-[10px] font-bold uppercase text-slate-400 block">DOB / Sex</span>
                          <span className="font-semibold text-slate-800 capitalize">
                            {passportHistory.latestRecord.dateOfBirth || "—"}
                            {passportHistory.latestRecord.gender ? ` · ${passportHistory.latestRecord.gender}` : ""}
                          </span>
                        </div>
                        <div>
                          <span className="text-[10px] font-bold uppercase text-slate-400 block">Last Booking</span>
                          <span className="font-mono font-bold text-[#2D3199]">
                            {passportHistory.latestRecord.reference || "—"}
                          </span>
                          {passportHistory.latestRecord.packageName && (
                            <span className="block text-[10px] text-slate-500 truncate">{passportHistory.latestRecord.packageName}</span>
                          )}
                        </div>
                      </div>

                      {passportDuplicateChoice === "reused" ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-emerald-50 border border-emerald-200 px-3 py-2 text-xs text-emerald-900">
                          <span className="font-bold">
                            ✓ Using previous pilgrim details · Flagged as {passportHistory.ordinalLabel}
                          </span>
                          <button
                            type="button"
                            onClick={() => setPassportDuplicateChoice("new")}
                            className="font-bold underline text-emerald-800 hover:text-emerald-950"
                          >
                            Switch to manual entry
                          </button>
                        </div>
                      ) : passportDuplicateChoice === "new" ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-indigo-50 border border-indigo-200 px-3 py-2 text-xs text-indigo-900">
                          <span className="font-bold">
                            Continuing with new details · Flagged as {passportHistory.ordinalLabel}
                          </span>
                          <button
                            type="button"
                            onClick={applyPreviousPilgrimRecord}
                            className="font-bold underline text-[#2D3199]"
                          >
                            Use previous info instead
                          </button>
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          <Button
                            type="button"
                            size="sm"
                            onClick={applyPreviousPilgrimRecord}
                            className="rounded-xl bg-[#2D3199] hover:bg-[#1C1F66] text-white text-xs font-bold h-9 px-3.5"
                          >
                            Use Previous Pilgrim Info
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => setPassportDuplicateChoice("new")}
                            className="rounded-xl border-amber-300 bg-white hover:bg-amber-50 text-amber-950 text-xs font-bold h-9 px-3.5"
                          >
                            Continue With New Details
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
              {show("passportIssueDate") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("passportIssueDate", "Date of Issue")}</Label>
                  <Input type="date" value={pilgrim.passportIssueDate} onChange={setInput("passportIssueDate")} className={`mt-1 rounded-xl ${aiClass("passportIssueDate")}`} />
                </div>
              )}
              {passportExpiryWarning(pilgrim.passportExpiry) && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("passportExpiry", "Expiration Date")}</Label>
                  <Input type="date" value={pilgrim.passportExpiry} onChange={setInput("passportExpiry")} className={`mt-1 rounded-xl ${aiClass("passportExpiry")}`} />
                </div>
              )}
              {show("passportIssuingAuthority") && (
                <div className="md:col-span-2">
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("passportIssuingAuthority", "Issuing Authority")}</Label>
                  <Input value={pilgrim.passportIssuingAuthority} onChange={setInput("passportIssuingAuthority")}
                    placeholder="e.g. Nigeria Immigration Service" className="mt-1 rounded-xl" />
                </div>
              )}
              {show("visaNumber") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("visaNumber", "N° Visa")}</Label>
                  <Input value={pilgrim.visaNumber} onChange={setInput("visaNumber")}
                    placeholder="Visa number" className="mt-1 rounded-xl font-mono" />
                </div>
              )}
            </div>
            {(show("passportCopyUrl") || show("profilePhotoUrl")) && <Divider label="Documents" />}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {show("passportCopyUrl") && (
                <FileUploadBox
                  label={req("passportCopyUrl") ? "Passport Copy *" : "Passport Copy"}
                  accept="image/*,.pdf"
                  value={pilgrim.passportCopyUrl}
                  onChange={set("passportCopyUrl")}
                  previewType="image"
                  folder="passports"
                />
              )}
              {show("profilePhotoUrl") && (
                <FileUploadBox
                  label={req("profilePhotoUrl") ? "Profile Picture *" : "Profile Picture"}
                  accept="image/*"
                  value={pilgrim.profilePhotoUrl}
                  onChange={set("profilePhotoUrl")}
                  previewType="image"
                  folder="photos"
                />
              )}
            </div>
          </div>
        )}

        {/* ── Step 3: Personal Info ─────────────────────────────────── */}
        {step === 3 && (
          <div className="space-y-4">
            <h2 className="font-black text-[#0F172A] text-lg mb-4">Personal Information</h2>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">

              {showIdentitySection && (
                <div className="md:col-span-2"><Divider label="Identity" /></div>
              )}

              {show("civility") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("civility", "Civility")}</Label>
                  <Select value={pilgrim.civility} onValueChange={set("civility")}>
                    <SelectTrigger className="mt-1 rounded-xl"><SelectValue placeholder="Select…" /></SelectTrigger>
                    <SelectContent>{CIVILITY_OPTIONS.map(c => <SelectItem key={c} value={c}>{c}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              )}
              {show("gender") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("gender", "Sex")}</Label>
                  <Select value={pilgrim.gender} onValueChange={set("gender")}>
                    <SelectTrigger className={`mt-1 rounded-xl ${aiClass("gender")}`}><SelectValue placeholder="Select…" /></SelectTrigger>
                    <SelectContent>{GENDERS.map(g => <SelectItem key={g} value={g} className="capitalize">{g.charAt(0).toUpperCase() + g.slice(1)}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              )}
              {show("firstName") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("firstName", "First Name")}</Label>
                  <Input value={pilgrim.firstName} onChange={setInput("firstName")}
                    placeholder="First name" className={`mt-1 rounded-xl ${aiClass("firstName")}`} />
                </div>
              )}
              {show("lastName") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("lastName", "Last Name")}</Label>
                  <Input value={pilgrim.lastName} onChange={setInput("lastName")}
                    placeholder="Last name" className={`mt-1 rounded-xl ${aiClass("lastName")}`} />
                </div>
              )}
              {show("dateOfBirth") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("dateOfBirth", "Date of Birth")}</Label>
                  <Input type="date" value={pilgrim.dateOfBirth} onChange={e => {
                    setPilgrim(p => ({ ...p, dateOfBirth: e.target.value }));
                    // Auto-detect pilgrim type from DOB
                    if (e.target.value) {
                      setPilgrimType(detectPilgrimType(e.target.value));
                    }
                  }} className={`mt-1 rounded-xl ${aiClass("dateOfBirth")}`} />
                </div>
              )}
              {/* Pilgrim Type (auto-detected from DOB or manual) */}
              <div>
                <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Pilgrim Type</Label>
                <div className="grid grid-cols-3 gap-2 mt-1">
                  {([["adult", "Adult", "👤"], ["child", "Child (2-11)", "🧒"], ["infant", "Infant (0-1)", "👶"]] as const).map(([val, label, icon]) => (
                    <button key={val} type="button" onClick={() => setPilgrimType(val)}
                      className={`p-2 rounded-xl border-2 text-center text-xs font-bold transition-all ${
                        pilgrimType === val ? "border-[#2D3199] bg-[#EEF0FF] text-[#2D3199]" : "border-[#DCE3F0] text-[#64748B] hover:border-[#2D3199]/30"
                      }`}>
                      {icon} {label}
                    </button>
                  ))}
                </div>
                {pilgrimType !== "adult" && (
                  <p className="text-xs text-amber-600 mt-1 font-semibold">
                    ⚠ {pilgrimType === "infant" ? "Infants" : "Children"} will be registered as a separate booking ({pilgrimType === "infant" ? "Infant" : "Child"} fare: ₦{travellerFare(pilgrimType).toLocaleString()}{selectedAgentId ? " before agency discounts" : ""}).
                  </p>
                )}
              </div>
              {show("placeOfBirth") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("placeOfBirth", "Place of Birth")}</Label>
                  <Input value={pilgrim.placeOfBirth} onChange={setInput("placeOfBirth")}
                    placeholder="City / State" className="mt-1 rounded-xl" />
                </div>
              )}
              {show("nationality") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("nationality", "Nationality")}</Label>
                  <Select value={pilgrim.nationality} onValueChange={set("nationality")}>
                    <SelectTrigger className={`mt-1 rounded-xl ${aiClass("nationality")}`}><SelectValue /></SelectTrigger>
                    <SelectContent>{NATIONALITIES.map(n => <SelectItem key={n} value={n}>{n}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              )}
              {show("ethnicGroup") && (() => {
                const isCustomEthnic = !!(pilgrim.ethnicGroup && !ETHNIC_GROUPS.includes(pilgrim.ethnicGroup));
                const ethnicSelVal = isCustomEthnic ? "__other__" : (pilgrim.ethnicGroup || "");
                return (
                  <div>
                    <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("ethnicGroup", "Ethnic Group")}</Label>
                    <Select value={ethnicSelVal} onValueChange={v => v === "__other__" ? set("ethnicGroup")("") : set("ethnicGroup")(v)}>
                      <SelectTrigger className="mt-1 rounded-xl"><SelectValue placeholder="Select ethnic group…" /></SelectTrigger>
                      <SelectContent>
                        {ETHNIC_GROUPS.map(g => <SelectItem key={g} value={g}>{g}</SelectItem>)}
                        <SelectItem value="__other__">Other (specify)</SelectItem>
                      </SelectContent>
                    </Select>
                    {(isCustomEthnic || ethnicSelVal === "__other__") && (
                      <Input value={pilgrim.ethnicGroup} onChange={setInput("ethnicGroup")}
                        placeholder="Type ethnic group…" className="mt-2 rounded-xl" />
                    )}
                  </div>
                );
              })()}

              {showAdditionalSection && (
                <div className="md:col-span-2"><Divider label="Additional" /></div>
              )}

              {show("maritalStatus") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("maritalStatus", "Marital Status")}</Label>
                  <Select value={pilgrim.maritalStatus} onValueChange={set("maritalStatus")}>
                    <SelectTrigger className="mt-1 rounded-xl"><SelectValue placeholder="Select…" /></SelectTrigger>
                    <SelectContent>{MARITAL_STATUS.map(m => <SelectItem key={m} value={m.toLowerCase()}>{m}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              )}
              {show("levelOfStudy") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("levelOfStudy", "Level of Study")}</Label>
                  <Select value={pilgrim.levelOfStudy} onValueChange={set("levelOfStudy")}>
                    <SelectTrigger className="mt-1 rounded-xl"><SelectValue placeholder="Select…" /></SelectTrigger>
                    <SelectContent>{LEVEL_OF_STUDY.map(l => <SelectItem key={l} value={l.toLowerCase()}>{l}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              )}
              {show("partner") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("partner", "Partner / Mahram")}</Label>
                  <Input value={pilgrim.partner} onChange={setInput("partner")}
                    placeholder="Partner / Mahram name" className="mt-1 rounded-xl" />
                </div>
              )}
              {show("underCover") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("underCover", "Under Cover")}</Label>
                  <Input value={pilgrim.underCover} onChange={setInput("underCover")}
                    placeholder="e.g. RAUDAH FUNTUA" className="mt-1 rounded-xl" />
                </div>
              )}
              {show("observation") && (
                <div className="md:col-span-2">
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("observation", "Observation")}</Label>
                  <Textarea value={pilgrim.observation} onChange={setInput("observation")}
                    placeholder="Any notes or observations about this pilgrim…" className="mt-1 rounded-xl resize-none" rows={2} />
                </div>
              )}
            </div>

            {/* ── Child / Infant Registration ──────────────────── */}
            <div className="border-t border-[#E2E8F0] pt-6 mt-6">
              <div className="flex items-center justify-between mb-4">
                <div>
                  <h3 className="text-[#0F172A] font-black text-sm">Travelling with Children?</h3>
                  <p className="text-xs text-[#64748B] mt-0.5">Add children or infants to this booking</p>
                </div>
                <div className="flex gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => addChildEntry("child")} className="rounded-xl border-[#DCE3F0] h-9 px-3">
                    <UserPlus className="w-3.5 h-3.5 mr-1.5" /> Child
                  </Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => addChildEntry("infant")} className="rounded-xl border-[#DCE3F0] h-9 px-3">
                    <Baby className="w-3.5 h-3.5 mr-1.5" /> Infant
                  </Button>
                </div>
              </div>
              <p className="text-xs text-[#64748B] mb-4 font-medium">Each child has a separate booking. Child fare (2–11 years): ₦{childFare.toLocaleString()} · Infant fare (0–23 months): ₦{infantFare.toLocaleString()} before agency discounts.</p>
              
              <div className="space-y-4">
                {childEntries.map((child, idx) => {
                  const detectedType = child.dateOfBirth ? detectPilgrimType(child.dateOfBirth) : child.type;
                  const actualType = detectedType === "adult" ? child.type : detectedType;
                  return (
                    <div key={child.id} className="bg-[#F8FAFC] border border-[#E2E8F0] rounded-2xl p-4 relative">
                      <Button type="button" variant="ghost" size="icon" onClick={() => removeChildEntry(child.id)} className="absolute right-2 top-2 h-8 w-8 text-[#64748B] hover:text-red-500 hover:bg-red-50 rounded-xl">
                        <Trash2 className="w-4 h-4" />
                      </Button>
                      <div className="flex items-center gap-2 mb-4">
                        <div className="w-6 h-6 rounded-full bg-[#2D3199] text-white flex items-center justify-center text-xs font-bold">{idx + 1}</div>
                        <h4 className="font-bold text-[#0F172A] capitalize">{actualType} Details</h4>
                        {selectedPkg && (
                          <span className="text-xs font-bold text-[#2D3199]">₦{travellerFare(actualType).toLocaleString()}</span>
                        )}
                        {detectedType === "adult" && (
                          <span className="text-[10px] bg-red-100 text-red-700 px-2 py-0.5 rounded-full font-bold ml-2">DOB indicates Adult</span>
                        )}
                      </div>
                      
                      <PassportScanner values={child}
                        compact
                        onExtracted={(data) => {
                          const extracted: string[] = [];
                          if (data.firstName) extracted.push("firstName");
                          if (data.lastName) extracted.push("lastName");
                          if (data.passportNumber) extracted.push("passportNumber");
                          if (data.passportIssueDate) extracted.push("passportIssueDate");
                          if (data.passportExpiry) extracted.push("passportExpiry");
                          if (data.dateOfBirth) extracted.push("dateOfBirth");
                          if (data.gender) extracted.push("gender");
                          if (data.nationality) extracted.push("nationality");
                          const newAiFields = Array.from(new Set([...(child.aiFields || []), ...extracted]));
                          
                          updateChildEntry(child.id, {
                            firstName: data.firstName || child.firstName,
                            lastName: data.lastName || child.lastName,
                            dateOfBirth: data.dateOfBirth || child.dateOfBirth,
                            gender: data.gender || child.gender,
                            nationality: data.nationality || child.nationality,
                            passportNumber: data.passportNumber || child.passportNumber,
                            passportIssueDate: data.passportIssueDate || child.passportIssueDate,
                            passportExpiry: data.passportExpiry || child.passportExpiry,
                            passportCopyUrl: data.passportImageDataUrl || child.passportCopyUrl,
                            aiFields: newAiFields,
                          });
                        }}
                        onProfilePhoto={(url) => updateChildEntry(child.id, { profilePhotoUrl: url })}
                      />
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-4">
                        <div>
                          <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">First Name *</Label>
                          <Input value={child.firstName} onChange={e => {
                            const aiFields = child.aiFields?.filter(f => f !== "firstName") || [];
                            updateChildEntry(child.id, { firstName: e.target.value, aiFields });
                          }} placeholder="First name" className={`mt-1 rounded-xl ${childAiClass(child, "firstName")}`} />
                        </div>
                        <div>
                          <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Last Name *</Label>
                          <Input value={child.lastName} onChange={e => {
                            const aiFields = child.aiFields?.filter(f => f !== "lastName") || [];
                            updateChildEntry(child.id, { lastName: e.target.value, aiFields });
                          }} placeholder="Last name" className={`mt-1 rounded-xl ${childAiClass(child, "lastName")}`} />
                        </div>
                        <div>
                          <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Date of Birth *</Label>
                          <Input type="date" value={child.dateOfBirth} onChange={e => {
                            const newDob = e.target.value;
                            const detected = detectPilgrimType(newDob);
                            const aiFields = child.aiFields?.filter(f => f !== "dateOfBirth") || [];
                            updateChildEntry(child.id, { dateOfBirth: newDob, type: detected === "adult" ? child.type : detected as "child" | "infant", aiFields });
                          }} className={`mt-1 rounded-xl ${childAiClass(child, "dateOfBirth")}`} />
                        </div>
                        <div>
                          <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Sex</Label>
                          <Select value={child.gender} onValueChange={v => {
                            const aiFields = child.aiFields?.filter(f => f !== "gender") || [];
                            updateChildEntry(child.id, { gender: v, aiFields });
                          }}>
                            <SelectTrigger className={`mt-1 rounded-xl ${childAiClass(child, "gender")}`}><SelectValue placeholder="Select" /></SelectTrigger>
                            <SelectContent>
                              <SelectItem value="male">Male</SelectItem>
                              <SelectItem value="female">Female</SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div>
                          <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Passport Number</Label>
                          <Input value={child.passportNumber} onChange={e => {
                            const aiFields = child.aiFields?.filter(f => f !== "passportNumber") || [];
                            updateChildEntry(child.id, { passportNumber: e.target.value, aiFields });
                          }} placeholder="Passport number" className={`mt-1 rounded-xl font-mono ${childAiClass(child, "passportNumber")}`} />
                        </div>
                        <div>
                          <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Nationality</Label>
                          <Select value={child.nationality} onValueChange={v => {
                            const aiFields = child.aiFields?.filter(f => f !== "nationality") || [];
                            updateChildEntry(child.id, { nationality: v, aiFields });
                          }}>
                            <SelectTrigger className={`mt-1 rounded-xl ${childAiClass(child, "nationality")}`}><SelectValue /></SelectTrigger>
                            <SelectContent>{NATIONALITIES.map(n => <SelectItem key={n} value={n}>{n}</SelectItem>)}</SelectContent>
                          </Select>
                        </div>
                      </div>
                      <p className="text-[10px] text-[#64748B] mt-3 font-semibold">Contact and travel info will use parent's details.</p>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {/* ── Step 4: Contact & Address ─────────────────────────────── */}
        {step === 4 && (
          <div className="space-y-4">
            <h2 className="font-black text-[#0F172A] text-lg mb-4">Contacts & Address</h2>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {show("phone") && (
                <div className="md:col-span-2">
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("phone", "Phone (WhatsApp)")}</Label>
                  <div className="flex gap-2 mt-1">
                    <Select value={phoneCode} onValueChange={setPhoneCode}>
                      <SelectTrigger className="w-[130px] rounded-xl shrink-0 bg-[#F8FAFC] border-[#DCE3F0] text-xs font-bold text-[#64748B]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {PHONE_CODES.map(c => (
                          <SelectItem key={c.code} value={c.code}>
                            {c.flag} {c.code} {c.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Input value={pilgrim.phone} onChange={setInput("phone")}
                      placeholder="80 0000 0000" className="rounded-xl flex-1" />
                  </div>
                </div>
              )}
              {show("email") && (
                <div className="md:col-span-2">
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("email", "Email")}</Label>
                  <Input type="email" value={pilgrim.email} onChange={setInput("email")}
                    placeholder="pilgrim@example.com" className="mt-1 rounded-xl" />
                </div>
              )}
              {show("occupation") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("occupation", "Profession")}</Label>
                  <Input value={pilgrim.occupation} onChange={setInput("occupation")}
                    placeholder="e.g. Teacher, Farmer…" className="mt-1 rounded-xl" />
                </div>
              )}
              {show("country") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("country", "Country")}</Label>
                  <Input value={pilgrim.country} onChange={setInput("country")}
                    placeholder="Nigeria" className="mt-1 rounded-xl" />
                </div>
              )}
              {show("city") && (
                <div>
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("city", "City")}</Label>
                  <Input value={pilgrim.city} onChange={setInput("city")}
                    placeholder="City of residence" className="mt-1 rounded-xl" />
                </div>
              )}
              {show("address") && (
                <div className="md:col-span-2">
                  <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">{lbl("address", "Address")}</Label>
                  <Input value={pilgrim.address} onChange={setInput("address")}
                    placeholder="Full residential address" className="mt-1 rounded-xl" />
                </div>
              )}
              <div className="md:col-span-2 pt-2 border-t border-[#F1F5F9]">
                <SpecialRequestSelector
                  addons={specialRequestAddons}
                  selectedIds={selectedSingleAddons}
                  onChange={(nextIds) => setTravel(t => ({ ...t, specialRequestAddonIds: nextIds }))}
                />
              </div>
              <div className="md:col-span-2">
                <Label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Additional Notes / Other Requests (Optional)</Label>
                <Textarea
                  value={travel.specialRequests}
                  onChange={e => setTravel(t => ({ ...t, specialRequests: e.target.value }))}
                  placeholder="Dietary requirements, wheelchair access, medical needs…"
                  className="mt-1 rounded-xl resize-none"
                  rows={2}
                />
              </div>
            </div>
          </div>
        )}

        {/* ── Step 5: Payment ───────────────────────────────────────── */}
        {step === 5 && (
          <div className="space-y-4">
            <h2 className="font-black text-[#0F172A] text-lg mb-4">Payment & Finalize</h2>
            {selectedPkg && (
              <div className="bg-[#F0F2FF] rounded-2xl p-4 mb-2">
                <p className="text-xs font-bold text-[#64748B] uppercase tracking-wider mb-2">Booking Summary</p>
                <div className="flex items-center justify-between">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="font-black text-[#0F172A]">{selectedPkg.name}</p>
                      {passportHistory?.found && (
                        <span className="inline-flex items-center rounded-full bg-amber-100 border border-amber-300 px-2.5 py-0.5 text-[11px] font-extrabold text-amber-900">
                          ⚑ {passportHistory.ordinalLabel}
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-[#64748B]">
                      {pilgrim.firstName} {pilgrim.lastName}
                      {pilgrim.passportNumber && ` · ${pilgrim.passportNumber}`}
                    </p>
                  </div>
                  <div className="text-right">
                    {selectedAgentId && <p className="text-xs text-slate-600">Before agency discounts</p>}
                    <p className="font-black text-[#2D3199] text-xl">₦{singleTotalPrice.toLocaleString()}</p>
                    {pilgrimType !== "adult" && <p className="text-[10px] text-amber-600">{pilgrimType === "infant" ? "Infant" : "Child"} fare: ₦{singleBaseFare.toLocaleString()}</p>}
                    {singleSpecialRequestsTotal > 0 && <p className="text-[10px] text-[#F46421] font-bold">+₦{singleSpecialRequestsTotal.toLocaleString()} special requests</p>}
                    {childEntries.length > 0 && <p className="text-[10px] text-emerald-600 font-bold">+₦{childrenTotalSingle.toLocaleString()} ({childEntries.length} {childEntries.length === 1 ? "child/infant" : "children/infants"})</p>}
                  </div>
                </div>
                {singleSelectedAddonObjects.length > 0 && (
                  <div className="mt-3 pt-2.5 border-t border-[#C7CCF5]/60 space-y-1">
                    <p className="text-[10px] font-black uppercase tracking-wider text-[#1C1F66]">Special Requests</p>
                    {singleSelectedAddonObjects.map((addon) => (
                      <div key={addon.id} className="flex items-center justify-between text-xs text-[#2D3199]">
                        <span className="font-medium">{addon.name}</span>
                        <span className="font-bold tabular-nums">+₦{addon.price.toLocaleString()}</span>
                      </div>
                    ))}
                  </div>
                )}
                {schedule.required
                  ? <FlightSummary flight={schedule.available.find(d => d.id === packageDateId)} />
                  : <PackageTravelDates trip={selectedPkg} />}
              </div>
            )}
            <div className="rounded-xl border border-indigo-100 bg-indigo-50 p-4 text-sm">
              <p className="font-bold text-[#1C1F66]">{approvalRequested ? "Agent wallet · Approval required" : "Pay Online"}</p>
              <p className="mt-1 text-slate-700">{approvalRequested ? "The agent must approve the final balance in their Wallet before you can charge it." : !canTakePayment ? "This booking will be saved for online payment by an authorized colleague." : paystackEnabled
                ? childEntries.length ? "Paystack opens for the main traveller first. Pay for each child separately after registration." : "Paystack collects the full outstanding balance after the booking is saved."
                : "Online payment is currently unavailable. Please try again later."}</p>
            </div>
          </div>
        )}

        {selectedAgent && !agentIssue && (step === 5 || (batchMode && step === 2 && batchStep === "payment")) && (
          <p className="mt-3 break-words text-sm text-slate-700">
            Agent · <strong>{selectedAgent.businessName}</strong>{selectedAgent.agentCode && " · " + selectedAgent.agentCode}
            {customCommission !== "" && " · Commission ₦" + Number(customCommission).toLocaleString("en-NG")}
          </p>
        )}
        {agentIssue && (step > 1 || invalidCommission) && (
          <div role="alert" className="mt-3 rounded-xl bg-amber-50 p-3 text-sm text-amber-950">
            {agentIssue}
            {step > 1 && !isBatchSubmitting && !bookMutation.isPending && agentsList && !batchMode && (
              <button type="button" className="ml-2 font-semibold underline" onClick={() => setStep(1)}>Review agent</button>
            )}
            {step > 1 && agentsError && (
              <button type="button" className="ml-2 font-semibold underline" onClick={() => retryAgents()}>Retry</button>
            )}
            {step > 1 && !isBatchSubmitting && !bookMutation.isPending && (agentsError || (batchMode && agentsList)) && selectedAgentId && (
              <button type="button" className="ml-2 font-semibold underline" onClick={() => chooseAgent("")}>Remove agent</button>
            )}
            {step > 1 && batchMode && agentsList && !agentsError && !isBatchSubmitting && (
              <AgentPicker agents={activeAgents} value={selectedAgentId} onSelect={chooseAgent} onEditing={setChangingAgent} />
            )}
          </div>
        )}
        {/* Navigation */}
        <div className="flex gap-3 mt-8 pt-6 border-t border-[#F1F5F9] empty:hidden">
          {step > 1 && !batchMode && (
            <Button variant="outline" disabled={bookMutation.isPending} onClick={() => setStep(s => s - 1)} className="rounded-xl border-[#DCE3F0] gap-2">
              <ChevronLeft className="w-4 h-4" /> Back
            </Button>
          )}
          <div className="flex-1" />
          {batchMode && step === 2 ? null : step < 5 ? (
            <Button onClick={handleNext} disabled={step === 1 && (!!agentIssue || (schedule.required && !schedule.available.length))} className="bg-[#2D3199] hover:bg-[#1C1F66] text-white rounded-xl gap-2">
              Continue <ChevronRight className="w-4 h-4" />
            </Button>
          ) : (
            <Button onClick={handleFinish} disabled={bookMutation.isPending || !canRegister}
              className="bg-[#FF3B00] hover:bg-[#CC2E00] text-white rounded-xl gap-2">
              <UserPlus className="w-4 h-4" />
              {bookMutation.isPending ? "Creating Booking…" : "Create Booking"}
            </Button>
          )}
        </div>
      </div>

      {/* Batch Profile Crop Dialog */}
      {batchCropTarget && (
        <Dialog open={true} onOpenChange={(open) => { if (!open && !batchCropUploading && !batchCropLockRef.current) { setBatchCropTarget(null); setBatchCropLoadError(false); } }}>
          <DialogContent className="max-w-xl p-0 overflow-hidden bg-white rounded-3xl gap-0 border-0">
            <DialogHeader className="p-5 pb-3 shrink-0">
              <DialogTitle className="text-lg font-black text-[#0F172A]">✂ Crop Profile Photo</DialogTitle>
              <DialogDescription className="text-xs text-[#64748B]">Drag to frame the face. Click Confirm to save.</DialogDescription>
            </DialogHeader>
            <div className="bg-[#1e293b] border-y border-[#334155] p-4 flex justify-center items-center min-h-[200px]">
              {batchCropLoadError ? (
                <div className="text-center text-white/90 space-y-2 p-6 max-w-sm">
                  <AlertCircle className="w-8 h-8 text-amber-400 mx-auto" />
                  <p className="text-sm font-bold">Could not load this passport as an image</p>
                  <p className="text-xs text-white/70">PDF files or unreadable images cannot be cropped. Close this dialog and upload a JPG or PNG image instead.</p>
                </div>
              ) : (
                <ReactCrop crop={batchCropState} onChange={(_: any, pct: any) => setBatchCropState(pct)} aspect={portraitAspect} keepSelection className="max-h-[55dvh]">
                  <img ref={batchCropImgRef} src={batchCropTarget.imageUrl} alt="Passport"
                    className="max-w-full max-h-[55dvh] object-contain rounded-lg"
                    onLoad={({ currentTarget: img }) => {
                      if (!img.naturalWidth || !img.naturalHeight) {
                        setBatchCropLoadError(true);
                        return;
                      }
                      setBatchCropLoadError(false);
                      setBatchCropState(portraitCrop(null, img.naturalWidth, img.naturalHeight));
                    }}
                    onError={() => setBatchCropLoadError(true)} />
                </ReactCrop>
              )}
            </div>
            <DialogFooter className="p-4 bg-white flex items-center justify-between shrink-0">
              <Button type="button" variant="outline" disabled={batchCropUploading} onClick={() => { if (!batchCropLockRef.current) { setBatchCropTarget(null); setBatchCropLoadError(false); } }} className="rounded-xl border-[#E2E8F0] font-bold h-11 px-6">Cancel</Button>
              <Button type="button" disabled={batchCropUploading || batchCropLoadError || !batchCropState?.width || !batchCropState?.height} onClick={async () => {
                if (batchCropLockRef.current || batchCropUploading) return;
                if (!batchCropImgRef.current?.naturalWidth || !batchCropState?.width || !batchCropState.height) {
                  toast({ title: "Image not ready", description: "Wait for the image to load or cancel and upload an image file.", variant: "destructive" });
                  return;
                }
                batchCropLockRef.current = true;
                setBatchCropUploading(true);
                const targetSnapshot = batchCropTarget;
                let dataUrl: string;
                try {
                  const img = batchCropImgRef.current;
                  const scaleX = img.naturalWidth / img.width, scaleY = img.naturalHeight / img.height;
                  const pxX = (batchCropState.x / 100) * img.width, pxY = (batchCropState.y / 100) * img.height;
                  const pxW = (batchCropState.width / 100) * img.width, pxH = (batchCropState.height / 100) * img.height;
                  const canvas = document.createElement("canvas");
                  canvas.width = Math.max(1, Math.round(pxW * scaleX));
                  canvas.height = Math.max(1, Math.round(pxH * scaleY));
                  const ctx = canvas.getContext("2d");
                  if (!ctx) throw new Error("Canvas context unavailable");
                  ctx.drawImage(img, pxX * scaleX, pxY * scaleY, pxW * scaleX, pxH * scaleY, 0, 0, canvas.width, canvas.height);
                  const final = document.createElement("canvas"); final.width = 400; final.height = 480;
                  const fCtx = final.getContext("2d");
                  if (!fCtx) throw new Error("Canvas context unavailable");
                  fCtx.fillStyle = "#fff"; fCtx.fillRect(0, 0, 400, 480); fCtx.drawImage(canvas, 0, 0, canvas.width, canvas.height, 0, 0, 400, 480);
                  dataUrl = final.toDataURL("image/jpeg", 0.92);
                } catch (err) {
                  batchCropLockRef.current = false;
                  setBatchCropUploading(false);
                  toast({
                    title: "Could not crop image",
                    description: err instanceof Error ? err.message : "Unable to process this image. Please close and upload a photo directly.",
                    variant: "destructive",
                  });
                  return;
                }
                try {
                  // CSP-safe: convert data URL to File without fetch()
                  const [header, b64] = dataUrl.split(",");
                  const mime = header.match(/:(.*?);/)?.[1] || "image/jpeg";
                  const bin = atob(b64);
                  const bytes = new Uint8Array(bin.length);
                  for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
                  const file = new File([bytes], "profile.jpg", { type: mime });
                  const { uploadFile } = await import("@/lib/upload");
                  const url = await uploadFile(file, "photos");
                  setBatchPilgrims(prev => prev.map((p, i) => i === targetSnapshot.index && p.passportCopyUrl === targetSnapshot.imageUrl ? { ...p, profilePhotoUrl: url } : p));
                } catch { /* fallback: store dataUrl locally */
                  setBatchPilgrims(prev => prev.map((p, i) => i === targetSnapshot.index && p.passportCopyUrl === targetSnapshot.imageUrl ? { ...p, profilePhotoUrl: dataUrl } : p));
                } finally {
                  batchCropLockRef.current = false;
                  setBatchCropUploading(false);
                }
                setBatchCropTarget(current => current === targetSnapshot ? null : current);
                setBatchCropLoadError(false);
              }} className="rounded-xl bg-[#2D3199] hover:bg-[#1C1F66] text-white font-black h-11 px-6">
                {batchCropUploading ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" /> Uploading…</> : "Confirm Crop"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
