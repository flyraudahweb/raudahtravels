import { needsFlightReview } from "@/lib/package-registration";
import LoadError from "./LoadError";
import { BookingSlipDownload } from "./BookingSlipDownload";
import { useState, useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useRoute, useLocation, useSearch } from "wouter";
import { useGetBooking } from "@workspace/api-client-react";
import { useUser } from "@clerk/react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { CreditCard, CheckCircle2, CalendarDays, Users, ChevronLeft, Printer } from "lucide-react";
import { printReceipt } from "@/utils/printReceipt";

import { checkPayment, fullyPaid, loadPaystack, payBooking, useOptionalQueryClient, type PaymentOutcome } from "@/lib/pilgrim-checkout";

export default function DashboardPayExisting() {
  const [, params] = useRoute("/dashboard/bookings/:id/pay");
  const { user } = useUser();
  const query = new URLSearchParams(useSearch());
  const reference = query.get("reference") || query.get("trxref") || "";
  const bookingId = params?.id ?? "";
  return <PaymentPage key={JSON.stringify([user?.id, bookingId, reference])} bookingId={bookingId} reference={reference} />;
}

function PaymentPage({ bookingId, reference }: { bookingId: string; reference: string }) {
  const [, setLocation] = useLocation();
  const { user } = useUser();
  const { toast } = useToast();
  const qc = useOptionalQueryClient();
  const { data: booking, isLoading, isFetching, error, refetch } = useGetBooking(bookingId);
  const [processing, setProcessing] = useState(!!reference);
  const [outcome, setOutcome] = useState<PaymentOutcome>();
  const settlement = outcome?.settlement;
  const paymentVerified = fullyPaid(settlement);
  const donePaymentRef = outcome?.reference;
  const done = !!outcome;
  const active = useRef(false);
  const submitting = useRef(false);

  const invalidatePilgrimCaches = () => {
    void qc?.invalidateQueries({ queryKey: ["/api/bookings"] });
    void qc?.invalidateQueries({ queryKey: ["/api/payments"] });
    void qc?.invalidateQueries({ queryKey: ["/api/dashboard/summary"] });
  };

  const { data: appConfig, isPending: loadingPaymentConfig } = useQuery<{ paystackEnabled: boolean }>({
    queryKey: ["app-config"],
    queryFn: async () => {
      const r = await fetch("/api/config", { credentials: "include" });
      if (!r.ok) throw new Error("Payment configuration unavailable");
      return r.json();
    },
    staleTime: 30000,
  });
  const paystackEnabled = appConfig?.paystackEnabled === true;

  useEffect(() => {
    active.current = true;
    if (!reference) void loadPaystack();
    return () => { active.current = false; };
  }, [reference]);

  useEffect(() => {
    if (!reference || !booking || outcome || submitting.current) return;
    submitting.current = true;
    void checkPayment(bookingId, reference).then(result => {
      submitting.current = false;
      if (!active.current) return;
      setOutcome(result);
      setProcessing(false);
      void refetch?.();
      invalidatePilgrimCaches();
    });
  }, [bookingId, reference, booking, outcome]);

  const saved = booking as (typeof booking & {
    reference?: string; fullName?: string;
    packageDate?: { outbound?: string; outboundRoute?: string; airline?: string };
  });
  const departure = saved?.packageDate?.outbound || booking?.package?.departureDate;
  const totalPrice = booking ? Number(booking.totalPrice) : 0;
  const amountPaid = booking ? Number(booking.amountPaid) : 0;
  const amountDue = totalPrice - amountPaid;
  const needsAssignment = needsFlightReview(booking);
  const canPay = !needsAssignment && paystackEnabled && amountDue > 0 && (booking?.status === "pending" || booking?.status === "confirmed");

  useEffect(() => {
    if (!user?.id || !booking?.packageId || (!paymentVerified && amountDue > 0)) return;
    const key = "package-checkout:" + user.id + ":" + booking.packageId;
    try {
      const stored = JSON.parse(sessionStorage.getItem(key) ?? "null");
      if (stored?.bookingId === bookingId) sessionStorage.removeItem(key);
    } catch { /* Storage is optional. */ }
  }, [user?.id, booking?.packageId, bookingId, paymentVerified, amountDue]);

  const handleSubmit = async () => {
    if (submitting.current || isFetching || !canPay || processing) return;
    submitting.current = true;
    setProcessing(true);
    try {
      const result = await payBooking(bookingId, user?.primaryEmailAddress?.emailAddress ?? "", () => active.current);
      if (!active.current) return;
      if (result) setOutcome(result);
      else toast({ title: "Checkout closed", description: "Check your booking before trying again." });
      void refetch?.();
      invalidatePilgrimCaches();
    } catch (error) {
      toast({ title: "Payment unavailable", description: error instanceof Error ? error.message : "Check your booking before trying again.", variant: "destructive" });
    } finally {
      submitting.current = false;
      setProcessing(false);
    }
  };

  const recheck = async () => {
    if (!donePaymentRef || submitting.current) return;
    submitting.current = true;
    setProcessing(true);
    try {
      const result = await checkPayment(bookingId, donePaymentRef);
      if (!active.current) return;
      setOutcome(result);
      void refetch?.();
      invalidatePilgrimCaches();
    } finally {
      submitting.current = false;
      if (active.current) setProcessing(false);
    }
  };

  if (isLoading) return (
    <div className="space-y-4 max-w-xl mx-auto">
      <Skeleton className="h-8 w-1/2" />
      <Skeleton className="h-48 w-full" />
    </div>
  );

  if (!booking && error && error.status !== 404) return <LoadError subject="your booking" retry={refetch} />;
  if (!booking) return (
    <div className="text-center py-12 text-muted-foreground">Booking not found.</div>
  );

  if (reference && !done) return <p role="status">Checking your payment…</p>;

  if (booking.status === "confirmed" && amountDue <= 0 && !done) return (
    <div className="max-w-xl mx-auto text-center py-16 space-y-4">
      <CheckCircle2 className="w-16 h-16 text-green-500 mx-auto" />
      <h2 className="text-2xl font-bold font-serif text-primary">Already Confirmed</h2>
      <p className="text-muted-foreground">This booking has already been fully paid and confirmed.</p>
      <Button onClick={() => setLocation("/dashboard/bookings")}>Back to Bookings</Button>
    </div>
  );

  if (done) {
    const handlePrintDone = () => {
      if (!settlement || settlement.balance.archived) return;
      printReceipt({
        ...settlement.payment,
        bookingSlip: settlement.balance.status !== "cancelled",
        pilgrimName: saved?.fullName || user?.fullName || undefined,
        packageName: (booking as any)?.package?.name,
        departureDate: departure,
        returnDate: (booking as any)?.packageDate?.returnDate || (booking as any)?.package?.returnDate,
        durationDays: (booking as any)?.package?.durationDays,
        roomType: (booking as any)?.roomType !== undefined ? (booking as any).roomType : (booking as any)?.roomPreference,
        packageIncludes: (booking as any)?.package?.compactInclusions || (booking as any)?.package?.inclusions,
        totalPrice: settlement.balance.totalPrice,
        amountPaidSoFar: settlement.balance.amountPaid,
        breakdown: {
          basePrice: (booking as any)?.package?.price || 0,
          roomSurcharge: (booking as any)?.roomSurcharge || 0,
          childrenExtra: (booking as any)?.customData?.childrenExtra || 0,
        },
      });
    };

    return (
      <div className="max-w-xl mx-auto py-12 space-y-0">
        {/* Success card */}
        <div className="bg-white rounded-3xl border border-[#DCE3F0] shadow-[0_8px_40px_rgba(45,49,153,0.08)] overflow-hidden">
          {/* Green header */}
          <div className={`px-8 pt-10 pb-8 text-center ${paymentVerified ? "bg-gradient-to-br from-emerald-500 to-emerald-600" : "bg-gradient-to-br from-[#2D3199] to-[#4C56B8]"}`}>
            <div className="w-16 h-16 rounded-full bg-white/20 flex items-center justify-center mx-auto mb-4">
              <CheckCircle2 className="w-9 h-9 text-white" />
            </div>
            <h2 className="text-2xl font-black text-white">
              {paymentVerified ? "Payment Confirmed!" : settlement ? "Payment verified" : "Payment verification pending"}
            </h2>
            <p className="text-white/80 text-sm mt-2">
              {paymentVerified
                ? "Your payment was processed successfully via Paystack."
                : settlement ? "Your payment was received. Check your booking status below."
                : "We could not verify this payment yet. Check its status before paying again."}
            </p>
          </div>

          {/* Payment summary */}
          <div className="px-8 py-6 space-y-3 border-b border-[#F1F5F9]">
            {settlement && <>
              <div className="flex justify-between"><span>Payment amount</span><strong>₦{settlement.payment.amount.toLocaleString()}</strong></div>
              <div className="flex justify-between"><span>Booking status</span><strong className="capitalize">{settlement.balance.archived ? "Archived" : settlement.balance.status}</strong></div>
              {!settlement.balance.archived && <div className="flex justify-between"><span>Remaining balance</span><strong>₦{Math.max(0, settlement.balance.totalPrice - settlement.balance.amountPaid).toLocaleString()}</strong></div>}
            </>}
            <div className="flex justify-between items-center">
              <span className="text-sm text-[#64748B]">Method</span>
              <span className="font-semibold text-[#334155] capitalize">Online (Paystack)</span>
            </div>
            {donePaymentRef && (
              <div className="flex justify-between items-center">
                <span className="text-sm text-[#64748B]">Reference</span>
                <span className="font-mono text-sm text-[#2D3199] font-bold break-all">{donePaymentRef}</span>
              </div>
            )}
            {(booking as any)?.package?.name && (
              <div className="flex justify-between items-center">
                <span className="text-sm text-[#64748B]">Package</span>
                <span className="font-semibold text-[#334155] text-right max-w-[60%]">{(booking as any).package.name}</span>
              </div>
            )}
          </div>

          {/* Islamic message */}
          <div className="px-8 py-5 bg-[#FAFBFF] text-center">
            <p className="text-[#64748B] text-xs mt-1.5">
              {paymentVerified
                ? "May Allah accept your Hajj/Umrah and grant you a blessed journey."
                : settlement ? "Review your booking in My Bookings or contact Raudah for assistance."
                : "If your account was debited, do not pay again. Keep your payment reference."}
            </p>
          </div>

          {/* Actions */}
          <div className="px-8 pb-8 pt-5 flex flex-col gap-3">
            <BookingSlipDownload settlement={settlement} />
            {!settlement && <Button disabled={processing || !donePaymentRef} onClick={recheck}>{processing ? "Checking…" : "Check payment status"}</Button>}
            {settlement && !settlement.balance.archived && <button onClick={handlePrintDone}
              className="w-full flex items-center justify-center gap-2 py-3 bg-[#2D3199] hover:bg-[#1C1F66] text-white font-bold rounded-xl text-sm transition-colors">
              <Printer className="w-4 h-4" /> Print Receipt
            </button>}
            <div className="grid grid-cols-2 gap-3">
              <button onClick={() => setLocation("/dashboard/payments")}
                className="py-2.5 rounded-xl border border-[#DCE3F0] text-sm font-semibold text-[#64748B] hover:bg-[#F8FAFC] transition-colors">
                View Payments
              </button>
              <button onClick={() => setLocation("/dashboard/bookings")}
                className="py-2.5 rounded-xl border border-[#2D3199] bg-[#EEF0FF] text-[#2D3199] text-sm font-bold hover:bg-[#E0E4FF] transition-colors">
                My Bookings
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-2xl mx-auto space-y-5 tabular-nums wrap-anywhere">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="sm" onClick={() => setLocation("/dashboard/bookings")} className="gap-1.5">
          <ChevronLeft className="w-4 h-4" /> Back
        </Button>
      </div>

      <div className="raudah-gradient rounded-3xl p-6">
        <h1 className="text-2xl font-bold text-white">{needsAssignment ? "Airline confirmation needed" : "Complete Payment"}</h1>
        <p className="text-white/90 text-sm mt-1">{needsAssignment ? "Your booking is saved. Please confirm your airline with Raudah before paying." : "Pay your outstanding balance securely through Paystack."}</p>
      </div>

      {/* Booking summary */}
      <Card className="raudah-card">
        <CardContent className="p-5 space-y-3">
          <div className="flex items-start justify-between gap-4">
            <div className="flex-1 min-w-0">
              <h3 className="font-semibold text-primary truncate">{(booking as any).package?.name ?? "Package"}</h3>
              <p className="text-sm break-words">{[saved?.fullName, saved?.reference].filter(Boolean).join(" · ")}</p>
              {!needsAssignment && saved?.packageDate?.airline && <p className="text-sm font-semibold text-primary">{saved.packageDate.airline}</p>}
              {!needsAssignment && !saved?.packageDate && booking.package?.inclusions?.some(item => /\bflights?\b/i.test(item)) && (
                <p className="text-sm font-semibold text-primary">Flight details pending</p>
              )}
              {!needsAssignment && saved?.packageDate?.outboundRoute && <p className="text-sm">{saved.packageDate.outboundRoute}</p>}
              <div className="flex flex-wrap gap-3 text-sm text-muted-foreground mt-1">
                <span className="flex items-center gap-1"><CalendarDays className="w-3.5 h-3.5" />
                  {departure
                    ? new Date(departure).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
                    : "TBC"}
                </span>
                <span className="flex items-center gap-1"><Users className="w-3.5 h-3.5" />
                  {booking.pilgrimCount} pilgrim{Number(booking.pilgrimCount) !== 1 ? "s" : ""}
                </span>
              </div>
            </div>
            <Badge variant="outline" className="capitalize shrink-0">{booking.status}</Badge>
          </div>
          <div className="border-t border-border pt-3 space-y-1 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Total price</span>
              <span className="font-medium">₦{totalPrice.toLocaleString()}</span>
            </div>
            {amountPaid > 0 && (
              <div className="flex justify-between text-green-600">
                <span>Already paid</span>
                <span>−₦{amountPaid.toLocaleString()}</span>
              </div>
            )}
            <div className="flex justify-between text-base font-bold text-primary border-t border-border pt-2 mt-2">
              <span>Amount due</span>
              <span>₦{amountDue.toLocaleString()}</span>
            </div>
          </div>
        </CardContent>
      </Card>

      {needsAssignment ? (
        <div className="space-y-3 rounded-2xl border border-indigo-100 bg-indigo-50 p-4 text-[#1C1F66]">
          <h2 className="font-bold">How to continue</h2>
          <p className="text-sm">Share your booking reference with support. Once staff confirm the airline, return here to pay your balance.</p>
          <Link className="inline-flex min-h-11 items-center rounded-xl bg-[#2D3199] px-4 text-sm font-semibold text-white" href="/dashboard/support">Contact support</Link>
        </div>
      ) : <>
      <div className="flex items-start gap-3 rounded-xl border border-accent/30 bg-accent/5 p-4">
        <CreditCard className="mt-0.5 h-5 w-5 shrink-0 text-accent" />
        <div>
          <h2 className="text-sm font-semibold">Pay Online</h2>
          <p className="text-sm text-muted-foreground">
            {loadingPaymentConfig ? "Checking payment availability…" : paystackEnabled ? "Pay securely through Paystack." : "Online payment is currently unavailable. Please try again later."}
          </p>
        </div>
      </div>

      <Button
        onClick={handleSubmit}
        disabled={processing || isFetching || !canPay}
        className="w-full rounded-xl bg-[#C42D00] hover:bg-[#A42700] text-white font-semibold py-6 text-base"
      >
        {processing ? "Processing…" : loadingPaymentConfig || isFetching ? "Loading…" : `Pay Online · ₦${amountDue.toLocaleString()}`}
      </Button>
      </>}
    </div>
  );
}
