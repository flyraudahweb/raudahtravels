import { Download } from "lucide-react";
import { bookingSlipUrl } from "@/lib/booking-slip";
import type { PaymentOutcome } from "@/lib/pilgrim-checkout";

export function BookingSlipDownload({ settlement }: Pick<PaymentOutcome, "settlement">) {
  if (!settlement || settlement.balance.archived || settlement.balance.status === "cancelled") return null;
  return (
    <a href={bookingSlipUrl(settlement.payment.id)} download="Raudah-Booking-Slip.pdf"
      className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[#EEF0FF] px-4 py-2 text-sm font-bold text-[#2D3199] hover:bg-[#E0E4FF]">
      <Download className="h-4 w-4" aria-hidden="true" /> Download booking slip
    </a>
  );
}
