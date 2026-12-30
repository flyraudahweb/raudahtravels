"""Synthetic read and quote responses for the local browser build only."""
from playwright.sync_api import expect

CASES = {
    "explore": "TravelApp.tsx · TravelSearchForm.tsx",
    "account": "TravelApp.tsx · TravelUpdates.tsx",
    "auth": "TravelApp.tsx · app auth subroutes",
    "guest": "TravelCheckout.tsx · sign-in handoff",
    "flights": "FlightResults.tsx · TravelCheckout.tsx",
    "hotels": "TravelSearchPage.tsx · TravelCheckout.tsx",
    "cancel": "SearchLoading · TravelSearchPage.tsx",
    "itinerary": "TravelBooking.tsx · payment return",
    "voucher": "TravelBooking.tsx · hotel confirmation",
}
MEMBERS = {"account", "flights", "hotels", "itinerary", "voucher"}
PRICING = dict(totalKobo=12345000, supplierKobo=11000000, feeKobo=245000, markupKobo=1100000, currency="NGN")
FLIGHTS = "/flights/search?origin=LOS&destination=ABV&departureDate=2031-02-20&adults=1&cabinClass=economy"
HOTELS = "/hotels/search?city=0&checkIn=2031-02-20&checkOut=2031-02-22&rooms=1&adults=1"
AIR = dict(name="Sample Air", iata_code="XX")
LEG = dict(origin=dict(iata_code="LOS", city_name="Lagos"), destination=dict(iata_code="ABV", city_name="Abuja"))
FLIGHT = dict(id="nfa_sample", mode="test", cabin_class="economy", owner=AIR, pricing=PRICING,
              passengers=[dict(id="a", type="adult")], expires_at="2031-02-19T23:59:59Z",
              slices=[dict(**LEG, duration="PT1H15M", segments=[
                  dict(**LEG, departing_at="2031-02-20T08:00:00", arriving_at="2031-02-20T09:15:00",
                       marketing_carrier=AIR, marketing_carrier_flight_number="102", operating_carrier=AIR)])])
STAY = dict(id="nqt_sample", mode="test", rooms=1, guests=[dict(type="adult")], pricing=PRICING,
            check_in_date="2031-02-20", check_out_date="2031-02-22",
            accommodation=dict(name="Sample Residence", rating=4, location=dict(address=dict(city_name="Makkah")),
                               rooms=[dict(name="Double room", rates=[dict(id="rate", name="Breakfast", pricing=PRICING)])]))


def response(case, method, path, calls):
    path = path.removeprefix("/api/ota")
    calls.append((method, path))
    if method == "GET":
        if path == "/config":
            return dict(flightsPublicStatus="live", hotelsPublicStatus="live", salesEnabled=True,
                        nuiteeCheckoutEnabled=True, nuiteeFlightCheckoutEnabled=True, mode="test")
        if path == "/updates":
            return dict(updates=[dict(id="sample", title="Itinerary updated", isRead=False,
                                      link="/travel/bookings/demo", createdAt="2031-01-01T00:00:00Z")])
        if path == "/flights/offers/nfa_sample":
            return dict(offer=FLIGHT, pricing=PRICING)
        if path == "/hotels/quotes/nqt_sample":
            return dict(quote=STAY, pricing=PRICING)
    if method == "POST":
        if case == "flights" and path == "/flights/search":
            return dict(offers=[FLIGHT])
        if case == "hotels":
            return {"/hotels/search": dict(results=[STAY]), "/hotels/rates/nqt_sample": dict(result=STAY),
                    "/hotels/quotes": dict(quote=STAY)}.get(path)
    if ((method, path) == ("GET", "/bookings/demo") or
            (case == "itinerary" and (method, path) == ("POST", "/bookings/demo/complete"))):
        hotel = case == "voucher"
        return dict(booking=dict(id="demo", revision=1, status="confirmed", mode="test", reference="OTA-DEMO",
                                 supplier="nuitee", kind="hotel" if hotel else "flight", offer=STAY if hotel else FLIGHT,
                                 paidAt="2031-01-01T00:00:00Z", contact={}, amountKobo=PRICING["totalKobo"],
                                 travellers=[dict(given_name="Test", family_name="Traveller")], pricing=PRICING,
                                 providerResult=dict(booking_reference="TEST-REF")))


def exercise(case, page, visit, snap, on_screen, calls, baseline, mobile, out):
    if case in ("explore", "account"):
        visit("/app", "#app-hero-heading")
        nav = page.get_by_role("navigation", name="App bottom navigation" if mobile else "App navigation", exact=True)
        expect(nav.locator("a")).to_have_count(4 if baseline else 5)
        for label, target in [("My trips", "my-trips"), ("Account", "profile")]:
            link = nav.get_by_role("link", name=label, exact=True)
            expect(link).to_have_attribute("href", "/app/login" if case == "explore" else "/dashboard/"+target)
            on_screen(link)
        if not baseline:
            expect(page.locator('img[src="/logo.png"]:visible').first).to_be_visible()
            expect(nav.get_by_role("link", name="Flights")).to_have_attribute("href", "/flights")
            if case == "account":
                expect(page.locator('a[href="/travel/bookings/demo"]')).to_be_visible()
            else:
                assert ("GET", "/updates") not in calls
        snap("start")
        page.locator("#app-packages").evaluate("e=>e.scrollIntoView({block:'start',behavior:'instant'})")
        snap("packages")
        return
    if case == "auth":
        for flow, suffix in [("login", "/factor-one"), ("signup", "/verify-email-address")]:
            visit("/app/"+flow+suffix, "[data-auth]")
            expect(page.locator("[data-auth]")).to_have_attribute("data-auth", "/app/"+flow)
            expect(page.locator("[data-auth]")).to_have_attribute("data-return", "/app")
            snap(flow)
        return
    if case == "guest":
        visit("/flights/checkout/nfa_sample", "[data-mode]")
        expect(page.locator("[data-mode]")).to_have_attribute("data-mode", "modal")
        page.get_by_text("Sign in to continue").click()
        expect(page.get_by_role("dialog")).to_be_visible()
        snap("modal")
        return
    if case == "cancel":
        # Hold the intercepted search until the local cancellation action aborts it.
        pending = []
        page.route("**/api/ota/flights/search", lambda route: pending.append(route))
        visit(FLIGHTS, '[role="dialog"]')
        page.get_by_text("Cancel search", exact=True).click()
        expect(page.get_by_text("Search cancelled.", exact=False)).to_be_visible()
        expect(page.get_by_label("Flight search results")).to_be_focused()
        for route in pending:
            route.abort()
        snap("cancelled")
        return
    if case in ("flights", "hotels"):
        flight = case == "flights"
        visit(FLIGHTS if flight else HOTELS, "main article")
        expect(page.get_by_label(("Flight" if flight else "Hotel")+" search results")).to_be_focused()
        snap("results")
        if flight:
            if mobile:
                button = page.get_by_role("button", name="Filters", exact=True)
                button.click()
                expect(page.get_by_label("Flight filters")).to_be_visible()
                snap("filters")
                button.click()
            page.locator('a[href="/flights/checkout/nfa_sample"]').click()
        else:
            page.get_by_role("button", name="View rooms").click()
            quote = page.get_by_role("button", name="Get final quote")
            quote.scroll_into_view_if_needed()
            if not baseline:
                close = page.get_by_role("button", name="Close", exact=True)
                expect(close).to_have_css("white-space", "nowrap")
                assert close.evaluate("e => e.scrollWidth <= e.clientWidth"), "Clipped room close label"
            snap("rates")
            quote.click()
        field = page.locator('input[name="email"]')
        expect(field).to_be_visible()
        assert page.evaluate("window.scrollY") < 5, "Checkout did not return to the top"
        snap("checkout")
        field.fill("guest@example.test")
        if not baseline:
            summary = page.get_by_label("Booking summary", exact=True)
            expect(summary).to_contain_text("123,450")
            if mobile:
                on_screen(summary.get_by_role("link", name="Review total"))
                summary.get_by_role("link", name="Review total").click()
                expect(page.locator("#checkout-total")).to_be_in_viewport()
                snap("summary")
                summary.get_by_role("link", name="Back to terms and payment").click()
                expect(page.locator('input[name="terms"]')).to_be_in_viewport()
                on_screen(page.get_by_role("button", name="Save and continue to payment"))
            else:
                expect(summary.get_by_role("link", name="Review total")).not_to_be_visible()
        old = page.viewport_size
        page.set_viewport_size(dict(width=1280 if mobile else 375, height=800))
        expect(field).to_have_value("guest@example.test")
        page.set_viewport_size(old)
        expect(field).to_have_value("guest@example.test")
        expect(page.locator('form input[name="terms"]')).not_to_be_checked()
        expect(page.get_by_role("button", name="Save and continue to payment")).to_be_enabled()
        return
    page.add_init_script("window.print = () => window.printRequested = true")
    visit("/travel/bookings/demo"+("?reference=example" if case == "itinerary" else ""), "main h1")
    button = page.get_by_role("button", name="Print itinerary / voucher")
    expect(button).to_be_visible()
    snap("confirmed")
    button.click()
    assert page.evaluate("window.printRequested")
    assert calls.count(("POST", "/bookings/demo/complete")) == int(case == "itinerary")
    page.emulate_media(media="print")
    expect(page.locator(".raudah-public-header")).not_to_be_visible()
    expect(button).not_to_be_visible()
    expect(page.get_by_text("OTA-DEMO", exact=True).first).to_be_visible()
    if not baseline:
        expect(page.locator("main .raudah-gradient").filter(has=page.locator("h1"))).to_have_css("background-image", "none")
    if page.context.browser.browser_type.name == "chromium":
        pdf = page.pdf(path=out/f"{case}-{page.viewport_size['width']}.pdf", format="A4")
        assert pdf.startswith(b"%PDF-")
    else:
        # Playwright exposes PDF rendering only in Chromium. Capture WebKit print CSS separately.
        snap("print-layout")
    # Verify the global print isolation rule independently of the customer PDF.
    page.evaluate("""() => {
      const section = document.createElement('section');
      section.dataset.otaPrint = '';
      section.innerHTML = '<p>Sample print selection</p>';
      document.body.appendChild(section);
    }""")
    expect(page.locator("[data-ota-print] p")).to_be_visible()
    expect(page.locator("main h1")).to_have_css("visibility", "hidden")
