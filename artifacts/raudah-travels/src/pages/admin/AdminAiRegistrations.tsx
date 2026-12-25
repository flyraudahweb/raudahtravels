import { useEffect, useRef, useState } from "react";
import ReactCrop, { type Crop, type PercentCrop } from "react-image-crop";
import "react-image-crop/dist/ReactCrop.css";
import {
  listAiRegistrations, getAiRegistration, updateAiRegistration, approveAiRegistration, rejectAiRegistration,
  retryAiRegistrationExtraction, getAiRegistrationStats, listFailedAiRegistrationJobs, retryAiRegistrationJob, skipAiRegistrationJob, purgeAiRegistrationMedia,
  type AiRegistrationApproval, type AiRegistrationReviewFields,
} from "@workspace/api-client-react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  CheckCircle2, XCircle, Clock, Bot, ChevronDown, ChevronUp,
  MessageCircle, Send, RefreshCw, ShieldAlert, Crop as CropIcon, Check, RotateCcw,
  Link2, Briefcase, ShieldCheck, User as UserIcon,
} from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { useToast } from "@/hooks/use-toast";
import { uploadFile } from "@/lib/upload";
import ChannelRegistrationCard from "@/components/ChannelRegistrationCard";

/* ── Types ─────────────────────────────────────────────────────────────── */

interface BBox {
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
}

interface AiSubmission {
  id: string;
  sessionId: string;
  snapshot: Record<string, any>;
  reviewData?: Record<string, any> | null;
  passportImageR2Key?: string | null;
  extractionProvider?: "gemini" | "mistral" | "manual" | null;
  duplicateStatus?: "no_duplicate_detected" | "possible_duplicate" | "duplicate_confirmed" | null;
  duplicateMatches?: Array<{ source: string; id: string; reason: string; fullName?: string | null }>;
  status: "pending_review" | "approved" | "rejected";
  rejectionReason?: string | null;
  bookingId?: string | null;
  createdAt: string;
  channel?: "whatsapp" | "telegram";
  displayName?: string | null;
  phone?: string | null;
  actorRole?: string | null;
  actorName?: string | null;
  agentId?: string | null;
  agentName?: string | null;
}

interface AiSubmissionDetail {
  submission: AiSubmission;
  session: {
    id: string;
    channel: string;
    displayName?: string | null;
    phone?: string | null;
    telegramUsername?: string | null;
    extractionResult?: { faceBoundingBox?: BBox | null } | null;
  };
  passportImageUrl: string | null;
  audit: Array<{ id: string; event: string; actor: string; metadata?: any; createdAt: string }>;
}

interface PackageOption {
  id: string;
  name: string;
  type: string;
  price?: number | string | null;
}

/* ── Config ────────────────────────────────────────────────────────────── */

const STATUS_CONFIG: Record<string, { label: string; icon: any; cls: string }> = {
  pending_review: { label: "Pending Review", icon: Clock, cls: "bg-amber-50 text-amber-700 border-amber-200" },
  approved: { label: "Approved", icon: CheckCircle2, cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  rejected: { label: "Rejected", icon: XCircle, cls: "bg-red-50 text-red-700 border-red-200" },
};

const DUPLICATE_CONFIG: Record<string, { label: string; cls: string }> = {
  no_duplicate_detected: { label: "No Duplicate", cls: "bg-[#F1F5F9] text-[#64748B] border-[#E2E8F0]" },
  possible_duplicate: { label: "Possible Duplicate", cls: "bg-orange-50 text-orange-700 border-orange-200" },
  duplicate_confirmed: { label: "Duplicate Confirmed", cls: "bg-red-50 text-red-700 border-red-200" },
};

const FIELD_LABELS: Record<string, string> = {
  fullName: "Full Name", phone: "Phone", email: "Email", passportNumber: "Passport No.",
  nationality: "Nationality", dateOfBirth: "Date of Birth", gender: "Gender",
  passportExpiry: "Passport Expiry", packageId: "Package",
};

function getActorBadge(s: AiSubmission): { label: string; cls: string; Icon: typeof UserIcon } {
  const snap = s.snapshot || {};
  const role = String(s.actorRole || snap.actorRole || "user").toLowerCase();
  const agentName = String(s.agentName || snap.agentName || "").trim();
  const actorName = String(s.actorName || snap.actorName || "").trim();

  if (role === "agent") {
    return {
      label: `Agent: ${agentName || actorName || "Partner"}`,
      cls: "bg-purple-50 text-purple-700 border-purple-200",
      Icon: Briefcase,
    };
  }
  if (role === "staff") {
    return {
      label: `Staff: ${actorName || "Team"}`,
      cls: "bg-[#EEF0FF] text-[#2D3199] border-[#C7CCF5]",
      Icon: ShieldCheck,
    };
  }
  return {
    label: "Pilgrim",
    cls: "bg-slate-50 text-slate-600 border-slate-200",
    Icon: UserIcon,
  };
}

/* ── Passport Auto-Crop Helpers ────────────────────────────────────────── */

function calculateInitialCrop(bbox: BBox | null | undefined, W: number, H: number): { crop: PercentCrop; usingAi: boolean } {
  function toNorm(v: number, dim: number): number {
    if (!Number.isFinite(v) || v < 0) return 0;
    if (v <= 1.5) return Math.min(1, v);
    if (v <= 2) return Math.min(1, v);
    if (v <= 100) return v / 100;
    if (v <= 1500) return Math.min(1, v / 1000);
    return dim > 0 ? Math.min(1, v / dim) : 0;
  }

  let xmin = 0, ymin = 0, xmax = 1, ymax = 1;
  let usingAi = false;

  if (bbox && typeof bbox.xmin === "number" && typeof bbox.xmax === "number" && typeof bbox.ymin === "number" && typeof bbox.ymax === "number") {
    const nx0 = toNorm(bbox.xmin, W);
    const ny0 = toNorm(bbox.ymin, H);
    const nx1 = toNorm(bbox.xmax, W);
    const ny1 = toNorm(bbox.ymax, H);
    const area = (nx1 - nx0) * (ny1 - ny0);
    if (nx1 > nx0 + 0.02 && ny1 > ny0 + 0.02 && area > 0.003 && area < 0.75) {
      xmin = nx0;
      ymin = ny0;
      xmax = nx1;
      ymax = ny1;
      usingAi = true;
    }
  }

  if (!usingAi) {
    xmin = 0.03;
    ymin = 0.07;
    xmax = 0.31;
    ymax = 0.68;
  }

  const padX = (xmax - xmin) * 0.12;
  const padY = (ymax - ymin) * 0.14;
  const cx = Math.max(0, xmin - padX) * 100;
  const cy = Math.max(0, ymin - padY) * 100;
  const cw = Math.min(100 - cx, (xmax - xmin + 2 * padX) * 100);
  const ch = Math.min(100 - cy, (ymax - ymin + 2 * padY) * 100);

  return {
    crop: { unit: "%", x: cx, y: cy, width: cw, height: ch },
    usingAi,
  };
}

function generateCroppedImage(image: HTMLImageElement, crop: Crop): string {
  const scaleX = image.naturalWidth / image.width;
  const scaleY = image.naturalHeight / image.height;
  const isPercent = (crop as PercentCrop).unit === "%";
  const pxX = isPercent ? (crop.x / 100) * image.width : crop.x;
  const pxY = isPercent ? (crop.y / 100) * image.height : crop.y;
  const pxW = isPercent ? (crop.width / 100) * image.width : crop.width;
  const pxH = isPercent ? (crop.height / 100) * image.height : crop.height;
  if (pxW <= 1 || pxH <= 1) return "";

  const srcCanvas = document.createElement("canvas");
  srcCanvas.width = Math.max(1, Math.round(pxW * scaleX));
  srcCanvas.height = Math.max(1, Math.round(pxH * scaleY));
  const ctx = srcCanvas.getContext("2d");
  if (!ctx) return "";
  ctx.drawImage(
    image,
    pxX * scaleX,
    pxY * scaleY,
    pxW * scaleX,
    pxH * scaleY,
    0,
    0,
    srcCanvas.width,
    srcCanvas.height,
  );

  const finalCanvas = document.createElement("canvas");
  finalCanvas.width = 400;
  finalCanvas.height = 400;
  const fCtx = finalCanvas.getContext("2d");
  if (fCtx) {
    fCtx.fillStyle = "#ffffff";
    fCtx.fillRect(0, 0, 400, 400);
    fCtx.drawImage(srcCanvas, 0, 0, srcCanvas.width, srcCanvas.height, 0, 0, 400, 400);
  }
  return finalCanvas.toDataURL("image/jpeg", 0.92);
}

function dataUrlToFile(dataUrl: string, filename: string): File {
  const [header, base64] = dataUrl.split(",");
  const mime = header.match(/:(.*?);/)?.[1] || "image/jpeg";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new File([bytes], filename, { type: mime });
}

/* ── API ───────────────────────────────────────────────────────────────── */

async function fetchSubmissions(
  status: string, page: number, channel: string, duplicateStatus: string, q: string,
): Promise<{ submissions: AiSubmission[]; total: number }> {
  const result = await listAiRegistrations({
    limit: 30,
    page,
    status: status === "all" ? undefined : status,
    channel: channel === "all" ? undefined : channel,
    duplicateStatus: duplicateStatus === "all" ? undefined : duplicateStatus,
    q: q || undefined,
  });
  return { submissions: (result.submissions ?? []) as AiSubmission[], total: result.total ?? 0 };
}

async function fetchDetail(id: string): Promise<AiSubmissionDetail> {
  return await getAiRegistration(id) as AiSubmissionDetail;
}

async function fetchPackages(): Promise<{ packages: PackageOption[] }> {
  const r = await fetch("/api/packages?status=active&limit=50", { credentials: "include" });
  if (!r.ok) throw new Error("Failed to load packages");
  return r.json();
}

const updateSubmission = (id: string, data: Record<string, unknown>) =>
  updateAiRegistration(id, data as AiRegistrationReviewFields);

const approveSubmission = (id: string, data: Record<string, unknown>) =>
  approveAiRegistration(id, data as AiRegistrationApproval);

const rejectSubmission = (id: string, reason: string) =>
  rejectAiRegistration(id, { reason });

const retryExtraction = (id: string) => retryAiRegistrationExtraction(id);

/* ── Component ─────────────────────────────────────────────────────────── */

export default function AdminAiRegistrations() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [page, setPage] = useState(1);
  const [channelFilter, setChannelFilter] = useState("all");
  const [duplicateFilter, setDuplicateFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("pending_review");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [connectModalOpen, setConnectModalOpen] = useState(false);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [editedFields, setEditedFields] = useState<Record<string, string>>({});
  const [selectedPackageId, setSelectedPackageId] = useState("");
  const [duplicateOverrideReason, setDuplicateOverrideReason] = useState("");
  const [mode, setMode] = useState<"review" | "confirm_crop" | "reject">("review");

  // Auto-crop & staff confirmation state
  const cropImgRef = useRef<HTMLImageElement>(null);
  const [crop, setCrop] = useState<Crop | undefined>(undefined);
  const [cropUsingAi, setCropUsingAi] = useState(false);
  const [confirmedPhotoUrl, setConfirmedPhotoUrl] = useState<string | null>(null);
  const [confirmedPreviewUrl, setConfirmedPreviewUrl] = useState<string | null>(null);
  const [isRecropping, setIsRecropping] = useState(false);
  const [isUploadingCrop, setIsUploadingCrop] = useState(false);

  const { data, isLoading, error: listError } = useQuery({
    queryKey: ["admin-ai-registrations", statusFilter, page, channelFilter, duplicateFilter, search],
    queryFn: () => fetchSubmissions(statusFilter, page, channelFilter, duplicateFilter, search),
    refetchInterval: 30000,
  });
  const submissions = data?.submissions || [];

  const { data: detail, error: detailError } = useQuery({
    queryKey: ["admin-ai-registration-detail", reviewingId],
    queryFn: () => fetchDetail(reviewingId!),
    enabled: !!reviewingId,
  });

  const { data: pkgData } = useQuery({
    queryKey: ["packages-for-ai-registration"],
    queryFn: fetchPackages,
    enabled: !!reviewingId,
  });

  const { data: stats } = useQuery({
    queryKey: ["ai-registration-stats"],
    queryFn: () => getAiRegistrationStats(),
    refetchInterval: 30000,
  });

  const { data: failedJobs } = useQuery({
    queryKey: ["ai-registration-failed-jobs"],
    queryFn: () => listFailedAiRegistrationJobs(),
    refetchInterval: 30000,
  });

  const retryJob = useMutation({
    mutationFn: (id: string) => retryAiRegistrationJob(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["ai-registration-failed-jobs"] });
      qc.invalidateQueries({ queryKey: ["ai-registration-stats"] });
      toast({ title: "Delivery queued for retry" });
    },
    onError: () => toast({ title: "Job cannot be retried", variant: "destructive" }),
  });

  const skipJob = useMutation({
    mutationFn: (id: string) => skipAiRegistrationJob(id, { reason: "Staff skipped failed message from the review queue" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["ai-registration-failed-jobs"] });
      toast({ title: "Failed message skipped; conversation can continue" });
    },
    onError: () => toast({ title: "Message could not be skipped", variant: "destructive" }),
  });

  const purge = useMutation({
    mutationFn: () => purgeAiRegistrationMedia(),
    onSuccess: (result) => toast({ title: `Purged media for ${result.purged ?? 0} sessions` }),
    onError: () => toast({ title: "Media cleanup failed", variant: "destructive" }),
  });

  const save = useMutation({
    mutationFn: ({ id, data }: { id: string; data: Record<string, unknown> }) => updateSubmission(id, data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", reviewingId] });
      qc.invalidateQueries({ queryKey: ["admin-ai-registrations"] });
      toast({ title: "Changes saved" });
      setEditedFields({});
    },
    onError: (e: any) => toast({ title: "Save failed", description: e.message, variant: "destructive" }),
  });

  const approve = useMutation({
    mutationFn: ({ id, data }: { id: string; data: Record<string, unknown> }) => approveSubmission(id, data),
    onSuccess: (result: any) => {
      qc.invalidateQueries({ queryKey: ["admin-ai-registrations"] });
      const payNote = result.paymentCheckout
        ? " Paystack payment link sent in chat."
        : "";
      toast({
        title: "Registration approved",
        description: `Booking ${result.booking?.reference} created.${payNote}`,
      });
      closeDialog();
    },
    onError: (e: any) => {
      qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", reviewingId] });
      toast({ title: "Approval failed", description: e.message, variant: "destructive" });
    },
  });

  const reject = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) => rejectSubmission(id, reason),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["admin-ai-registrations"] });
      toast({ title: "Registration rejected" });
      closeDialog();
    },
    onError: (e: any) => toast({ title: "Rejection failed", description: e.message, variant: "destructive" }),
  });

  const retry = useMutation({
    mutationFn: (id: string) => retryExtraction(id),
    onSuccess: () => {
      setEditedFields({});
      setConfirmedPhotoUrl(null);
      setConfirmedPreviewUrl(null);
      setCrop(undefined);
      qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", reviewingId] });
      toast({ title: "Extraction completed — details & face box updated" });
    },
    onError: (e: any) => toast({ title: "Retry failed", description: e.message, variant: "destructive" }),
  });

  const persistedPhotoUrl =
    typeof detail?.submission?.reviewData?.profilePhotoUrl === "string" && detail.submission.reviewData.profilePhotoUrl.trim()
      ? detail.submission.reviewData.profilePhotoUrl.trim()
      : null;
  const activePhotoUrl = isRecropping ? null : (confirmedPhotoUrl || persistedPhotoUrl);
  const activePreviewUrl = isRecropping ? null : (confirmedPreviewUrl || persistedPhotoUrl);

  const faceBBox: BBox | null | undefined =
    detail?.session?.extractionResult?.faceBoundingBox ??
    (detail?.submission?.snapshot?.extractionResult as { faceBoundingBox?: BBox | null } | undefined)?.faceBoundingBox;

  // Re-initialize auto-crop whenever extraction updates (e.g. after Retry Extraction)
  useEffect(() => {
    const img = cropImgRef.current;
    if (!img || !img.complete || !img.naturalWidth || activePhotoUrl) return;
    const init = calculateInitialCrop(faceBBox, img.naturalWidth, img.naturalHeight);
    setCrop(init.crop);
    setCropUsingAi(init.usingAi);
  }, [faceBBox, activePhotoUrl]);

  function resetCropState() {
    setCrop(undefined);
    setCropUsingAi(false);
    setConfirmedPhotoUrl(null);
    setConfirmedPreviewUrl(null);
    setIsRecropping(false);
    setIsUploadingCrop(false);
  }

  function closeDialog() {
    setReviewingId(null);
    setRejectReason("");
    setEditedFields({});
    setSelectedPackageId("");
    setDuplicateOverrideReason("");
    setMode("review");
    resetCropState();
  }

  function openReview(id: string) {
    setReviewingId(id);
    setEditedFields({});
    setSelectedPackageId("");
    setDuplicateOverrideReason("");
    setMode("review");
    resetCropState();
  }

  const mergedData = detail
    ? { ...(detail.submission.snapshot || {}), ...(detail.submission.reviewData || {}), ...editedFields }
    : {};

  function handleSaveEdits() {
    if (!reviewingId || Object.keys(editedFields).length === 0) return;
    save.mutate({ id: reviewingId, data: editedFields });
  }

  async function uploadConfirmedCrop(): Promise<string | null> {
    const img = cropImgRef.current;
    if (!img || !crop || crop.width < 2 || crop.height < 2) {
      toast({ title: "Draw or adjust the face crop box first", variant: "destructive" });
      return null;
    }
    setIsUploadingCrop(true);
    try {
      const dataUrl = generateCroppedImage(img, crop);
      if (!dataUrl) throw new Error("Could not crop image from passport");
      const file = dataUrlToFile(dataUrl, `pilgrim-photo-${reviewingId || Date.now()}.jpg`);
      const uploadedUrl = await uploadFile(file, "photos");
      if (reviewingId) {
        await updateSubmission(reviewingId, { profilePhotoUrl: uploadedUrl });
        qc.invalidateQueries({ queryKey: ["admin-ai-registration-detail", reviewingId] });
        qc.invalidateQueries({ queryKey: ["admin-ai-registrations"] });
      }
      setConfirmedPhotoUrl(uploadedUrl);
      setConfirmedPreviewUrl(dataUrl);
      setIsRecropping(false);
      return uploadedUrl;
    } catch (e: any) {
      toast({ title: "Face crop upload failed", description: e?.message || "Please try again", variant: "destructive" });
      return null;
    } finally {
      setIsUploadingCrop(false);
    }
  }

  async function handleConfirmCropOnly() {
    const url = await uploadConfirmedCrop();
    if (url) {
      toast({ title: "Passport face photo confirmed" });
      if (mode === "confirm_crop") setMode("review");
    }
  }

  function submitApproval(photoUrl?: string | null) {
    if (!reviewingId) return;
    const packageId = selectedPackageId || mergedData.packageId;
    if (!packageId) {
      toast({ title: "Select a package first", variant: "destructive" });
      return;
    }
    approve.mutate({
      id: reviewingId,
      data: {
        ...editedFields,
        packageId,
        duplicateOverrideReason: duplicateOverrideReason || undefined,
        profilePhotoUrl: photoUrl || undefined,
      },
    });
  }

  function handleApproveClick() {
    if (!reviewingId) return;
    const packageId = selectedPackageId || mergedData.packageId;
    if (!packageId) {
      toast({ title: "Select a package first", variant: "destructive" });
      return;
    }
    // If a passport image exists and staff has not confirmed the auto-crop yet, prompt for confirmation
    if (detail?.passportImageUrl && !activePhotoUrl) {
      setMode("confirm_crop");
      return;
    }
    submitApproval(activePhotoUrl);
  }

  async function handleConfirmCropAndApprove() {
    const url = activePhotoUrl || (await uploadConfirmedCrop());
    if (!url) return;
    submitApproval(url);
  }

  function handleReject() {
    if (!reviewingId || !rejectReason.trim()) return;
    reject.mutate({ id: reviewingId, reason: rejectReason.trim() });
  }

  const packages = pkgData?.packages || [];
  const duplicateConfirmed = detail?.submission.duplicateStatus === "duplicate_confirmed";

  return (
    <div className="space-y-6" data-testid="page-admin-ai-registrations">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <p className="text-[#2D3199] text-xs font-bold uppercase tracking-widest mb-1">Management</p>
          <h1 className="text-2xl font-black text-[#0F172A]">AI Registrations</h1>
          <p className="text-[#64748B] text-sm mt-0.5">Review pilgrim registrations submitted via WhatsApp and Telegram</p>
        </div>
        <Button
          type="button"
          variant="outline"
          onClick={() => setConnectModalOpen(true)}
          className="self-start sm:self-auto rounded-xl border-[#C7CCF5] bg-[#F8FAFF] text-[#2D3199] hover:bg-[#EEF0FF] font-bold text-xs h-9 px-3.5 gap-1.5"
        >
          <Link2 className="w-3.5 h-3.5" />
          Connect Staff WhatsApp / Telegram
        </Button>
      </div>

      {stats && (
        <p className="text-sm text-[#64748B]">
          Pending review: {String((stats.byStatus as Record<string, number>)?.pending_review ?? 0)} · Provider fallbacks: {String(stats.geminiFallbackCount ?? 0)}
        </p>
      )}

      {Array.isArray(failedJobs?.jobs) && failedJobs.jobs.length > 0 && (
        <div className="border border-red-200 bg-red-50/40 rounded-xl p-4 space-y-2.5">
          <p className="font-semibold text-sm text-red-900">Some channel messages need attention</p>
          {(failedJobs.jobs as Array<{ id: string; direction: string; channel: string; attempts?: number; last_error?: string | null }>).map((job) => (
            <div key={job.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-lg bg-white border border-red-100 px-3 py-2.5">
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-semibold text-[#0F172A] capitalize">{job.channel} · {job.direction}</span>
                  {typeof job.attempts === "number" && (
                    <span className="text-[10px] font-bold rounded-full bg-red-50 text-red-700 border border-red-200 px-2 py-0.5">
                      Attempts: {job.attempts}
                    </span>
                  )}
                </div>
                {job.last_error && (
                  <p className="text-xs text-red-700 break-words">{job.last_error}</p>
                )}
              </div>
              <div className="flex gap-2 shrink-0">
                <Button variant="outline" size="sm" disabled={retryJob.isPending} onClick={() => retryJob.mutate(job.id)}>Retry</Button>
                <Button variant="outline" size="sm" disabled={skipJob.isPending} onClick={() => skipJob.mutate(job.id)}>Skip failed message</Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap gap-3">
        <Input
          aria-label="Search registrations"
          placeholder="Search name or contact"
          value={search}
          onChange={(e) => { setSearch(e.target.value); setPage(1); }}
          className="max-w-64"
        />
        <Select value={channelFilter} onValueChange={(v) => { setChannelFilter(v); setPage(1); }}>
          <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All channels</SelectItem>
            <SelectItem value="whatsapp">WhatsApp</SelectItem>
            <SelectItem value="telegram">Telegram</SelectItem>
          </SelectContent>
        </Select>
        <Select value={duplicateFilter} onValueChange={(v) => { setDuplicateFilter(v); setPage(1); }}>
          <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All duplicate results</SelectItem>
            <SelectItem value="duplicate_confirmed">Confirmed duplicate</SelectItem>
            <SelectItem value="possible_duplicate">Possible duplicate</SelectItem>
            <SelectItem value="no_duplicate_detected">No duplicate</SelectItem>
          </SelectContent>
        </Select>
        <Select value={statusFilter} onValueChange={(value) => { setStatusFilter(value); setPage(1); }}>
          <SelectTrigger className="w-48 rounded-xl border-[#DCE3F0]">
            <SelectValue placeholder="Filter by status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Submissions</SelectItem>
            <SelectItem value="pending_review">Pending Review</SelectItem>
            <SelectItem value="approved">Approved</SelectItem>
            <SelectItem value="rejected">Rejected</SelectItem>
          </SelectContent>
        </Select>
        <div className="flex-1" />
        <span className="text-sm text-[#64748B] self-center">{data?.total || 0} total</span>
      </div>

      {listError ? (
        <p role="alert" className="text-red-700">Unable to load registrations. Check your access and retry.</p>
      ) : isLoading ? (
        <div className="space-y-3">
          {[...Array(4)].map((_, i) => <div key={i} className="h-20 bg-white rounded-2xl animate-pulse border border-[#DCE3F0]" />)}
        </div>
      ) : submissions.length === 0 ? (
        <div className="bg-white rounded-2xl border border-[#DCE3F0] p-12 text-center">
          <Bot className="w-10 h-10 text-[#CBD5E1] mx-auto mb-3" />
          <p className="font-bold text-[#64748B]">No AI registrations</p>
        </div>
      ) : (
        <div className="space-y-3">
          {submissions.map((s) => {
            const cfg = STATUS_CONFIG[s.status] || STATUS_CONFIG.pending_review;
            const Icon = cfg.icon;
            const dupCfg = s.duplicateStatus ? DUPLICATE_CONFIG[s.duplicateStatus] : null;
            const actorBadge = getActorBadge(s);
            const ActorIcon = actorBadge.Icon;
            const isOpen = expanded === s.id;
            const name = s.reviewData?.fullName || s.snapshot?.fullName || s.displayName || "Unknown";
            return (
              <div key={s.id} className="bg-white rounded-2xl border border-[#DCE3F0] overflow-hidden">
                <div className="flex items-center gap-4 px-5 py-4 cursor-pointer hover:bg-[#F8FAFF]" onClick={() => setExpanded(isOpen ? null : s.id)}>
                  <div className={`w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 ${cfg.cls.split(" ").slice(0, 1).join(" ")}`}>
                    <Icon className={`w-4 h-4 ${cfg.cls.split(" ").slice(1, 2).join(" ")}`} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-0.5 flex-wrap">
                      <span className="font-black text-[#0F172A] text-sm">{name}</span>
                      <span className={`inline-flex items-center gap-1 text-[10px] border px-2 py-0.5 rounded-full font-bold ${actorBadge.cls}`}>
                        <ActorIcon className="w-2.5 h-2.5" />
                        {actorBadge.label}
                      </span>
                      {s.snapshot?.bulkId && (
                        <span className="text-[10px] border px-2 py-0.5 rounded-full text-indigo-700" title={`Group ${s.snapshot.bulkId}`}>
                          Group {String(s.snapshot.bulkId).slice(0, 8)} · {s.snapshot.bulkIndex}/{s.snapshot.bulkSize}
                        </span>
                      )}
                      <span className={`text-[10px] border px-2 py-0.5 rounded-full font-bold capitalize ${cfg.cls}`}>{cfg.label}</span>
                      {dupCfg && (
                        <span className={`text-[10px] border px-2 py-0.5 rounded-full font-bold ${dupCfg.cls}`}>{dupCfg.label}</span>
                      )}
                    </div>
                    <p className="text-xs text-[#64748B] flex items-center gap-1.5">
                      <MessageCircle className="w-3 h-3" />
                      {s.channel === "whatsapp" ? "WhatsApp" : "Telegram"} · {s.phone || "—"} · {formatDistanceToNow(new Date(s.createdAt), { addSuffix: true })}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    {s.status === "pending_review" && (
                      <Button
                        size="sm"
                        onClick={(e) => { e.stopPropagation(); openReview(s.id); }}
                        className="bg-[#2D3199] hover:bg-[#1C1F66] text-white rounded-xl text-xs h-8 px-3"
                      >
                        Review
                      </Button>
                    )}
                    {isOpen ? <ChevronUp className="w-4 h-4 text-[#94A3B8]" /> : <ChevronDown className="w-4 h-4 text-[#94A3B8]" />}
                  </div>
                </div>

                {isOpen && (
                  <div className="border-t border-[#F1F5F9] px-5 py-4 bg-[#F8FAFF] space-y-2">
                    <p className="text-xs font-bold text-[#64748B] uppercase tracking-wider mb-2">Collected Data</p>
                    {Object.entries({ ...(s.snapshot || {}), ...(s.reviewData || {}) })
                      .filter(([k]) => FIELD_LABELS[k])
                      .map(([field, value]) => (
                        <div key={field} className="grid grid-cols-3 gap-3 text-sm">
                          <span className="text-[#64748B] font-semibold">{FIELD_LABELS[field]}</span>
                          <span className="col-span-2 text-[#0F172A] truncate">{String(value || "—")}</span>
                        </div>
                      ))}
                    {s.status === "rejected" && s.rejectionReason && (
                      <div className="mt-3 pt-3 border-t border-[#DCE3F0]">
                        <p className="text-xs font-bold text-[#64748B] uppercase tracking-wider mb-1">Rejection Reason</p>
                        <p className="text-sm text-[#475569]">{s.rejectionReason}</p>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="flex items-center gap-3">
        <Button variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
        <span>Page {page}</span>
        <Button variant="outline" disabled={page * 30 >= (data?.total ?? 0)} onClick={() => setPage(page + 1)}>Next</Button>
        <Button variant="outline" className="ml-auto" disabled={purge.isPending} onClick={() => purge.mutate()}>
          Purge media older than 30 days
        </Button>
      </div>

      {/* Connect Staff WhatsApp / Telegram Modal */}
      <Dialog open={connectModalOpen} onOpenChange={setConnectModalOpen}>
        <DialogContent className="sm:max-w-xl rounded-2xl max-h-[88vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="font-black text-[#0F172A]">Connect Staff WhatsApp &amp; Telegram</DialogTitle>
          </DialogHeader>
          <ChannelRegistrationCard mode="staff" />
        </DialogContent>
      </Dialog>

      {/* Review dialog */}
      <Dialog open={!!reviewingId} onOpenChange={(o) => { if (!o) closeDialog(); }}>
        <DialogContent className="sm:max-w-2xl rounded-2xl max-h-[88vh] overflow-y-auto">
          <DialogHeader>
            <div className="flex items-center gap-2.5 flex-wrap">
              <DialogTitle className="font-black text-[#0F172A]">Review AI Registration</DialogTitle>
              {detail?.submission && (() => {
                const badge = getActorBadge(detail.submission);
                const BadgeIcon = badge.Icon;
                return (
                  <span className={`inline-flex items-center gap-1 text-[11px] border px-2.5 py-0.5 rounded-full font-bold ${badge.cls}`}>
                    <BadgeIcon className="w-3 h-3" />
                    {badge.label}
                  </span>
                );
              })()}
            </div>
          </DialogHeader>

          {detailError ? (
            <p role="alert">Unable to load this registration.</p>
          ) : !detail ? (
            <div className="py-8 text-center text-sm text-[#64748B]">Loading…</div>
          ) : (
            <div className="space-y-4 mt-2">
              {detail.submission.duplicateStatus && detail.submission.duplicateStatus !== "no_duplicate_detected" && (
                <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-xl p-3">
                  <ShieldAlert className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" />
                  <div className="text-xs text-red-700">
                    <p className="font-bold">{duplicateConfirmed ? "Duplicate confirmed" : "Possible duplicate"}</p>
                    {detail.submission.duplicateMatches?.map((m, i) => (
                      <p key={i}>{m.fullName || m.id} — {m.reason}</p>
                    ))}
                  </div>
                </div>
              )}

              {/* Passport Image + Auto-Crop Confirmation */}
              {detail.passportImageUrl && (
                <div className={`rounded-xl p-3 border space-y-2.5 ${mode === "confirm_crop" ? "bg-amber-50/70 border-amber-300" : "bg-[#F8FAFC] border-[#E2E8F0]"}`}>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-[#0F172A]">
                      <CropIcon className="w-3.5 h-3.5 text-[#2D3199]" />
                      <span>Passport Photo & Face Auto-Crop</span>
                    </div>
                    {activePhotoUrl ? (
                      <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                        <Check className="w-3 h-3" /> Face Photo Confirmed
                      </span>
                    ) : (
                      <span className="text-[11px] text-[#64748B]">
                        {cropUsingAi ? "AI auto-framed face — drag to adjust" : "Drag box to frame pilgrim's face"}
                      </span>
                    )}
                  </div>

                  {activePhotoUrl && activePreviewUrl ? (
                    <div className="flex items-center gap-4 bg-white rounded-xl p-3 border border-[#E2E8F0]">
                      <img
                        src={activePreviewUrl}
                        alt="Confirmed pilgrim photo"
                        className="w-20 h-20 rounded-xl object-cover border border-emerald-200 shadow-sm flex-shrink-0"
                      />
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-bold text-[#0F172A]">Cropped Pilgrim Headshot Saved</p>
                        <p className="text-xs text-[#64748B] mt-0.5">
                          This 400×400 portrait is saved to this submission and will be attached to the booking on approval.
                        </p>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="rounded-xl text-xs h-8"
                        onClick={() => { setIsRecropping(true); setConfirmedPhotoUrl(null); setConfirmedPreviewUrl(null); }}
                      >
                        <RotateCcw className="w-3 h-3 mr-1" /> Re-crop
                      </Button>
                    </div>
                  ) : (
                    <>
                      <div className="flex justify-center bg-white rounded-lg p-2 border border-[#E2E8F0]">
                        <ReactCrop
                          crop={crop}
                          onChange={(_, pct) => setCrop(pct)}
                          aspect={1}
                          minWidth={24}
                          minHeight={24}
                        >
                          <img
                            ref={cropImgRef}
                            src={detail.passportImageUrl}
                            alt="Passport"
                            crossOrigin={detail.passportImageUrl.startsWith("http") ? "use-credentials" : undefined}
                            className="max-h-72 rounded-md select-none"
                            onLoad={(e) => {
                              const img = e.currentTarget;
                              const init = calculateInitialCrop(faceBBox, img.naturalWidth, img.naturalHeight);
                              setCrop(init.crop);
                              setCropUsingAi(init.usingAi);
                            }}
                          />
                        </ReactCrop>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[11px] text-[#64748B]">
                          Adjust the square crop around the pilgrim&apos;s face, then confirm.
                        </p>
                        <div className="flex items-center gap-2">
                          {isRecropping && persistedPhotoUrl && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={isUploadingCrop}
                              onClick={() => setIsRecropping(false)}
                              className="rounded-xl text-xs h-7 text-[#64748B]"
                            >
                              Cancel
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={isUploadingCrop || !crop}
                            onClick={handleConfirmCropOnly}
                            className="rounded-xl text-xs h-7 border-[#2D3199]/30 text-[#2D3199] hover:bg-[#2D3199]/5"
                          >
                            <Check className="w-3 h-3 mr-1" />
                            {isUploadingCrop ? "Saving Crop…" : "Confirm Face Crop"}
                          </Button>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}

              <div className="flex items-center justify-between">
                <p className="text-xs font-bold text-[#64748B] uppercase tracking-wider">
                  Extraction: {detail.submission.extractionProvider || "none"}
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => retry.mutate(reviewingId!)}
                  disabled={retry.isPending || save.isPending || approve.isPending}
                  className="rounded-xl text-xs h-7"
                >
                  <RefreshCw className={`w-3 h-3 mr-1 ${retry.isPending ? "animate-spin" : ""}`} /> Retry Extraction
                </Button>
              </div>

              <div className="bg-[#F8FAFF] rounded-xl p-4 space-y-3">
                <p className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Pilgrim Details (editable)</p>
                {Object.keys(FIELD_LABELS).filter((f) => f !== "packageId").map((field) => {
                  if (field === "gender") {
                    const rawGender = String(editedFields.gender ?? mergedData.gender ?? "").trim();
                    const genderVal =
                      rawGender === "M" || rawGender.toLowerCase() === "male"
                        ? "M"
                        : rawGender === "F" || rawGender.toLowerCase() === "female"
                          ? "F"
                          : "__unspecified__";
                    return (
                      <div key={field} className="grid grid-cols-3 gap-3 items-center text-sm">
                        <label className="text-[#64748B] font-semibold text-xs">{FIELD_LABELS[field]}</label>
                        <Select
                          value={genderVal}
                          onValueChange={(val) =>
                            setEditedFields((f) => ({ ...f, gender: val === "__unspecified__" ? "" : val }))
                          }
                        >
                          <SelectTrigger className="col-span-2 h-8 text-sm rounded-lg">
                            <SelectValue placeholder="Select gender" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="__unspecified__">Not specified</SelectItem>
                            <SelectItem value="M">Male (M)</SelectItem>
                            <SelectItem value="F">Female (F)</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    );
                  }
                  return (
                    <div key={field} className="grid grid-cols-3 gap-3 items-center text-sm">
                      <label className="text-[#64748B] font-semibold text-xs">{FIELD_LABELS[field]}</label>
                      <Input
                        className="col-span-2 h-8 text-sm rounded-lg"
                        value={editedFields[field] ?? mergedData[field] ?? ""}
                        onChange={(e) => setEditedFields((f) => ({ ...f, [field]: e.target.value }))}
                      />
                    </div>
                  );
                })}
                <div className="grid grid-cols-3 gap-3 items-center text-sm">
                  <label className="text-[#64748B] font-semibold text-xs">Package</label>
                  <Select
                    value={selectedPackageId || mergedData.packageId || ""}
                    onValueChange={(pkgId) => {
                      setSelectedPackageId(pkgId);
                      setEditedFields((f) => ({ ...f, packageId: pkgId }));
                    }}
                  >
                    <SelectTrigger className="col-span-2 h-8 text-sm rounded-lg">
                      <SelectValue placeholder="Select package" />
                    </SelectTrigger>
                    <SelectContent>
                      {packages.map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name}{p.price ? ` — ₦${Number(p.price).toLocaleString("en-NG")}` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {Object.keys(editedFields).length > 0 && (
                  <Button size="sm" variant="outline" onClick={handleSaveEdits} disabled={save.isPending} className="rounded-xl text-xs h-7">
                    Save Edits
                  </Button>
                )}
              </div>

              {duplicateConfirmed && (
                <div>
                  <label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Override reason (required to approve)</label>
                  <Textarea
                    value={duplicateOverrideReason}
                    onChange={(e) => setDuplicateOverrideReason(e.target.value)}
                    placeholder="Explain why this is not a duplicate…"
                    className="mt-1 rounded-xl resize-none"
                    rows={2}
                  />
                </div>
              )}

              {mode === "reject" ? (
                <div>
                  <label className="text-xs font-bold text-[#64748B] uppercase tracking-wider">Rejection reason (required)</label>
                  <Textarea
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                    placeholder="Why is this registration being rejected?"
                    className="mt-1 rounded-xl resize-none"
                    rows={3}
                  />
                  <div className="flex gap-3 pt-3">
                    <Button variant="outline" onClick={() => setMode("review")} className="flex-1 rounded-xl">Back</Button>
                    <Button
                      onClick={handleReject}
                      disabled={reject.isPending || rejectReason.trim().length < 3}
                      className="flex-1 bg-red-600 hover:bg-red-700 text-white rounded-xl"
                    >
                      <XCircle className="w-4 h-4 mr-1.5" /> Confirm Reject
                    </Button>
                  </div>
                </div>
              ) : mode === "confirm_crop" ? (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-3.5 space-y-3">
                  <div>
                    <p className="text-sm font-bold text-amber-900">Confirm Passport Face Crop Before Approval</p>
                    <p className="text-xs text-amber-800 mt-0.5">
                      Review the auto-cropped face box on the passport photo above. Drag to fine-tune if needed, then confirm to save the headshot and approve this booking.
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setMode("review")}
                      disabled={isUploadingCrop || approve.isPending}
                      className="rounded-xl"
                    >
                      Back
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => submitApproval(null)}
                      disabled={isUploadingCrop || approve.isPending}
                      className="rounded-xl text-[#64748B]"
                    >
                      Approve Without Photo
                    </Button>
                    <Button
                      size="sm"
                      onClick={handleConfirmCropAndApprove}
                      disabled={isUploadingCrop || approve.isPending || !crop}
                      className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl"
                    >
                      <Check className="w-4 h-4 mr-1.5" />
                      {isUploadingCrop ? "Cropping & Uploading…" : approve.isPending ? "Approving…" : "Confirm Crop & Approve"}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex gap-3 pt-1">
                  <Button
                    onClick={() => setMode("reject")}
                    disabled={approve.isPending || isUploadingCrop}
                    variant="outline"
                    className="flex-1 rounded-xl border-red-200 text-red-600 hover:bg-red-50"
                  >
                    <XCircle className="w-4 h-4 mr-1.5" /> Reject
                  </Button>
                  <Button
                    onClick={handleApproveClick}
                    disabled={approve.isPending || save.isPending || retry.isPending || reject.isPending || isUploadingCrop || (duplicateConfirmed && duplicateOverrideReason.trim().length < 5)}
                    className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl"
                  >
                    <Send className="w-4 h-4 mr-1.5" />
                    {activePhotoUrl ? "Approve & Create Booking" : detail.passportImageUrl ? "Crop & Approve Booking" : "Approve & Create Booking"}
                  </Button>
                </div>
              )}

              {detail.audit.length > 0 && (
                <details className="pt-2">
                  <summary className="text-xs font-bold text-[#64748B] uppercase tracking-wider cursor-pointer">
                    Audit Timeline ({detail.audit.length})
                  </summary>
                  <div className="mt-2 space-y-1.5 max-h-40 overflow-y-auto">
                    {detail.audit.map((a) => (
                      <div key={a.id} className="text-xs text-[#64748B] flex justify-between">
                        <span>{a.event} <span className="text-[#94A3B8]">({a.actor})</span></span>
                        <span className="text-[#94A3B8]">{formatDistanceToNow(new Date(a.createdAt), { addSuffix: true })}</span>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
