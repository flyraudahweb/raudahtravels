import * as ReactQuery from "@tanstack/react-query";

export function useOptionalQueryClient(): ReactQuery.QueryClient | null {
  try {
    if ("useQueryClient" in ReactQuery && typeof ReactQuery.useQueryClient === "function") {
      return ReactQuery.useQueryClient();
    }
  } catch {
    // Isolated tests may mock @tanstack/react-query without useQueryClient.
  }
  return null;
}

type Settlement = {
  payment: { id: string; bookingId: string; reference: string; amount: number; method: "paystack"; status: "verified"; createdAt: string };
  balance: { totalPrice: number; amountPaid: number; status: string; archived: boolean };
  bookingConfirmed: boolean;
};
export type PaymentOutcome = { reference: string; settlement?: Settlement };

export function fullyPaid(result?: Settlement) {
  return !!result && result.bookingConfirmed && !result.balance.archived &&
    result.balance.status === "confirmed" && result.balance.amountPaid >= result.balance.totalPrice;
}

export async function packagePayment(action: "initialize" | "verify", body: object) {
  const response = await fetch("/api/payments/paystack/" + action, {
    method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(65000),
  });
  const raw = await response.text().catch(() => "");
  let data: Record<string, any> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") data = parsed;
    } catch {
      // Non-JSON upstream proxy error (e.g. 502/504 HTML)
    }
  }
  if (!response.ok) throw new Error(data.error || data.message || "Check your booking before retrying.");
  return data;
}

export function outcome(data: any, bookingId: string, reference: string): PaymentOutcome {
  const { payment, balance } = data;
  if (data.verified !== true || !reference || !payment?.id || payment.bookingId !== bookingId ||
      payment.reference !== reference || payment.method !== "paystack" || payment.status !== "verified" ||
      !Number.isFinite(payment.amount) || payment.amount <= 0 || !Number.isFinite(Date.parse(payment.createdAt)) ||
      !Number.isFinite(balance?.amountPaid) || !Number.isFinite(balance.totalPrice)) return { reference };
  return { reference, settlement: { payment, balance, bookingConfirmed: data.bookingConfirmed === true } };
}

export async function checkPayment(bookingId: string, reference: string): Promise<PaymentOutcome> {
  try {
    return outcome(await packagePayment("verify", { bookingId, reference }), bookingId, reference);
  } catch {
    return { reference };
  }
}

let loading: Promise<boolean> | undefined;
export function loadPaystack(): Promise<boolean> {
  if (window.PaystackPop) return Promise.resolve(true);
  if (!loading) {
    loading = new Promise<boolean>(resolve => {
      const script = document.createElement("script");
      const finish = () => {
        clearTimeout(timer);
        script.onload = script.onerror = null;
        if (!window.PaystackPop) script.remove();
        resolve(!!window.PaystackPop);
      };
      const timer = window.setTimeout(finish, 6000);
      script.onload = script.onerror = finish;
      script.src = "https://js.paystack.co/v2/inline.js";
      script.async = true;
      document.body.appendChild(script);
    }).finally(() => { loading = undefined; });
  }
  return loading;
}

// Never initialize a second payment when the popup cannot open.
export function hostedCheckout(url: string, navigate = (href: string) => window.location.assign(href)) {
  if (!url) throw new Error("Checkout unavailable. Check your booking before retrying.");
  const dest = new URL(url);
  if (dest.origin !== "https://checkout.paystack.com" || dest.username || dest.password || dest.pathname === "/")
    throw new Error("Checkout unavailable. Check your booking before retrying.");
  navigate(dest.href);
}

export async function payBooking(bookingId: string, email: string, active: () => boolean, navigate?: (href: string) => void): Promise<PaymentOutcome | undefined> {
  const data = await packagePayment("initialize", { bookingId, ...(email ? { email } : {}) });
  if (data.verified) return outcome(data, bookingId, data.reference);
  if (!data.reference) throw new Error("Check your booking before retrying.");
  if (data.accessCode) await loadPaystack();
  if (!active()) return;
  const result = await new Promise<"verify" | "cancel" | "hosted">(resolve => {
    if (!window.PaystackPop || !data.accessCode) return resolve("hosted");
    let loaded = false;
    const timer = window.setTimeout(() => resolve("hosted"), 15000);
    const finish = (action: "verify" | "cancel" | "hosted") => {
      clearTimeout(timer);
      resolve(action);
    };
    try {
      const options = {
        onLoad: () => { loaded = true; clearTimeout(timer); },
        onCancel: () => finish("cancel"),
        onSuccess: () => finish("verify"),
        onError: () => finish(loaded ? "verify" : "hosted"),
      };
      new window.PaystackPop().resumeTransaction(data.accessCode, options);
    } catch {
      finish(loaded ? "verify" : "hosted");
    }
  });
  if (!active()) return;
  if (result === "verify") return checkPayment(bookingId, data.reference);
  if (result === "hosted") {
    hostedCheckout(data.authorizationUrl, navigate);
    return { reference: data.reference };
  }
  return undefined;
}
