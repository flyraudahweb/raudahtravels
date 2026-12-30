import { describe, expect, it } from "vitest";
import {
  matchesPaystackProof,
  providerTransactionId,
} from "../src/services/payments/paystackProof";

const expected = {
  reference: "OTA-1",
  amountKobo: 100,
  mode: "test",
  bookingId: "one",
  purpose: "ota" as const,
};
const payment = {
  reference: "OTA-1",
  amount: 100,
  domain: "test",
  currency: "NGN",
  status: "success",
  metadata: { otaBookingId: "one", type: "ota_booking" },
};
describe("canonical payment proof", () => {
  it("rejects altered identity, amount, mode, currency, status and transaction purpose", () => {
    expect(matchesPaystackProof(payment, expected)).toBe(true);
    for (const patch of [
      { reference: "other" },
      { amount: 99 },
      { amount: 100.1 },
      { domain: "live" },
      { currency: "USD" },
      { status: "pending" },
      { status: "reversed" },
      { metadata: { otaBookingId: "one" } },
      { metadata: { otaBookingId: "one", type: "wallet" } },
      { metadata: { ...payment.metadata, bookingId: "package" } },
    ]) {
      expect(matchesPaystackProof({ ...payment, ...patch }, expected)).toBe(
        false,
      );
    }
  });
  it("accepts OTA merchant branding metadata and custom_fields without breaking proof checks", () => {
    expect(
      matchesPaystackProof(
        {
          ...payment,
          metadata: {
            ...payment.metadata,
            merchantName: "Raudah Travels & Tours",
            custom_fields: [
              {
                display_name: "Merchant",
                variable_name: "merchant_name",
                value: "Raudah Travels & Tours",
              },
              {
                display_name: "Booking Reference",
                variable_name: "booking_reference",
                value: "OTA-1",
              },
            ],
          },
        },
        expected,
      ),
    ).toBe(true);
  });
  it("allows reversed transactions only for refund reconciliation", () => {
    expect(
      matchesPaystackProof({ ...payment, status: "reversed" }, expected, true),
    ).toBe(true);
    expect(
      matchesPaystackProof({ ...payment, status: "failed" }, expected, true),
    ).toBe(false);
  });
  it("binds package payments to the original owner and rejects OTA/wallet replay", () => {
    const binding = {
      ...expected,
      purpose: "package" as const,
      userId: "owner",
    };
    const packagePayment = {
      ...payment,
      metadata: { bookingId: "one", userId: "owner", type: "package_booking" },
    };
    expect(matchesPaystackProof(packagePayment, binding)).toBe(true);
    for (const metadata of [
      payment.metadata,
      { bookingId: "one", userId: "other" },
      { bookingId: "one", userId: "owner", type: "wallet_funding" },
    ])
      expect(matchesPaystackProof({ ...payment, metadata }, binding)).toBe(
        false,
      );
  });
  it("compares large provider IDs without floating point collisions", () => {
    expect(providerTransactionId("9007199254740992")).not.toBe(
      providerTransactionId("9007199254740993"),
    );
    expect(providerTransactionId(9007199254740992)).toBeUndefined();
    expect(providerTransactionId("000101")).toBe("101");
    for (const value of [0, -1, 1.5, "1e2", "", {}, null])
      expect(providerTransactionId(value)).toBeUndefined();
  });
});

it("allows a fee difference only for retiring a bound expired unpaid package session", async () => {
  const { matchesExpiredPackageAttempt } = await import("../src/services/payments/paystackProof");
  const binding = { ...expected, purpose: "package" as const, packagePaymentId: "p", userId: "u" };
  const old = new Date(Date.now() - 3600000);
  const proof = { ...payment, status: "abandoned", created_at: old.toISOString(),
    requested_amount: expected.amountKobo, amount: expected.amountKobo + 200000,
    metadata: { bookingId: expected.bookingId, packagePaymentId: "p", userId: "u" } };
  const retire = (patch: Record<string, unknown>, expiry = old) =>
    matchesExpiredPackageAttempt({ ...proof, ...patch }, binding, 600, expiry);
  expect(retire({})).toBe(true);
  expect(retire({}, new Date(Date.now()+60000))).toBe(false);
  for (const patch of [{paid_at:old}, {paidAt:old}, {status:"success"}, {status:"ongoing"},
    {status:"reversed"}, {reference:"other"}, {requested_amount:1}, {currency:"USD"},
    {metadata:{...proof.metadata,userId:"other"}}, {metadata:{...proof.metadata,packagePaymentId:"other"}}])
    expect(retire(patch)).toBe(false);
  expect(matchesPaystackProof({...proof,status:"success"},binding)).toBe(false);
});
