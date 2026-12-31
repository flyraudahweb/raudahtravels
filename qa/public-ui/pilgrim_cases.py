"""Pilgrim dashboard tests. The browser harness intercepts every request."""
from io import BytesIO
import re
from urllib.parse import parse_qs, urlsplit
from PIL import Image
from playwright.sync_api import expect

CASES = {
    "signupcallback": "Signup · visitor callback",
    "phonecompletion": "Account completion · automatic country code",
    "pilgrimprofile": "Profile settings",
    "entry": "SignInPage, SignUpPage, ForgotPasswordPage",
    "pilgrim": "UserDashboard, UserDashboardIndex, PortalShell",
    "newcomer": "UserDashboardIndex · empty account",
    "pass": "PilgrimJourney · portrait, QR and documents",
    "documents": "Private documents · download, pagination and upload",
    "visas": "DashboardVisa · linked card",
    "resume": "BookingWizard · account-specific saved checkout and expiry",
    "registration": "BookingWizard · steps and crop",
    "heldairline": "Bookings with an unconfirmed airline",
    "balance": "DashboardPayExisting · inline payment",
    "return": "DashboardPayExisting · payment return",
}
MEMBERS = set(CASES) - {"entry", "signupcallback"}
INIT = "/api/payments/paystack/initialize"
VERIFY = "/api/payments/paystack/verify"
PAY = "/dashboard/bookings/sample/pay"


def response(case, req, path, calls, package):
    method = req.method
    trip = dict(id="sample", reference="QA-314", userId="fixture", fullName="Amina Test",
                packageId=package["id"], package=package, pilgrimCount=1, passportStatus="verified",
                nationality="Nigerian", status="confirmed", amountPaid=2200000, totalPrice=2400000,
                packageDate=dict(outbound="2031-01-14", returnDate="2031-01-24"),
                profilePhotoUrl="/api/files/passports/blocked.jpg")
    if case == "balance":
        trip.update(packageDate=None, package=dict(package, inclusions=["Return Flights"]))
    if case == "heldairline":
        trip.update(packageDate=None,flightReviewRequired=True,package=dict(package,flightRequired=True))
    trips = [] if case == "newcomer" else [trip]
    if case == "pass":
        trips.append({**trip, "id": "another", "reference": "QA-000", "fullName": "Test Traveller",
                      "packageDate": dict(outbound="2031-03-12", returnDate="2031-03-21")})
    calls.append((method, path))
    if case == "registration" and method == "GET" and path == "/api/packages/umrah-a":
        return dict(package, inclusions=["Return Flights"], packageDates=[])
    if case == "signupcallback":
        if path == "/api/package-followups/config":
            return dict(enabled=True)
        if path == "/api/package-followups/callback" and method == "POST":
            return dict(ok=True)
    if case in ("registration", "documents") and method == "POST" and path == "/api/files/upload":
        match = re.search(rb'name="folder"\r\n\r\n(photos|passports|documents|receipts)\r\n', req.post_data_buffer or b"")
        if match:
            folder = match[1].decode()
            if case == "documents":
                calls.append(("UPLOAD", folder))
            return dict(url="/api/files/" + folder + ("/test.pdf" if case == "documents" else "/test.jpg"))
    if case == "documents" and path == "/api/documents":
        ticket = dict(id="issued", type="flight_ticket", fileName="flight-ticket-" + "A"*55 + ".pdf",
                      status="approved", createdAt="2030-10-02", url="/api/documents/issued/ehajj-download")
        certificate = dict(id="saved", type="vaccine_certificate", status="pending",
                           url="/api/files/documents/test.pdf", fileName="test.pdf", createdAt="2030-10-03")
        if method == "POST":
            if req.post_data_json == {k: certificate[k] for k in ("type", "url", "fileName")}:
                return certificate
            return None
        query = parse_qs(urlsplit(req.url).query)
        rows = [ticket] + [dict(certificate, id=str(i), fileName=f"record-{i}.pdf") for i in range(1, 21)]
        if ("POST", path) in calls:
            rows.insert(0, certificate)
        start = int(query["offset"][0])
        return dict(documents=rows[start:start+int(query["limit"][0])], total=len(rows))
    if method == "GET":
        if path == "/api/files/passports/blocked.jpg":
            return {}
        return {
            "/api/auth/profile": dict(id="fixture", fullName="Amina Test", role="user",
                                      accountStatus="active", needsPhone=case=="phonecompletion", clerkUserId="fixture-user"),
            "/api/config": dict(paystackEnabled=True),
            "/api/notifications": dict(notifications=[], unreadCount=0),
            "/api/ota/updates": dict(updates=[]),
            "/api/dashboard/summary": dict(totalBookings=len(trips), confirmedBookings=len(trips),
                                           totalAmountPaid=2200000 if trips else 0, recentPayments=[],
                                           totalAmountDue=200000 if trips else 0, upcomingDepartures=trips),
            "/api/bookings": dict(bookings=trips, total=len(trips)),
            "/api/bookings/sample": trip,
            "/api/my-visa": dict(visas=[
                dict(id="visa", bookingId="sample", bookingRef="QA-314", packageName=package["name"],
                     status="approved", visaDocumentUrl="/api/files/visa/qa.pdf",
                     ticketDocumentUrl="/api/files/tickets/qa.pdf", createdAt="2030-10-01"),
                dict(id="other", bookingId="another", status="pending", bookingRef="QA-000",
                     createdAt="2030-10-02", ticketDocumentUrl="/api/files/tickets/other.pdf"),
            ]),
        }.get(path)
    if method == "POST":
        if case == "registration":
            if path == "/api/passport/extract":
                return dict(isAcceptableQuality=True, firstName="Amina", lastName="Test",
                            documentNumber="QA100", nationality="Nigerian", sex="F",
                            dateOfBirth="1992-01-01", dateOfIssue="2025-10-01")
        if case == "registration" and path == "/api/bookings":
            return {**trip, "amountPaid": 0}
        if case in ("balance", "registration") and path == INIT:
            return dict(reference="test-pay", accessCode="qa")
        if case in ("return", "balance", "registration") and path == VERIFY:
            return dict(verified=True, bookingConfirmed=True,
                        payment=dict(id="test-only", bookingId="sample", method="paystack",
                                     status="verified", amount=2400000 if case == "registration" else 200000, reference="test-pay",
                                     createdAt="2030-10-01T00:00:00Z"),
                        balance=dict(status="confirmed", totalPrice=2400000, amountPaid=2400000, archived=False))
    return None


def exercise(case, page, visit, snap, on_screen, calls, baseline, mobile, out):
    if case == "signupcallback":
        visit("/sign-up", "summary")
        page.get_by_text("Need help creating an account?").click()
        page.locator('input[type="tel"]').fill("+2348035550001")
        assert ("POST", "/api/package-followups/callback") not in calls
        page.get_by_role("button", name="Request a call").click()
        expect(page.get_by_text("Callback requested", exact=True)).to_be_visible()
        assert calls.count(("POST", "/api/package-followups/callback")) == 1
        snap("callback")
        return
    if case == "phonecompletion":
        visit("/dashboard", 'input[type="tel"]')
        expect(page.get_by_role("checkbox")).to_have_count(0)
        for number, prefix in [("00966501234567", "+966"), ("966501234567", "+966"),
                               ("+2348035550001", "+234"), ("08035550001", "+234")]:
            page.locator('input[type="tel"]').fill(number)
            expect(page.locator('span[aria-live="polite"]')).to_contain_text(prefix)
        snap("account")
        return
    if case == "pilgrimprofile":
        visit("/dashboard/profile", '[data-testid="page-dashboard-profile"]')
        snap("details")
        return
    if case == "entry":
        for path in ("/sign-in/factor-one", "/sign-up/verify-email-address", "/forgot-password"):
            visit(path, "h1")
            auth = page.get_by_text("Test sign in", exact=True)
            expect(auth).to_be_visible()
            if not baseline:
                assert auth.evaluate("""e => {
                  for (let p=e.parentElement; p && p!==document.body; p=p.parentElement)
                    if (getComputedStyle(p).overflowX === 'hidden') return false;
                  return true;
                }"""), "Auth widget is clipped"
            if path != "/forgot-password":
                expect(auth).to_have_attribute("data-return", "/auth/redirect")
            snap(path.split("/")[1])
        return
    if case in ("pilgrim", "newcomer"):
        visit("/dashboard", "main h1")
        expect(page.locator("main h1")).to_contain_text("Amina Test")
        if case == "newcomer":
            expect(page.get_by_text("No upcoming trips")).to_be_visible()
            expect(page.get_by_text("No payments yet")).to_be_visible()
            snap("empty")
            return
        if not baseline:
            expect(page.get_by_role("link", name="Pay balance · ₦200,000")).to_have_attribute("href", PAY)
        snap("home")
        if not baseline and mobile:
            tabs = page.get_by_role("navigation", name="Quick links")
            for name in ["Home", "Bookings", "Card", "Pay", "More"]:
                on_screen(tabs.get_by_text(name, exact=True))
            tabs.get_by_text("More").click()
            expect(page.get_by_role("dialog")).to_be_visible()
            snap("more")
            page.keyboard.press("Escape")
            expect(page.get_by_role("dialog")).not_to_be_visible()
            on_screen(tabs.get_by_text("Card"))
        if not baseline and not mobile:
            toggle = page.get_by_role("button", name="Toggle sidebar")
            toggle.click()
            expect(toggle).to_have_attribute("aria-expanded", "false")
            snap("collapsed")
        return
    if case == "pass":
        visit("/dashboard/card", "main canvas")
        expect(page.locator("main")).to_contain_text("QA-314")
        expect(page.get_by_role("link", name="Ticket PDF")).to_have_attribute("href", "/api/files/tickets/qa.pdf")
        expect(page.locator('main a[href*="other.pdf"]')).to_have_count(0)
        assert ("GET", "/api/files/passports/blocked.jpg") not in calls
        choose = page.get_by_role("combobox")
        choose.select_option("another")
        expect(page.locator("main article")).to_contain_text("QA-000")
        expect(page.locator('main a[href*="qa.pdf"]')).to_have_count(0)
        choose.select_option("sample")
        expect(page.locator("main article")).to_contain_text("QA-314")
        page.locator("main canvas").evaluate("c=>c.scrollIntoView({block:'center',behavior:'instant'})")
        on_screen(page.locator("main canvas"))
        snap("card")
        with page.expect_download() as download:
            page.get_by_role("button", name="Save", exact=True).click()
        download.value.save_as(out/f"card-{page.viewport_size['width']}.png")
        with Image.open(download.value.path()) as image:
            assert image.size == (900, 1320)
        page.emulate_media(media="print")
        expect(page.locator("header").first).not_to_be_visible()
        expect(page.get_by_role("navigation", name="Quick links")).not_to_be_visible()
        if page.context.browser.browser_type.name == "chromium":
            pdf = page.pdf(path=out/f"card-{page.viewport_size['width']}.pdf", format="A4")
            assert pdf.startswith(b"%PDF-")
        else:
            # Playwright exposes PDF rendering only in Chromium. Capture WebKit print CSS separately.
            snap("print-layout")
        return
    if case == "resume":
        path = "/dashboard/book/umrah-a"
        visit(path, "main h1")
        page.evaluate("""() => {
          const key = user => 'package-checkout:' + user + ':umrah-a';
          sessionStorage.setItem(key('someone-else'), JSON.stringify({
            bookingId:'foreign', reference:'OTHER-123', expiresAt:Date.now()+60000
          }));
          sessionStorage.setItem(key('fixture-user'), JSON.stringify({
            bookingId:'expired', reference:'OLD-123', expiresAt:Date.now()-1000
          }));
        }""")
        visit(path, "main h1")
        expect(page.get_by_text("Package Summary", exact=True)).to_be_visible()
        expect(page.get_by_text("Booking saved", exact=True)).to_have_count(0)
        page.evaluate("""() => sessionStorage.setItem('package-checkout:fixture-user:umrah-a',
          JSON.stringify({bookingId:'sample', reference:'QA-314', expiresAt:Date.now()+60000}))""")
        visit(path, "main h1")
        expect(page.get_by_text("QA-314", exact=True)).to_be_visible()
        snap("resume")
        page.get_by_role("button", name="Review and pay").click()
        expect(page.get_by_role("button", name="Pay Online · ₦200,000")).to_be_visible()
        assert ("GET", "/api/bookings/sample") in calls
        assert ("POST", "/api/bookings") not in calls and ("POST", INIT) not in calls
        return
    if case == "documents":
        visit("/dashboard/documents", '[data-testid="card-document-issued"]')
        expect(page.get_by_role("link", name="Download flight-ticket-")).to_have_attribute(
            "href", "/api/documents/issued/ehajj-download")
        snap("issued")
        page.get_by_role("button", name="Next", exact=True).click()
        expect(page.get_by_text("record-20.pdf", exact=False)).to_be_visible()
        page.locator('[data-testid="button-upload-document"]').click()
        page.locator('[data-testid="select-doc-type"]').click()
        expect(page.get_by_role("option")).to_have_count(3)
        submit = page.locator('[data-testid="button-submit-document"]')
        for kind in ("Payment receipt", "Vaccination certificate"):
            page.get_by_role("option", name=kind).click()
            expect(submit).to_be_disabled()
            expect(page.locator("#fileUpload")).to_have_value("")
            page.locator("#fileUpload").set_input_files(dict(name="test.pdf", mimeType="application/pdf", buffer=b"%PDF-1.4"))
            expect(submit).to_be_enabled()
            if kind == "Payment receipt":
                expect(page.get_by_text("This saves a copy only.", exact=False)).to_be_visible()
                page.locator('[data-testid="select-doc-type"]').click()
        assert [folder for method, folder in calls if method == "UPLOAD"] == ["receipts", "documents"]
        snap("upload")
        submit.click()
        expect(page.locator('[data-testid="card-document-saved"]')).to_be_visible()
        assert calls.count(("POST", "/api/documents")) == 1
        return
    if case == "visas":
        visit("/dashboard/visa", "main h1")
        snap("files")
        if not baseline:
            page.get_by_role("link", name="View pilgrim card").first.click()
            expect(page.locator("main canvas")).to_be_visible()
            expect(page).to_have_url("http://localhost:4187/dashboard/card/sample")
        return
    page.add_init_script("""window.PaystackPop = class {
      resumeTransaction(code, options) {
        window.popupSeen = code;
        const button = document.createElement('button');
        button.textContent='Finish test payment';
        button.style='position:fixed;inset:40%;z-index:999;background:white';
        button.onclick=()=>{button.remove();options.onSuccess()};
        document.body.append(button);
        options.onLoad();
      }
    }""")
    if case == "registration":
        visit("/dashboard/book/umrah-a", "main h1")
        expect(page.get_by_text("Package Summary", exact=True)).to_be_visible()
        if not baseline:
            expect(page.get_by_text("10 Jan 2031 – 20 Jan 2031", exact=True)).to_be_visible()
            expect(page.get_by_text("Flight details pending", exact=True)).to_be_visible()
        snap("package")
        if mobile and not baseline:
            total = page.get_by_role("link", name="View total")
            on_screen(total)
            total.click()
            expect(page.locator("#package-total")).to_be_in_viewport()
            page.get_by_role("link", name="Back to booking").click()
        page.get_by_role("button", name="Continue", exact=True).click()
        expect(page.get_by_text("Passport Details", exact=True)).to_be_visible()
        snap("passport")
        sample = BytesIO()
        Image.new("RGB", (640, 480), "#cad0ea").save(sample, "PNG")
        # The separate profile-picture picker accepts image/* and doesn't scan passports.
        scanner = page.locator('input[type=file][accept*="image/png"]')
        scanner.set_input_files(
            dict(name="fixture.png", mimeType="image/png", buffer=sample.getvalue()))
        crop = page.locator(".ReactCrop")
        expect(crop).to_be_visible(timeout=10000)
        snap("crop")
        old = page.viewport_size
        page.set_viewport_size(dict(width=1200 if mobile else 375, height=800))
        expect(crop).to_be_visible()
        page.set_viewport_size(old)
        confirm = page.get_by_role("button", name="Confirm Crop")
        confirm.scroll_into_view_if_needed()
        if not baseline:
            on_screen(confirm)
            confirm.click()
            expect(page.locator("#passportNumber")).to_have_value("QA100")
            # Re-scan with a rejected image. Keep the edited field and crop available.
            page.locator("#passportNumber").fill("QA123")
            page.route("**/api/passport/extract", lambda route: route.fulfill(
                json={"isAcceptableQuality": False, "rejectionReason": "Glare"}), times=1)
            scanner.set_input_files(
                dict(name="fixture.png", mimeType="image/png", buffer=sample.getvalue()))
            expect(crop).to_be_visible()
            confirm.scroll_into_view_if_needed()
            on_screen(confirm)
            confirm.click()
            expect(page.get_by_text("Enter passport details manually", exact=True)).to_be_visible()
            expect(page.locator("#passportNumber")).to_have_value("QA123")
            snap("manual-passport")
            page.locator("#passportNumber").fill("QA100")
            next_step = page.get_by_role("button", name="Continue", exact=True)
            next_step.click()
            expect(page.locator("#firstName")).to_have_value("Amina")
            next_step.click()
            page.locator("#phone").fill("8012345678", timeout=5000)
            page.locator("#email").fill("test@example.test", timeout=5000)
            page.set_viewport_size(dict(width=1200 if mobile else 375, height=800))
            expect(page.locator("#phone")).to_have_value("8012345678")
            page.set_viewport_size(old)
            expect(page.locator("#email")).to_have_value("test@example.test")
            next_step.click()
            pay = page.get_by_role("button", name="Pay Online · ₦2,400,000")
            expect(pay).to_be_enabled()
            pay.evaluate("e=>e.scrollIntoView({block:'center',behavior:'instant'})")
            on_screen(pay)
            snap("review")
            pay.click()
            snap("confirm")
            page.get_by_role("button", name="Continue to Paystack").click()
            finish = page.get_by_role("button", name="Finish test payment")
            expect(finish).to_be_visible()
            expect(page.get_by_role("dialog")).not_to_be_visible()
            on_screen(finish)
            page.set_viewport_size(dict(width=1200 if mobile else 375, height=800))
            page.set_viewport_size(old)
            on_screen(finish)
            finish.click()
            expect(page.get_by_text("Booking Confirmed!", exact=True)).to_be_visible()
            expect(page.get_by_role("link", name="Download booking slip")).to_have_attribute("href", "/api/payments/receipts/test-only/slip.pdf")
            assert calls.count(("POST", "/api/bookings")) == 1
            assert calls.count(("POST", INIT)) == calls.count(("POST", VERIFY)) == 1
        return
    if case == "heldairline":
        visit("/dashboard", "main h1")
        expect(page.get_by_role("link", name="Review balance", exact=True)).to_have_attribute("href", "/dashboard/bookings")
        expect(page.get_by_role("link", name="Contact support to confirm your airline").first).to_have_attribute("href", "/dashboard/support")
        expect(page.locator('a[href$="/sample/pay"]')).to_have_count(0)
        visit("/dashboard/bookings", "main h1")
        expect(page.get_by_role("link",name="Contact support to confirm your airline").first).to_have_attribute("href","/dashboard/support")
        expect(page.locator('a[href$="/sample/pay"]')).to_have_count(0)
        visit(PAY, "main h1")
        expect(page.get_by_role("heading", name="Airline confirmation needed", exact=True)).to_be_visible()
        expect(page.get_by_text("Complete Payment",exact=True)).to_have_count(0)
        expect(page.get_by_role("link",name="Contact support",exact=True).first).to_have_attribute("href","/dashboard/support")
        expect(page.get_by_role("button",name=re.compile("Pay Online"))).to_have_count(0)
        assert ("POST",INIT) not in calls
        snap("airline-review")
        return
    if case == "balance":
        visit(PAY, "main h1")
        if not baseline:
            expect(page.get_by_text("Flight details pending", exact=True)).to_be_visible()
        snap("pay")
        button = page.get_by_role("button", name="Pay Online · ₦200,000")
        button.evaluate("e=>e.scrollIntoView({block:'center',behavior:'instant'})")
        on_screen(button)
        button.click()
        finish = page.get_by_role("button", name="Finish test payment")
        expect(finish).to_be_visible()
        on_screen(finish)
        old = page.viewport_size
        page.set_viewport_size(dict(width=1200 if mobile else 375, height=800))
        finish.click()
        page.set_viewport_size(old)
    else:
        visit(PAY+"?reference=test-pay&trxref=test-pay", "main")
    expect(page.get_by_text("Payment Confirmed!", exact=True)).to_be_visible()
    expect(page.get_by_role("link", name="Download booking slip")).to_have_attribute("href", "/api/payments/receipts/test-only/slip.pdf")
    assert calls.count(("POST", INIT)) == int(case == "balance")
    assert calls.count(("POST", VERIFY)) == 1
    snap("receipt")
