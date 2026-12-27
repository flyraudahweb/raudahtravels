import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import {
  Check,
  Copy,
  MessageCircle,
  Send,
  Sparkles,
  ShieldAlert,
  Database,
  CheckCircle2,
  XCircle,
  AlertCircle,
  ChevronDown,
} from "lucide-react";

type FieldKind = "text" | "secret" | "number";

interface FieldDef {
  key: string;
  label: string;
  kind?: FieldKind;
  placeholder?: string;
  hint?: string;
  min?: number;
  max?: number;
}

const TWILIO_FIELDS: FieldDef[] = [
  {
    key: "twilioAccountSid",
    label: "Twilio Account SID",
    placeholder: "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    hint: "Starts with AC (34 characters) from Twilio Console.",
  },
  {
    key: "twilioAuthToken",
    label: "Twilio Auth Token",
    kind: "secret",
    hint: "Used to authenticate API calls and verify X-Twilio-Signature.",
  },
  {
    key: "twilioWhatsAppNumber",
    label: "Twilio WhatsApp Number",
    placeholder: "whatsapp:+14155238886",
    hint: "Sandbox number or approved Twilio WhatsApp sender (with or without whatsapp: prefix).",
  },
  {
    key: "twilioReviewContentSid",
    label: "Twilio Review Content SID (optional)",
    placeholder: "HXxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    hint: "Optional Content Template SID for review outcome alerts outside the 24h window.",
  },
  {
    key: "twilioPaymentContentSid",
    label: "Twilio Paystack Checkout Content SID (optional)",
    placeholder: "HXxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    hint: "Optional Content Template SID for Paystack checkout links ({{1}} booking ref, {{2}} amount, {{3}} checkout URL).",
  },
];

const PUBLIC_WHATSAPP_FIELD: FieldDef = {
  key: "whatsappPublicNumber",
  label: "Public WhatsApp Number (optional override)",
  placeholder: "+2348031234567",
  hint: "Optional override for wa.me launch links on the website and portals. Defaults to your Twilio WhatsApp number.",
};

const WHATSAPP_START_MESSAGE_FIELD: FieldDef = {
  key: "whatsappStartMessage",
  label: "Register on WhatsApp Start Message",
  placeholder: "Join total-lead (or Hi)",
  hint: "Pre-filled message sent when visitors tap Register on WhatsApp on the website (e.g. Join total-lead for Twilio trial, or Hi for live production). Leave blank to auto-detect.",
};

const META_FIELDS: FieldDef[] = [
  { key: "whatsappPhoneNumberId", label: "WhatsApp phone number ID", placeholder: "123456789012345" },
  { key: "whatsappAccessToken", label: "WhatsApp access token", kind: "secret" },
  { key: "whatsappAppSecret", label: "WhatsApp app secret", kind: "secret" },
  { key: "whatsappVerifyToken", label: "WhatsApp verification token", kind: "secret" },
  { key: "whatsappApiVersion", label: "WhatsApp API version", placeholder: "v21.0" },
  { key: "whatsappReviewTemplate", label: "Approved review template name", placeholder: "registration_review_update" },
  { key: "whatsappTemplateLanguage", label: "Template language (e.g. en)", placeholder: "en" },
];

const TELEGRAM_FIELDS: FieldDef[] = [
  { key: "telegramBotToken", label: "Telegram bot token", kind: "secret" },
  { key: "telegramWebhookSecret", label: "Telegram webhook secret", kind: "secret" },
  {
    key: "telegramBotUsername",
    label: "Telegram Bot Username",
    placeholder: "flyraudah_reg_bot",
    hint: "Without @ — powers all t.me registration deep links and the Paystack return button.",
  },
];

const AI_OCR_FIELDS: FieldDef[] = [
  { key: "geminiKey", label: "Gemini API key", kind: "secret" },
  { key: "mistralKey", label: "Mistral API key", kind: "secret" },
  { key: "geminiModel", label: "Gemini passport model", placeholder: "gemini-2.5-flash" },
  { key: "mistralModel", label: "Mistral passport model", placeholder: "mistral-small-latest" },
];

const STORAGE_AND_LIMIT_FIELDS: FieldDef[] = [
  { key: "r2AccountId", label: "Cloudflare R2 account ID" },
  { key: "r2BucketName", label: "Private passport bucket", placeholder: "raudah-uploads" },
  { key: "r2AccessKeyId", label: "R2 access key ID", kind: "secret" },
  { key: "r2SecretAccessKey", label: "R2 secret access key", kind: "secret" },
  { key: "sessionTtlHours", label: "Session expiry (hours)", kind: "number", min: 1, max: 720 },
  { key: "rateLimitPerMin", label: "Messages per person per minute", kind: "number", min: 1, max: 300 },
];

const ALL_FIELDS: FieldDef[] = [
  ...TWILIO_FIELDS,
  PUBLIC_WHATSAPP_FIELD,
  WHATSAPP_START_MESSAGE_FIELD,
  ...META_FIELDS,
  ...TELEGRAM_FIELDS,
  ...AI_OCR_FIELDS,
  ...STORAGE_AND_LIMIT_FIELDS,
];

const FIELD_LABEL_MAP: Record<string, string> = Object.fromEntries([
  ...ALL_FIELDS.map((f) => [f.key, f.label]),
  ["whatsappProvider", "WhatsApp Provider"],
  ["enabled", "Enable registration"],
  ["autoFallback", "Mistral auto-fallback"],
  ["autoApproveCleanRegistrations", "Hybrid Smart Auto-Approve (Normal Users)"],
  ["agentInstantPaymentChoice", "Linked Travel Agent Instant Payment Choice"],
]);

class RegistrationSettingsError extends Error {
  fields?: string[];
  constructor(message: string, fields?: string[]) {
    super(message);
    this.fields = fields;
  }
}

async function request(method = "GET", body?: unknown, suffix = "") {
  const response = await fetch(`/api/admin/registration-settings${suffix}`, {
    method,
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const rawFields = Array.isArray(data?.fields)
      ? data.fields.map((f: unknown) => String(f)).filter(Boolean)
      : undefined;
    const baseMsg = data?.error || "Could not load registration settings";
    const detailedMsg = rawFields?.length
      ? `${baseMsg}: ${rawFields.map((k: string) => FIELD_LABEL_MAP[k] || k).join(", ")}`
      : baseMsg;
    throw new RegistrationSettingsError(detailedMsg, rawFields);
  }
  return data;
}

function CopyableUrlBox({
  label,
  url,
  note,
}: {
  label: string;
  url: string;
  note?: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback: ignore if clipboard blocked
    }
  };

  return (
    <div className="rounded-xl border border-[#DCE3F0] bg-[#F8FAFF] p-3 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-black uppercase tracking-wider text-[#2D3199]">
          {label}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={handleCopy}
          className="h-7 rounded-lg px-2.5 text-xs border-[#DCE3F0] bg-white"
        >
          {copied ? (
            <>
              <Check className="w-3 h-3 mr-1 text-emerald-600" />
              Copied
            </>
          ) : (
            <>
              <Copy className="w-3 h-3 mr-1" />
              Copy URL
            </>
          )}
        </Button>
      </div>
      <code className="block break-all rounded-lg bg-white border border-[#E2E8F0] px-2.5 py-1.5 font-mono text-xs text-[#0F172A] select-all">
        {url}
      </code>
      {note && <p className="text-[11px] text-[#64748B]">{note}</p>}
    </div>
  );
}

export default function RegistrationAgentSettings() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const { data, error, isLoading } = useQuery({
    queryKey: ["registration-settings"],
    queryFn: () => request(),
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });
  const [draft, setDraft] = useState<Record<string, any>>({});
  const [busy, setBusy] = useState(false);
  const [invalidFields, setInvalidFields] = useState<string[]>([]);
  const [checks, setChecks] = useState<
    Array<{ integration: string; status: string; message: string }>
  >([]);

  if (isLoading) return <p className="text-sm text-slate-600">Loading registration settings…</p>;
  if (error) return <p className="text-sm text-red-700">{(error as Error).message}</p>;

  const values: Record<string, any> = {
    ...(data ?? {}),
    whatsappProvider: data?.whatsappProvider === "meta" ? "meta" : "twilio",
    ...draft,
  };

  const whatsappProvider: "twilio" | "meta" =
    values.whatsappProvider === "meta" ? "meta" : "twilio";
  const webhookBaseUrl = (data?.webhookBaseUrl || window.location.origin).replace(/\/+$/, "");
  const hasSavedTwilioCreds = Boolean(
    (data?.twilioAccountSid && String(data.twilioAccountSid).trim()) ||
    data?.twilioAuthTokenSet ||
    (data?.twilioWhatsAppNumber && String(data.twilioWhatsAppNumber).trim()),
  );
  const hasSavedMetaCreds = Boolean(
    data?.whatsappAccessTokenSet ||
    (data?.whatsappPhoneNumberId && String(data.whatsappPhoneNumberId).trim()),
  );
  const metaFallbackActive =
    whatsappProvider === "twilio" && !hasSavedTwilioCreds && hasSavedMetaCreds;

  const updateField = (key: string, val: unknown) => {
    if (invalidFields.includes(key)) {
      setInvalidFields((prev) => prev.filter((f) => f !== key));
    }
    setDraft((prev) => ({ ...prev, [key]: val }));
  };

  const renderField = (field: FieldDef) => {
    const kind = field.kind || "text";
    const isInvalid = invalidFields.includes(field.key);
    const isSavedSecret = kind === "secret" && Boolean(data?.[`${field.key}Set`]);

    return (
      <div key={field.key} className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={`registration-${field.key}`} className="text-xs font-semibold text-[#334155]">
            {field.label}
          </Label>
          {isSavedSecret && (
            <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-full">
              Saved
            </span>
          )}
        </div>
        <Input
          id={`registration-${field.key}`}
          type={kind === "secret" ? "password" : kind === "number" ? "number" : "text"}
          autoComplete={kind === "secret" ? "new-password" : "off"}
          value={values[field.key] ?? ""}
          placeholder={
            isSavedSecret ? "Saved — enter only to replace" : field.placeholder
          }
          min={kind === "number" ? (field.min ?? 1) : undefined}
          max={kind === "number" ? field.max : undefined}
          className={`rounded-xl ${isInvalid ? "border-red-500 ring-1 ring-red-400" : ""}`}
          onChange={(e) => {
            if (kind === "number") {
              const raw = e.target.value;
              updateField(field.key, raw === "" ? "" : Number(raw));
            } else {
              updateField(field.key, e.target.value);
            }
          }}
        />
        {field.hint && <p className="text-[11px] text-[#64748B] leading-snug">{field.hint}</p>}
        {isInvalid && (
          <p className="text-[11px] font-semibold text-red-600">
            Please check the format of this field.
          </p>
        )}
      </div>
    );
  };

  const save = async () => {
    setBusy(true);
    setInvalidFields([]);
    try {
      const payload: Record<string, unknown> = {
        enabled: Boolean(values.enabled),
        whatsappProvider,
        autoFallback: Boolean(values.autoFallback),
        autoApproveCleanRegistrations: Boolean(values.autoApproveCleanRegistrations),
        agentInstantPaymentChoice:
          values.agentInstantPaymentChoice === undefined
            ? true
            : Boolean(values.agentInstantPaymentChoice),
      };
      for (const field of ALL_FIELDS) {
        const val = values[field.key];
        if (field.kind === "number") {
          if (val !== "" && val !== null && val !== undefined && !(typeof val === "string" && val.trim() === "")) {
            const parsedNum = Number(val);
            if (Number.isFinite(parsedNum)) payload[field.key] = parsedNum;
          }
        } else if (val !== undefined) {
          payload[field.key] = val;
        }
      }

      const next = await request("PUT", payload);
      qc.setQueryData(["registration-settings"], next);
      void qc.invalidateQueries({ queryKey: ["public-channel-registration-home"] });
      setDraft({});
      setChecks([]);
      toast({
        title: "Registration settings saved",
        description:
          "Changes take effect immediately. Empty secret fields keep the saved credential.",
      });
    } catch (err) {
      if (err instanceof RegistrationSettingsError && err.fields?.length) {
        setInvalidFields(err.fields);
      }
      toast({
        title: "Could not save",
        description: (err as Error).message,
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  const check = async () => {
    setBusy(true);
    try {
      const result = await request("POST", {}, "/check");
      toast({ title: "Configuration checked", description: result.message });
    } catch (err) {
      toast({
        title: "Configuration needs attention",
        description: (err as Error).message,
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  const testConnections = async () => {
    setBusy(true);
    setChecks([]);
    try {
      const result = await request("POST", {}, "/test-connections");
      setChecks(result.checks || []);
    } catch (err) {
      toast({
        title: "Connection checks failed",
        description: (err as Error).message,
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* 1. Master Switch & WhatsApp Provider Toggle */}
      <div className="rounded-2xl border border-[#DCE3F0] bg-white p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Switch
              id="registration-enabled"
              checked={!!values.enabled}
              onCheckedChange={(enabled) => updateField("enabled", enabled)}
            />
            <div>
              <Label htmlFor="registration-enabled" className="font-bold text-[#0F172A] cursor-pointer">
                Enable WhatsApp / Telegram registration
              </Label>
              <p className="text-xs text-[#64748B]">
                Credentials are encrypted and never displayed again. Leave a secret blank to keep it; enter a replacement to rotate it.
              </p>
            </div>
          </div>
          <span
            className={`inline-flex items-center gap-1.5 self-start sm:self-center rounded-full px-3 py-1 text-xs font-bold border ${
              values.enabled
                ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                : "bg-slate-100 text-slate-600 border-slate-200"
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${values.enabled ? "bg-emerald-500" : "bg-slate-400"}`}
            />
            {values.enabled ? "Enabled" : "Disabled"}
          </span>
        </div>

        {!data?.encryptionReady && (
          <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <p>
              The server needs a persistent <code className="font-mono font-bold">SETTINGS_ENCRYPTION_KEY</code> before credentials can be saved. Ask your deployment administrator to configure it.
            </p>
          </div>
        )}

        {/* Payment Link & Auto-Approval Flow */}
        <div className="space-y-3 pt-3 border-t border-[#F1F5F9]">
          <Label className="text-xs font-black uppercase tracking-wider text-[#64748B]">
            Payment Link &amp; Auto-Approval Flow
          </Label>

          <div className="rounded-xl border border-[#DCE3F0] bg-[#F8FAFF] p-3.5 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <Switch
                  id="registration-autoApproveCleanRegistrations"
                  checked={Boolean(values.autoApproveCleanRegistrations)}
                  onCheckedChange={(checked) => updateField("autoApproveCleanRegistrations", checked)}
                  className="mt-0.5"
                />
                <div className="space-y-0.5">
                  <Label
                    htmlFor="registration-autoApproveCleanRegistrations"
                    className="font-bold text-sm text-[#0F172A] cursor-pointer"
                  >
                    Hybrid Smart Auto-Send Payment Link (Normal Users)
                  </Label>
                  <p className="text-xs text-[#64748B] leading-relaxed">
                    When enabled, clean pilgrim registrations (clear AI passport scan, &gt;6 months passport validity, open package seats, and zero duplicates) are auto-booked and sent a full-amount Paystack link immediately in WhatsApp/Telegram — while flagged with a <strong>Needs Passport Spot-Check</strong> badge in Admin. Blurry, expiring, or duplicate submissions still route to Admin Review first.
                  </p>
                </div>
              </div>
              <span
                className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-bold border ${
                  values.autoApproveCleanRegistrations
                    ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                    : "bg-slate-100 text-slate-600 border-slate-200"
                }`}
              >
                {values.autoApproveCleanRegistrations ? "Instant Clean Pay" : "Admin Review First"}
              </span>
            </div>

            <div className="flex items-start justify-between gap-3 pt-3 border-t border-[#E2E8F0]">
              <div className="flex items-start gap-3">
                <Switch
                  id="registration-agentInstantPaymentChoice"
                  checked={
                    values.agentInstantPaymentChoice === undefined
                      ? true
                      : Boolean(values.agentInstantPaymentChoice)
                  }
                  onCheckedChange={(checked) => updateField("agentInstantPaymentChoice", checked)}
                  className="mt-0.5"
                />
                <div className="space-y-0.5">
                  <Label
                    htmlFor="registration-agentInstantPaymentChoice"
                    className="font-bold text-sm text-[#0F172A] cursor-pointer"
                  >
                    Linked Travel Agent Instant Payment Choice (Paystack or My Wallet)
                  </Label>
                  <p className="text-xs text-[#64748B] leading-relaxed">
                    Allows verified linked Travel Agents registering a pilgrim on a selected package to book immediately at Agency Net Price and choose right in WhatsApp/Telegram between a <strong>Full-Amount Paystack Link</strong> or paying directly from their <strong>Agent Wallet</strong> (with automatic Official Payment Receipt).
                  </p>
                </div>
              </div>
              <span
                className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-bold border ${
                  values.agentInstantPaymentChoice !== false
                    ? "bg-indigo-50 text-[#2D3199] border-indigo-200"
                    : "bg-slate-100 text-slate-600 border-slate-200"
                }`}
              >
                {values.agentInstantPaymentChoice !== false ? "Enabled" : "Review First"}
              </span>
            </div>
          </div>
        </div>

        <div className="space-y-2.5 pt-2 border-t border-[#F1F5F9]">
          <Label className="text-xs font-black uppercase tracking-wider text-[#64748B]">
            WhatsApp Provider
          </Label>
          <div
            role="radiogroup"
            aria-label="WhatsApp Provider"
            className="grid grid-cols-1 md:grid-cols-2 gap-3"
          >
            <button
              type="button"
              role="radio"
              aria-checked={whatsappProvider === "twilio"}
              onClick={() => updateField("whatsappProvider", "twilio")}
              className={`text-left rounded-2xl border-2 p-4 transition-all ${
                whatsappProvider === "twilio"
                  ? "border-[#2D3199] bg-[#F8FAFF] shadow-sm"
                  : "border-[#E2E8F0] bg-white hover:border-[#2D3199]/40"
              }`}
            >
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="font-black text-sm text-[#0F172A] flex items-center gap-2">
                  <MessageCircle className="w-4 h-4 text-[#25D366]" />
                  Twilio WhatsApp
                </span>
                <span className="rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-bold text-emerald-700">
                  Recommended — Quick Start
                </span>
              </div>
              <p className="text-xs text-[#64748B] leading-relaxed">
                Fastest setup with Twilio Sandbox or an approved Twilio WhatsApp sender. No Meta Business app review needed to start testing.
              </p>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={whatsappProvider === "meta"}
              onClick={() => updateField("whatsappProvider", "meta")}
              className={`text-left rounded-2xl border-2 p-4 transition-all ${
                whatsappProvider === "meta"
                  ? "border-[#2D3199] bg-[#F8FAFF] shadow-sm"
                  : "border-[#E2E8F0] bg-white hover:border-[#2D3199]/40"
              }`}
            >
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="font-black text-sm text-[#0F172A] flex items-center gap-2">
                  <MessageCircle className="w-4 h-4 text-[#2D3199]" />
                  Meta WhatsApp Cloud API (Direct)
                </span>
                <span className="rounded-full bg-slate-100 border border-slate-200 px-2 py-0.5 text-[10px] font-bold text-slate-600">
                  Direct
                </span>
              </div>
              <p className="text-xs text-[#64748B] leading-relaxed">
                Connect directly to Meta Graph API using your verified WhatsApp Business Phone Number ID and system user token.
              </p>
            </button>
          </div>
          <p className="text-xs text-[#2D3199] bg-[#EEF0FF]/70 border border-[#C7CCF5]/70 rounded-xl px-3.5 py-2">
            Start with Twilio Sandbox or a Twilio WhatsApp sender today, then switch to Meta Cloud API anytime — all sessions and linked accounts stay intact.
          </p>
        </div>

        {/* Shared Public WhatsApp Number override & Start Message (single unique DOM ids) */}
        <div id="settings-greeting" tabIndex={-1} className="scroll-mt-[calc(8rem+var(--raudah-safe-top))] md:scroll-mt-20 xl:scroll-mt-4 rounded-xl border border-[#DCE3F0] bg-[#F6F8FE] p-3">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {renderField(PUBLIC_WHATSAPP_FIELD)}
            {renderField(WHATSAPP_START_MESSAGE_FIELD)}
          </div>
        </div>
      </div>

      {/* 2. Twilio WhatsApp Configuration */}
      {whatsappProvider === "twilio" ? (
        <div className="rounded-2xl border-2 border-[#2D3199]/20 bg-white p-5 space-y-4">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-center">
                <MessageCircle className="w-4 h-4 text-[#25D366]" />
              </div>
              <div>
                <h3 className="font-black text-sm text-[#0F172A]">Twilio WhatsApp Configuration</h3>
                <p className="text-xs text-[#64748B]">Active WhatsApp provider</p>
              </div>
            </div>
            <span className="rounded-full bg-[#EEF0FF] border border-[#C7CCF5] px-2.5 py-0.5 text-[11px] font-bold text-[#2D3199]">
              Active Provider
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {TWILIO_FIELDS.map(renderField)}
          </div>

          <CopyableUrlBox
            label="Twilio WhatsApp Webhook URL (HTTP POST)"
            url={`${webhookBaseUrl}/api/whatsapp/twilio/webhook`}
            note="Note: /api/whatsapp/webhook also auto-detects and routes Twilio webhooks automatically."
          />

          <div className="rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] p-4 text-xs text-[#334155] space-y-2">
            <p className="font-black text-[#0F172A] uppercase tracking-wider text-[11px]">
              Twilio Sandbox &amp; Production Quick Setup
            </p>
            <ol className="list-decimal list-inside space-y-1.5 leading-relaxed">
              <li>
                Open <strong>Twilio Console → Messaging → Try it out → Send a WhatsApp message</strong> (for Sandbox) or <strong>Senders → WhatsApp senders</strong> (for Production).
              </li>
              <li>
                Paste your <strong>Account SID</strong>, <strong>Auth Token</strong>, and <strong>WhatsApp Number</strong> (e.g. <code className="font-mono">whatsapp:+14155238886</code> for Sandbox) into the fields above.
              </li>
              <li>
                In Twilio Sandbox Settings (or Sender Webhook config), set <strong>When a message comes in</strong> to the Webhook URL above using <strong>HTTP POST</strong>.
              </li>
              <li>
                Click <strong>Save registration settings</strong>, run <strong>Check saved configuration</strong> and <strong>Test provider connections</strong>, then toggle registration on and message your Twilio number!
              </li>
            </ol>
          </div>
        </div>
      ) : (
        <details className="group rounded-2xl border border-[#DCE3F0] bg-white overflow-hidden">
          <summary className="flex items-center justify-between gap-2 px-5 py-4 cursor-pointer select-none hover:bg-[#F8FAFF]">
            <div className="flex items-center gap-2.5">
              <MessageCircle className="w-4 h-4 text-[#25D366]" />
              <span className="font-bold text-sm text-[#0F172A]">
                Twilio WhatsApp Configuration (Standby)
              </span>
            </div>
            <ChevronDown className="w-4 h-4 text-[#64748B] transition-transform group-open:rotate-180" />
          </summary>
          <div className="border-t border-[#F1F5F9] p-5 space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {TWILIO_FIELDS.map(renderField)}
            </div>
            <CopyableUrlBox
              label="Twilio WhatsApp Webhook URL (HTTP POST)"
              url={`${webhookBaseUrl}/api/whatsapp/twilio/webhook`}
              note="Note: /api/whatsapp/webhook also auto-detects and routes Twilio webhooks automatically."
            />
          </div>
        </details>
      )}

      {/* 3. Meta WhatsApp Cloud API Configuration */}
      {whatsappProvider === "meta" ? (
        <div className="rounded-2xl border-2 border-[#2D3199]/20 bg-white p-5 space-y-4">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-xl bg-[#EEF0FF] border border-[#C7CCF5] flex items-center justify-center">
                <MessageCircle className="w-4 h-4 text-[#2D3199]" />
              </div>
              <div>
                <h3 className="font-black text-sm text-[#0F172A]">
                  Meta WhatsApp Cloud API Configuration
                </h3>
                <p className="text-xs text-[#64748B]">Active WhatsApp provider</p>
              </div>
            </div>
            <span className="rounded-full bg-[#EEF0FF] border border-[#C7CCF5] px-2.5 py-0.5 text-[11px] font-bold text-[#2D3199]">
              Active Provider
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {META_FIELDS.map(renderField)}
          </div>

          <CopyableUrlBox
            label="Meta WhatsApp Webhook Callback URL"
            url={`${webhookBaseUrl}/api/whatsapp/webhook`}
            note="The WhatsApp review template must have two body parameters: outcome and booking reference/rejection reason."
          />
        </div>
      ) : (
        <details
          key={metaFallbackActive ? "meta-fallback-open" : "meta-standby"}
          open={metaFallbackActive}
          className={`group rounded-2xl bg-white overflow-hidden ${
            metaFallbackActive ? "border-2 border-amber-300" : "border border-[#DCE3F0]"
          }`}
        >
          <summary className="flex items-center justify-between gap-2 px-5 py-4 cursor-pointer select-none hover:bg-[#F8FAFF]">
            <div className="flex items-center gap-2.5 flex-wrap">
              <MessageCircle className="w-4 h-4 text-[#2D3199]" />
              <span className="font-bold text-sm text-[#0F172A]">
                Meta WhatsApp Cloud API Configuration {metaFallbackActive ? "(Fallback Active)" : "(Optional / Pre-configure for Direct Switch)"}
              </span>
              {metaFallbackActive && (
                <span className="rounded-full bg-amber-50 border border-amber-200 px-2.5 py-0.5 text-[10px] font-bold text-amber-800">
                  Currently active via Meta Cloud API fallback — switch provider to Meta or add Twilio credentials to migrate
                </span>
              )}
            </div>
            <ChevronDown className="w-4 h-4 text-[#64748B] shrink-0 transition-transform group-open:rotate-180" />
          </summary>
          <div className="border-t border-[#F1F5F9] p-5 space-y-4">
            {metaFallbackActive ? (
              <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <p>
                  Currently active via Meta Cloud API fallback — switch provider to Meta or add Twilio credentials to migrate.
                </p>
              </div>
            ) : (
              <p className="text-xs text-[#64748B]">
                Pre-fill your Meta Cloud API credentials anytime so you can switch from Twilio to Meta in one click.
              </p>
            )}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {META_FIELDS.map(renderField)}
            </div>
            <CopyableUrlBox
              label="Meta WhatsApp Webhook Callback URL"
              url={`${webhookBaseUrl}/api/whatsapp/webhook`}
              note="The WhatsApp review template must have two body parameters: outcome and booking reference/rejection reason."
            />
          </div>
        </details>
      )}

      {/* 4. Telegram Bot Configuration */}
      <div className="rounded-2xl border border-[#DCE3F0] bg-white p-5 space-y-4">
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-xl bg-sky-50 border border-sky-200 flex items-center justify-center">
            <Send className="w-4 h-4 text-[#229ED9]" />
          </div>
          <div>
            <h3 className="font-black text-sm text-[#0F172A]">Telegram Bot Configuration</h3>
            <p className="text-xs text-[#64748B]">
              Works alongside WhatsApp — configure your Telegram bot token, secret, and public username.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {TELEGRAM_FIELDS.map(renderField)}
        </div>

        <CopyableUrlBox
          label="Telegram Webhook URL"
          url={`${webhookBaseUrl}/api/telegram/webhook`}
          note="Register via setWebhook with secret_token matching the Telegram Webhook Secret saved above."
        />
      </div>

      {/* 5. AI OCR, Private R2 Storage & Session Limits */}
      <div className="rounded-2xl border border-[#DCE3F0] bg-white p-5 space-y-5">
        <div className="space-y-4">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl bg-purple-50 border border-purple-200 flex items-center justify-center">
              <Sparkles className="w-4 h-4 text-purple-600" />
            </div>
            <div>
              <h3 className="font-black text-sm text-[#0F172A]">AI Passport OCR &amp; Models</h3>
              <p className="text-xs text-[#64748B]">
                Gemini and Mistral keys entered here override the existing AI Integration keys.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {AI_OCR_FIELDS.map(renderField)}
          </div>

          <div className="flex items-center gap-3 pt-1">
            <Switch
              id="registration-autoFallback"
              checked={!!values.autoFallback}
              onCheckedChange={(autoFallback) => updateField("autoFallback", autoFallback)}
            />
            <Label htmlFor="registration-autoFallback" className="text-sm text-[#334155] cursor-pointer">
              Automatically fall back to Mistral
            </Label>
          </div>
        </div>

        <div className="border-t border-[#F1F5F9] pt-5 space-y-4">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-xl bg-slate-100 border border-slate-200 flex items-center justify-center">
              <Database className="w-4 h-4 text-slate-600" />
            </div>
            <div>
              <h3 className="font-black text-sm text-[#0F172A]">
                Private R2 Storage &amp; Session Limits
              </h3>
              <p className="text-xs text-[#64748B]">
                Registration requires private passport storage. Create the private R2 bucket first and grant get, put, list and delete access. Once storage is configured, its location is fixed to preserve access to existing documents; credentials can be rotated.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {STORAGE_AND_LIMIT_FIELDS.map(renderField)}
          </div>
        </div>
      </div>

      {/* 6. Save, Check Configuration & Test Connections */}
      <div className="space-y-4">
        <div className="flex flex-wrap gap-3">
          <Button
            disabled={busy}
            onClick={save}
            className="bg-[#2D3199] hover:bg-[#1C1F66] text-white rounded-xl"
          >
            Save registration settings
          </Button>
          <Button variant="outline" disabled={busy} onClick={check} className="rounded-xl">
            Check saved configuration
          </Button>
          <Button variant="outline" disabled={busy} onClick={testConnections} className="rounded-xl">
            Test provider connections
          </Button>
        </div>

        {checks.length > 0 && (
          <div className="space-y-2" aria-live="polite">
            {checks.map((c) => {
              const passed = c.status === "passed";
              const failed = c.status === "failed";
              return (
                <div
                  key={c.integration}
                  className={`flex items-start gap-2.5 rounded-xl border p-3 text-sm ${
                    passed
                      ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                      : failed
                        ? "border-red-200 bg-red-50 text-red-900"
                        : "border-slate-200 bg-slate-50 text-slate-800"
                  }`}
                >
                  {passed ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                  ) : failed ? (
                    <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                  ) : (
                    <AlertCircle className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
                  )}
                  <div>
                    <p className="font-semibold">
                      {c.integration}: {c.status.replaceAll("_", " ")}
                    </p>
                    <p className="text-xs mt-0.5">{c.message}</p>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Operational Testing & Bulk Registration Guide */}
      <div className="rounded-2xl bg-slate-50 border border-[#E2E8F0] p-4 text-xs text-slate-700 space-y-2 leading-relaxed">
        <p className="font-bold text-sm text-[#0F172A]">Testing, Linking &amp; Bulk Registration</p>
        <p>
          Save credentials with registration disabled, then run <strong>Check saved configuration</strong> and <strong>Test provider connections</strong> before enabling live traffic.
        </p>
        <p>
          <strong>Pilgrims:</strong> Send <code className="font-mono">/start</code> (or tap a WhatsApp/Telegram link on any package page), snap a passport photo, and confirm to create a review draft.
        </p>
        <p>
          <strong>Agents &amp; Staff:</strong> Open your Portal and click <strong>Connect WhatsApp / Telegram</strong> to get a 1-tap <code className="font-mono">LINK-XXXXXX</code> code. Once linked, Agents automatically attribute clients to their agency &amp; commission, and authorized Staff can confirm instant bookings with immediate Paystack checkout links.
        </p>
        <p>
          <strong>Groups:</strong> Send <code className="font-mono">/bulk 3</code> (2–20 pilgrims). Contact number and package are reused across the group; send <code className="font-mono">/cancel</code> anytime to stop intake.
        </p>
      </div>
    </div>
  );
}
