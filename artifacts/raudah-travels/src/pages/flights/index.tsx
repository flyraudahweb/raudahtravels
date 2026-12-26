import { lazy, Suspense } from "react";
import { Switch, Route } from "wouter";
import TravelSearchPage from "@/components/ota/TravelSearchPage";
import TravelCheckout from "@/components/ota/TravelCheckout";
const TravelBooking = lazy(() => import("@/components/ota/TravelBooking"));

export default function FlightsModule() {
  return (
    <Switch>
      <Route path="/flights/checkout/:offerId">
        {(params) => <TravelCheckout kind="flight" offerId={params.offerId} />}
      </Route>
      <Route path="/flights/confirmation/:id">
        {(params) => (
          <Suspense fallback={<div role="status" className="flex min-h-[100dvh] items-center justify-center bg-[#F8FAFF] text-[#2D3199]">Loading your booking…</div>}>
            <TravelBooking bookingId={params.id} />
          </Suspense>
        )}
      </Route>
      <Route>
        <TravelSearchPage kind="flight" />
      </Route>
    </Switch>
  );
}
