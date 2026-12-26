import { lazy, Suspense } from "react";
import { Switch, Route } from "wouter";
import TravelSearchPage from "@/components/ota/TravelSearchPage";
import TravelCheckout from "@/components/ota/TravelCheckout";
const TravelBooking = lazy(() => import("@/components/ota/TravelBooking"));

export default function HotelsModule() {
  return (
    <Switch>
      <Route path="/hotels/checkout/:quoteId">
        {(params) => <TravelCheckout kind="hotel" offerId={params.quoteId} />}
      </Route>
      <Route path="/hotels/confirmation/:id">
        {(params) => (
          <Suspense fallback={<div role="status" className="flex min-h-[100dvh] items-center justify-center bg-[#F8FAFF] text-[#2D3199]">Loading your booking…</div>}>
            <TravelBooking bookingId={params.id} />
          </Suspense>
        )}
      </Route>
      <Route>
        <TravelSearchPage kind="hotel" />
      </Route>
    </Switch>
  );
}
