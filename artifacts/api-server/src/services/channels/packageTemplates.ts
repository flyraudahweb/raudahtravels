import type { RegistrationConfig } from "../registration/config";
import type { OutboundReply } from "./ChannelAdapter";

// Match the exact reviewed English text. Never substitute promotional templates.
export const packageTemplates = {
  reminder:
    "Your FlyRaudah booking {{1}} is reserved until {{2}}. If you still need to pay, reply to request your payment link. If you have already paid, please do not pay again.",
  reserved:
    "Your FlyRaudah reservation {{1}} is awaiting payment. The payment deadline is {{2}}. Reply for help with this reservation.",
  confirmed:
    "FlyRaudah has confirmed your booking {{1}}. You can review your travel details in My Bookings on flyraudah.com.ng.",
  receipt:
    "FlyRaudah received {{2}} for booking {{1}}. Your payment receipt and booking slip are available in your account. Reply for assistance.",
  expired:
    "The payment window for FlyRaudah booking {{1}} has closed and the reserved space has been released. If you paid, reply for assistance before making another payment.",
  visa: "Your visa status for FlyRaudah booking {{1}} has changed to {{2}}. Reply with /track to check your travel documents.",
  ticket:
    "Your flight ticket for FlyRaudah booking {{1}} is ready. Please check the passenger name and travel dates in your booking. Reply for help.",
  departure:
    "Your FlyRaudah booking {{1}} is scheduled for departure on {{2}}. Check your ticket for the latest airport and departure time.",
  status:
    "The status of your FlyRaudah booking {{1}} has changed to {{2}}. Reply for help with this booking.",
} as const;
export type PackageTemplate = keyof typeof packageTemplates;
export type PackageNotice = {
  kind: PackageTemplate;
  reference: string;
  value?: string;
};

type Content = {
  friendly_name: string;
  sid: string;
  language: string;
  types?: { "twilio/text"?: { body?: string } };
  approval_requests?: { status?: string; category?: string };
};
export function approvedTemplates(items: Content[]) {
  const result = new Map<PackageTemplate, string>();
  for (const key of Object.keys(packageTemplates) as PackageTemplate[]) {
    const item = items.find(
      (x) =>
        x.friendly_name === "flyraudah_" + key + "_v1" &&
        x.language === "en" &&
        x.approval_requests?.status === "approved" &&
        x.approval_requests.category === "UTILITY" &&
        /^HX[0-9a-f]{32}$/i.test(x.sid) &&
        x.types?.["twilio/text"]?.body === packageTemplates[key],
    );
    if (item) result.set(key, item.sid);
  }
  return result;
}

let cache:
  | {
      account: string;
      until: number;
      items: Promise<Map<PackageTemplate, string>>;
    }
  | undefined;
const MAX_TEMPLATE_PAGES = 5;

export async function packageSid(
  config: RegistrationConfig,
  kind: PackageTemplate,
) {
  if (
    config.twilioWhatsAppNumber.replace(/\D/g, "") === "14155238886" ||
    !config.twilioAccountSid
  )
    return;
  const account = config.twilioAccountSid;
  if (!cache || cache.account !== account || cache.until < Date.now()) {
    const authHeader =
      "Basic " +
      Buffer.from(account + ":" + config.twilioAuthToken).toString("base64");
    const items = (async () => {
      const allContents: Content[] = [];
      let nextUrl: string | null =
        "https://content.twilio.com/v1/ContentAndApprovals?PageSize=100";
      for (let page = 0; page < MAX_TEMPLATE_PAGES && nextUrl; page++) {
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(nextUrl);
        } catch {
          break;
        }
        if (
          parsedUrl.protocol !== "https:" ||
          parsedUrl.hostname.toLowerCase() !== "content.twilio.com" ||
          parsedUrl.port !== ""
        ) {
          break;
        }
        const r = await fetch(parsedUrl.toString(), {
          headers: { Authorization: authHeader },
          redirect: "error",
          signal: AbortSignal.timeout(4000),
        });
        if (!r.ok) throw new Error("Template status unavailable");
        const json = (await r.json()) as {
          contents?: Content[];
          meta?: { next_page_url?: string | null };
        };
        if (Array.isArray(json.contents)) {
          allContents.push(...json.contents);
        }
        const candidateNext = json.meta?.next_page_url;
        nextUrl =
          typeof candidateNext === "string" && candidateNext.trim()
            ? candidateNext.trim()
            : null;
      }
      return approvedTemplates(allContents);
    })().catch(() => {
      if (cache?.account === account) cache = undefined;
      throw new Error("Twilio template status unavailable");
    });
    cache = { account, items, until: Date.now() + 300_000 };
  }
  return (await cache.items).get(kind);
}

export async function preparePackageTemplate(
  config: RegistrationConfig,
  reply: OutboundReply,
) {
  const notice = reply.packageNotice;
  if (!notice || reply.twilioContent) return;
  const contentSid = await packageSid(config, notice.kind);
  if (!contentSid)
    throw new Error("Approved WhatsApp utility template unavailable");
  const variables: Record<string, string> = { "1": notice.reference };
  if (packageTemplates[notice.kind].includes("{{2}}")) {
    if (!notice.value) throw new Error("Missing booking notice value");
    variables["2"] = notice.value;
  }
  reply.twilioContent = { contentSid, variables };
  reply.text = packageTemplates[notice.kind]
    .replace("{{1}}", () => notice.reference)
    .replace("{{2}}", () => notice.value || "");
  // Media remains available in active chats. Never send it as free-form media outside the window.
  delete reply.paystackReceiptId;
  delete reply.journeyUpdate;
}
