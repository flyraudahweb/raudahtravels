// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { hostedCheckout, loadPaystack, payBooking } from "@/lib/pilgrim-checkout";

const url = "https://checkout.paystack.com/session";
const checkout = { accessCode: "session", authorizationUrl: url, reference: "RDH-original" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(["blocked", "throws", "timeout", "load error"])("continues the original transaction when popup is %s", async problem => {
  const navigate = vi.fn();
  const gateway = vi.fn().mockResolvedValue(Response.json(checkout));
  vi.stubGlobal("fetch", gateway);
  vi.useFakeTimers();
  if (problem !== "blocked") vi.stubGlobal("PaystackPop", class {
    resumeTransaction(_code: string, opts: any) {
      if (problem === "throws") throw new Error("Popup unavailable");
      if (problem === "load error") opts.onError();
    }
  });
  const pending = payBooking("booking", "test@example.com", () => true, navigate);
  await vi.advanceTimersByTimeAsync(21000);
  expect(await pending).toEqual({ reference: "RDH-original" });
  expect(navigate).toHaveBeenCalledExactlyOnceWith(url);
  expect(gateway).toHaveBeenCalledTimes(1);
});

it("shares an in-flight SDK load and retries on load error", async () => {
  const first = loadPaystack();
  expect(loadPaystack()).toBe(first);
  document.querySelector('script[src*="paystack"]')!.dispatchEvent(new Event("error"));
  expect(await first).toBe(false);
  const next = loadPaystack();
  vi.stubGlobal("PaystackPop", class {});
  const script = document.querySelector('script[src*="paystack"]')!;
  script.dispatchEvent(new Event("load"));
  expect(await next).toBe(true);
  script.remove();
});

it("checks status instead of reopening a popup that failed after loading", async () => {
  const navigate = vi.fn();
  const gateway = vi.fn().mockResolvedValueOnce(Response.json(checkout))
    .mockResolvedValueOnce(Response.json({ error: "pending" }, { status: 503 }));
  vi.stubGlobal("fetch", gateway);
  vi.stubGlobal("PaystackPop", class {
    resumeTransaction(_code: string, opts: any) { opts.onLoad(); opts.onError(); }
  });
  expect(await payBooking("booking", "test@example.com", () => true, navigate)).toEqual({ reference: "RDH-original" });
  expect(gateway.mock.calls[1][0]).toBe("/api/payments/paystack/verify");
  expect(navigate).not.toHaveBeenCalled();
});

it("only navigates to a Paystack HTTPS checkout", () => {
  const navigate = vi.fn();
  for (const link of ["http://checkout.paystack.com/session", "https://checkout.paystack.com.example.com/session", "https://checkout.paystack.com/"]) {
    expect(() => hostedCheckout(link, navigate)).toThrow();
  }
  expect(navigate).not.toHaveBeenCalled();
});


it("matches agent returns to the booking and requires a verified full payment", async () => {
  const { verifyAgentPackagePayment, openAgentPackagePayment } = await import("@/lib/package-payment");
  const payment = { id: "payment", bookingId: "bk", reference: "ref", amount: 1000, method: "paystack",
    status: "verified", createdAt: "2026-01-01T00:00:00Z" };
  const data = { reference: "ref", verified: true, bookingConfirmed: true, payment,
    balance: { totalPrice: 1000, amountPaid: 1000, status: "confirmed", archived: false } };
  const gateway = vi.fn().mockImplementation(async () => Response.json(data));
  vi.stubGlobal("fetch", gateway);
  expect(await verifyAgentPackagePayment("ref", "bk")).toBe(true);
  expect(JSON.parse(gateway.mock.calls[0][1].body)).toEqual({ bookingId: "bk", reference: "ref" });
  await expect(verifyAgentPackagePayment("ref", "other")).rejects.toThrow();
  expect(await openAgentPackagePayment("bk")).toBe(true);
  data.balance.amountPaid = 500;
  expect(await verifyAgentPackagePayment("ref", "bk")).toBe(false);
  await expect(openAgentPackagePayment("bk")).rejects.toThrow(/balance/);
});
