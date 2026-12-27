export const bookingSlipUrl = (paymentId: string) =>
  "/api/payments/receipts/" + encodeURIComponent(paymentId) + "/slip.pdf";
