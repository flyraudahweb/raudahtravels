import { fullyPaid, hostedCheckout, outcome, packagePayment } from "./pilgrim-checkout";

export async function openAgentPackagePayment(bookingId: string) {
  const data = await packagePayment("initialize", { bookingId });
  if (data.verified) {
    if (!fullyPaid(outcome(data, bookingId, data.reference).settlement))
      throw new Error("Payment received. Review the booking balance before continuing.");
    return true;
  }
  hostedCheckout(data.authorizationUrl);
  return false;
}

export async function verifyAgentPackagePayment(reference: string, bookingId?: string) {
  // Previously issued links may not include a booking ID in their return URL.
  const data = await packagePayment("verify", { reference, bookingId });
  const result = outcome(data, bookingId || data.payment?.bookingId, reference);
  if (!result.settlement) throw new Error("Payment confirmation pending");
  return fullyPaid(result.settlement);
}
