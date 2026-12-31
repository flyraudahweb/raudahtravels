"""Local fixtures only. Keep privileged writes blocked in check.py."""
from time import monotonic
from playwright.sync_api import expect

CHANNEL_CASES = {
    "inbox": "WhatsApp and Telegram replies, deep links and keyboard",
    "teamchat": "Team chat composer and direct messages",
    "preferences": "Settings shortcuts and draft preservation",
}
CASES = {
    "publication": "Package drafts, publication, hotel and schedule review",
    "backup": "Super admin table backup preview",
    "followups": "Support · consented booking callbacks",
    **CHANNEL_CASES,
    "analytics": "Analytics chart and export controls",
    "ops": "Admin overview and shortcuts",
    "queueLinks": "Overview opens the four filtered work queues",
    "queueRetry": "Counts fail independently and can be retried",
    "summaryonly": "Overview-only role, no other department requests",
    "specialty": "Specialty navigation without a personal ticket count",
    "bookingpanel": "Booking details, status editor, list position",
    "commissionpanel": "Read-only commission breakdown",
    "cashbook": "Payment history",
    "profiles": "Pilgrim and agent detail panels",
    "passportview": "Passport preview",
    "field": "Limited ground staff permissions and tasks",
    "desk": "Registration-only staff",
    "workspace": "Standalone EHajj exit",
    "visarow": "Responsive visa records and selection",
    "tags": "ID tag controls",
}


def response(case, path, package, query=""):
    if case == "backup" and path == "/api/admin/backup/tables":
        return dict(tables=[dict(key="packages",label="Packages",group="Core")])
    if case == "backup" and path == "/api/admin/backup/history":
        return dict(history=[])
    if case == "cashbook" and path == "/api/payments/review":
        if "month=" in query:
            return dict(checked=1, pages=2, mode="test", issues=[
                dict(reference="TEST-PAY-2" if "page=2" in query else "TEST-PAY-1",
                     reason="Success without local settlement", currency="NGN", amount=1000,
                     status="success", requested=1000)])
        return dict(total=1, canReviewProvider=True, rows=[
            dict(reference="QA001", reasons=["Saved credit differs"], verified="0",
                 amount_paid="2000", total_price="4000", awaiting="0")])
    if case == "followups" and path == "/api/package-followups/config":
        return dict(enabled=True)
    if case == "followups" and path == "/api/package-followups":
        return dict(items=[dict(id="case", revision=1, lastActive="2027-01-10T12:00:00Z", mine=True, assigned=True,
                                phone="+2348035550001", package="Test Umrah", step=3)], more=False)
    if case == "analytics" and path == "/api/admin/analytics":
        return dict(expectedRevenue=10000, collectedRevenue=5000, totalBookings=12, newPilgrims=13,
                    conversionRate=80, bookingsByStatus=dict(confirmed=10, cancelled=1, pending=1, completed=0),
                    revenueByPeriod=[dict(label=str(i), revenue=i*800, collected=i*400, bookings=i) for i in range(1, 8)],
                    topPackages=[], paymentMethods=[], topAgents=[])
    if case in CHANNEL_CASES or (case == "queueLinks" and path != "/api/admin/ai-registrations/stats"):
        sessions = [dict(sessionId=channel, channel=channel, channelUserId=channel, displayName=name,
                         currentStep="select_package", status="active", humanTakeover=False, unreadCount=0,
                         lastMessageBody="Can you help me choose a package?", needsAssistance=False)
                    for channel, name in [("whatsapp", "Aminah Sample"), ("telegram", "Musa Test")]]
        base = "/api/admin/ai-registrations"
        for row in sessions:
            if path == base + "/conversations/" + row["sessionId"]:
                return dict(conversation=row, messages=[dict(id="qa1", type="text", direction="inbound",
                            body=row["lastMessageBody"], createdAt="2026-12-25T12:30:00Z"),
                            dict(id="qa2", type="text", direction="outbound", body="We can help.",
                                 metadata=dict(sender="staff", deliveryStatus="read" if row["channel"] == "whatsapp" else "accepted"),
                                 createdAt="2026-12-25T12:31:00Z"),
                            dict(id="qa3", type="text", direction="outbound", body="Package information",
                                 metadata=dict(sender="bot", deliveryStatus="failed"), createdAt="2026-12-25T12:32:00Z")])
        result = {
            base: dict(submissions=[], total=0, totalPages=1),
            base + "/stats": dict(byStatus={}, conversations={}),
            base + "/jobs": dict(jobs=[dict(id="qa", channel="whatsapp", direction="outbound", retryable=False)],
                                 notices=[dict(id="42", reference="RDH-test", kind="receipt", retryable=True)]),
            base + "/conversations": dict(conversations=sessions, total=65, health=dict(pending=12, failed=1, oldestSeconds=130, reviewSeconds=2400), counts=dict(all=2, active=2, unread=0, needsAssistance=0, failed=0, humanTakeover=0)),
            "/api/admin/agents-list": dict(agents=[]),
            "/api/admin/settings": dict(settings={}),
            "/api/admin/registration-settings": dict(enabled=True, encryptionReady=True,
                                                     whatsappStartMessage="Welcome to FlyRaudah"),
            "/api/admin/channels": dict(channels=[dict(name="Operations", id="group", isDefault=True)]),
            "/api/admin/staff-list": dict(staff=[dict(id="sam", fullName="Sam Example", role="staff")]),
            "/api/admin/chat/messages": dict(messages=[]),
        }.get(path)
        if result is not None:
            return result
    if case == "publication" and path == "/api/package-dates":
        return dict(dates=[])
    if case == "publication" and path == "/api/admin/bookings/flight-allocation/group-qa":
        return dict(flights=[dict(id="f", airline="EgyptAir",outboundRoute=None,returnRoute=None)],
                    groups=[dict(id=str(i),reference="Group "+str(i),city="kano",seats=1,members=[str(i)]) for i in range(3)])
    if case == "publication" and path == "/api/packages":
        return dict(packages=[
            dict(package, name="10th January Luxury", inclusions=["3-Star Hotel Makkah"]),
            dict(package, name="Agency draft", id="draft", status="draft", isActive=False),
            dict(package, name="Confirmed departure", id="group-qa", flightRequired=True,
                flightScheduleIds=["f"], airlines=["EgyptAir"], packageDates=[dict(id="f",airline="EgyptAir",outboundRoute=None)]),
            dict(package, name="Old offer", id="old", status="archived", isActive=False),
        ], total=3)
    if case == "profiles" and path == "/api/admin/bookings/qa/available-flights":
        return dict(package, packageDates=[dict(id="matching", outbound=package["departureDate"],
                    returnDate=package["returnDate"], airline="Example Air", outboundRoute="KANO-JEDDAH",
                    status="open", placesLeft=1)])
    if case == "desk" and path == "/api/packages":
        # Exercise schedules outside Umrah, with and without a capacity.
        flight = dict(id="flight-hajj", outbound="2031-01-10", returnDate="2031-01-20",
                      outboundRoute="KANO-JEDDAH", status="open", airline="Saudia",
                      returnRoute="MADINAH-KANO", placesLeft=8, placesScope="departure")
        hajj = dict(package, id="hajj-scheduled", name="Hajj from Kano", type="hajj",
                    capacity=30, packageDates=[flight])
        return dict(packages=[package, hajj])
    if case == "specialty" and path == "/api/admin/staff/my-permissions":
        return dict(permissions=["overview"], specialties=["visa"])
    if case == "summaryonly" and path == "/api/admin/staff/my-permissions":
        return dict(permissions=["overview"], specialties=[])
    if case == "field" and path == "/api/admin/ground-staff":
        pending = dict(version="test", done=False)
        lead = dict(id="lead", name="Test Guest", reference="QA-314", kind="adult", count=1,
                    packageId="qa", packageName="Ramadan Luxury", category="standard", type="umrah",
                    departure="2031-01-10", returnDate="2031-01-22", city="Kano", airline="Test Air",
                    room="Quad", request="Step-free access", upgradeStatus="paid",
                    addons=[dict(id="two_person_room", name="2-person room", category="accommodation")],
                    visaAvailable=True, visaStatus="approved", ticketAvailable=True,
                    checks=dict(arrival=dict(pending, flagged=True, by="QA Desk"), visa=pending, ticket=pending))
        return [lead, dict(lead, id="second", name="Second Guest", reference="QA-315",
                           upgradeStatus="review", checks=dict(arrival=pending, visa=pending, ticket=pending))]
    if case == "field" and path == "/api/admin/ground-staff/lead":
        return dict(hotels=[dict(city="Makkah", hotel="Sample Hotel")], hasPortrait=False)
    staff = case in ("field", "desk", "summaryonly", "specialty")
    booking = dict(id="qa", fullName="Aminah Sample", reference="QA001", package=package,
                   status="confirmed", phone="08000000000", totalPrice=2400000, amountPaid=400000,
                   balance=2000000, pilgrimCount=1, createdAt="2026-12-23T08:00:00Z",
                   packageName=package["name"], packageType="umrah", agentName="Sample agency")
    if case == "commissionpanel":
        base = "/api/admin/commission-payments"
        record = dict(id="rec", sourceCommissionId="sample", status="unpaid", agentId="qa", bookingType="online", bookingAmount=2400000,
                      agentName="Sample agency", customerName="Aminah Sample", commissionReference="C-0001",
                      bookingReference="QA001", earnedAt=booking["createdAt"], packageOrService=package["name"],
                      commissionAmount=100000, amountPaid=0, outstandingBalance=100000,
                      pendingVerificationAmount=0, availableToPay=0, payoutHold="Booking credit needs review")
        if path.startswith(base):
            return {
                base + "/access": dict(access=dict(canView=True, canRecord=True, canApprove=False, roleLabel="Finance"),
                                       settings=dict(approvalWorkflowEnabled=False, customPaymentMethods=[])),
                base + "/dashboard": dict(totalCommissionEarned=100000, totalCommissionAwaitingPayment=100000,
                                            payoutTotals=dict(earned=0, eligible=0, discount=100000, waiting=0, disputed=100000, reserved=0),
                                            byBookingType=dict(online=dict(earned=100000), offline=dict(earned=0))),
                base + "/records": dict(records=[record, dict(record, id="check", commissionReference="C-0002",
                    bookingReference="QA002", possibleDiscount=True, payoutHold=None, availableToPay=100000)], total=2, totalPages=1),
                base + "/records/rec": dict(record=record, payments=[], auditLogs=[]),
                base + "/staff-options": dict(staff=[]),
                base + "/agents": dict(agents=[]),
            }.get(path, {})
    if case == "bookingpanel" and path == "/api/bookings":
        booking.update(packageDate=dict(outbound="2031-01-12", returnDate="2031-01-22",
                       outboundRoute="Kano to Jeddah", airline="Test Air"), specialRequests="Wheelchair access")
        return dict(bookings=[dict(booking, id=str(i), reference=f"QA{i:03d}") for i in range(9)], total=9)
    if case == "profiles" and path == "/api/agents":
        return dict(agents=[dict(id="qa", businessName="Sample agency", phone="08000000000",
                                 email="fixture@example.invalid", walletBalance=0, status="active",
                                 commissionRate=0, createdAt=booking["createdAt"])], total=1)
    return {
        "/api/auth/profile": dict(id="fixture", role="super_admin" if case=="backup" else "staff" if staff else "admin",
                                  fullName="Test Operator", clerkUserId="fixture-user", accountStatus="active"),
        "/api/admin/staff/my-permissions": dict(permissions=["ground_staff" if case == "field" else "register_pilgrim"], specialties=[]),
        "/api/admin/ground-staff": [],
        "/api/dashboard/admin-overview": dict(totalRevenue=23500000, totalPilgrims=80, activePackages=6,
                                              pendingPayments=3, totalAgents=7, openSupportTickets=2,
                                              revenueByMonth=[dict(month=m, revenue=n * 100000)
                                                              for m, n in zip(("Jan", "Feb", "Mar", "Apr", "May", "Jun"),
                                                                              (22, 39, 27, 52, 41, 54))] if case == "ops" else [],
                                              hajjVsUmrah=dict(hajj=18, umrah=42, hajjPercent=30, umrahPercent=70) if case == "ops" else None),
        "/api/bookings": dict(bookings=[], total=0),
        "/api/payments": dict(payments=[], total=0),
        "/api/payments/stats": dict(pendingCount=3, pendingAmount=1000, verifiedCount=0,
                                    verifiedAmount=0, rejectedCount=0, rejectedAmount=0),
        "/api/admin/visa-stats": dict(pending=123, awaiting_payment=0, submitted=0, approved=0, rejected=0),
        "/api/admin/ai-registrations/stats": dict(conversations=dict(needsAssistance=4)),
        "/api/support/tickets": dict(tickets=[], total=2),
        "/api/payments/outstanding": dict(bookings=[booking], total=1, summary=dict(count=1,
                                          totalOutstanding=2000000, totalOwed=2400000, totalPaid=400000)),
        "/api/payments/booking/qa": dict(booking=booking, payments=[]),
        "/api/admin/passports": dict(passports=[dict(booking, hasPassportDoc=True, hasProfilePhoto=False)], total=1, totalPages=1),
        "/api/admin/passports/stats": dict(total=1, hasDocs=1, missing=0, critical=0, expired=0),
        "/api/admin/passports/filters": dict(staff=[], agents=[]),
        "/api/agents": dict(agents=[], total=0),
        "/api/admin/document-library/departments": dict(departments=[], superAdmin=False),
        "/api/admin/visa": dict(visas=[dict(id="visa1", pilgrimName="Sample Traveller", status="pending")], total=1, totalPages=1),
        "/api/admin/ehajj/products": dict(products=[]),
        "/api/admin/pilgrims": dict(pilgrims=[booking], total=1, totalPages=1),
        "/api/admin/ehajj/access": dict(allowed=case == "workspace", manage=False),
    }.get(path)


def exercise(case, page, visit, snap, calls, mobile):
    if case == "publication":
        visit("/admin/packages", "main h1")
        expect(page.get_by_text("Draft", exact=True)).to_be_visible()
        expect(page.get_by_text("Review hotel stars.", exact=False)).to_be_visible()
        expect(page.get_by_text("Sales paused until", exact=False).first).to_be_visible()
        snap("catalogue")
        create = page.get_by_role("button", name="New Package", exact=True)
        expect(create).to_be_in_viewport(ratio=1)
        expect(page.get_by_role("button", name="Flight Schedules")).to_be_in_viewport(ratio=1)
        create.click()
        publish = page.get_by_role("checkbox", name="Publish package", exact=False)
        expect(publish).not_to_be_checked()
        publish.check()
        expect(publish).to_be_checked()
        snap("publish")
        page.keyboard.press("Escape")
        page.get_by_role("button", name="Edit 10th January Luxury").click()
        expect(publish).to_be_checked()
        expect(page.get_by_text("Add an airline to publish",exact=False)).to_be_visible()
        page.get_by_label("Airline",exact=True).fill("EgyptAir")
        expect(page.get_by_text("Uses the package departure",exact=False)).to_be_visible()
        page.get_by_role("button",name="Add another airline").click()
        page.get_by_label("Airline 2",exact=True).fill("Ethiopian Airlines")
        page.get_by_label("Departure city",exact=True).fill("Kano")
        page.get_by_label("Departure city 2",exact=True).fill("Yola")
        expect(page.get_by_label("Departure city",exact=True)).to_have_value("Kano")
        expect(page.get_by_label("Confirmed seats")).to_have_count(0)
        snap("airlines")
        page.keyboard.press("Escape")
        page.get_by_role("button",name="Add airline",exact=True).first.click()
        page.get_by_label("Airline",exact=True).fill("EgyptAir")
        page.get_by_label("Departure city",exact=True).fill("Abuja")
        expect(page.get_by_role("button",name="Save airline")).to_be_enabled()
        snap("add-airline")
        page.keyboard.press("Escape")
        page.get_by_role("button",name="Flight Schedules").click()
        page.get_by_role("dialog").get_by_role("button",name="Edit airline",exact=True).click()
        expect(page.get_by_label("Airline",exact=True)).to_have_value("EgyptAir")
        page.keyboard.press("Escape")
        page.get_by_role("button",name="Assign flights",exact=True).click()
        modal=page.get_by_role("dialog",name="Assign flights")
        modal.get_by_role("combobox").select_option("f")
        modal.get_by_text("Select up to 500 groups").click()
        expect(modal).to_contain_text("3 groups · 3 travellers selected")
        modal.get_by_text("Review assignment").click()
        expect(modal.get_by_text("Confirm assignment")).to_be_enabled()
        snap("assignment")
        page.keyboard.press("Escape")
        page.get_by_role("button", name="Archived", exact=False).first.click()
        expect(page.get_by_title("Restore as draft")).to_be_visible()
        return

    def panel(title, name):
        dialog = page.locator(".ops-panel")
        expect(dialog).to_be_visible(timeout=5000)
        expect(dialog).to_contain_text(title)
        expect(dialog.get_by_role("button", name="Close details")).to_be_in_viewport()
        snap(name)
        assert dialog.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
        assert dialog.locator(".ops-panel-body").evaluate("el => el.clientHeight > 90 && el.scrollWidth <= el.clientWidth + 1")

    def dismiss():
        page.keyboard.press("Escape")
        expect(page.locator(".ops-panel")).to_have_count(0)

    if case == "followups":
        visit("/admin/support", '[data-testid="page-admin-support"]')
        page.get_by_role("button", name="Booking follow-ups").click()
        expect(page.locator('a[href="tel:+2348035550001"]')).to_be_visible()
        page.get_by_label("Call notes").fill("Follow up tomorrow")
        snap("queue")
        return
    if case == "analytics":
        visit("/admin/analytics", '[data-testid="page-admin-analytics"]')
        expect(page.locator(".recharts-area-curve").first).to_be_visible()
        expect(page.get_by_label("Select month")).to_be_visible()
        if not mobile:
            page.set_viewport_size(dict(width=768, height=900))
        page.get_by_label("Select month").scroll_into_view_if_needed()
        snap("exports")
        assert page.locator('[data-testid="page-admin-analytics"]').evaluate("el => el.scrollWidth <= el.clientWidth + 1")
        return
    if case == "specialty":
        visit("/admin", '[data-testid="page-admin-overview"]')
        if page.viewport_size["width"] >= 1024:
            expect(page.locator('main header a[href="/admin/support"]')).to_have_accessible_name("Support")
        expect(page.locator('#admin-review')).to_have_text("Work queues")
        expect(page.locator('section[aria-labelledby="admin-review"] a')).to_have_text("Support")
        snap("specialty")
        assert "/api/support/tickets" not in calls
    elif case == "summaryonly":
        visit("/admin", '[data-testid="page-admin-overview"]')
        expect(page.get_by_text("Total Pilgrims", exact=True)).to_be_visible()
        expect(page.locator("#admin-review")).to_have_count(0)
        for route in ["payments", "bookings", "book-pilgrim", "support", "agents", "pilgrims", "packages"]:
            expect(page.locator(f'a[href="/admin/{route}"]')).to_have_count(0)
        assert not set(calls).intersection({"/api/payments", "/api/bookings", "/api/payments/stats",
            "/api/admin/visa-stats", "/api/admin/ai-registrations/stats", "/api/support/tickets"}), calls
        snap("limited")
    elif case == "bookingpanel":
        visit("/admin/bookings", '[data-testid="button-view-booking-7"]')
        trigger = page.get_by_test_id("button-view-booking-7")
        trigger.evaluate("el => el.scrollIntoView({block:'center'})")
        trigger.focus()
        previous_y = trigger.bounding_box()["y"]
        trigger.click()
        panel("Booking details", "details")
        expect(page.get_by_role("dialog")).to_contain_text("12 Jan 2031")
        expect(page.get_by_role("dialog")).to_contain_text("Wheelchair access")
        page.get_by_role("button", name="Update Status", exact=True).click()
        expect(page.get_by_text("Update Booking Status", exact=True)).to_be_visible()
        page.keyboard.press("Escape")
        expect(page.get_by_text("Update Booking Status", exact=True)).not_to_be_visible()
        dismiss()
        expect(trigger).to_be_focused()
        assert abs(trigger.bounding_box()["y"] - previous_y) < 5
        snap("restored")
    elif case == "commissionpanel":
        visit("/admin/commission-payments", "button:has-text('Details')")
        page.get_by_role("button", name="Details", exact=True).first.click()
        panel("Commission Record Detail", "record")
        expect(page.get_by_role("dialog")).to_contain_text("Booking credit needs review")
        expect(page.get_by_role("dialog")).to_contain_text("100,000")
        expect(page.get_by_role("dialog").get_by_text("Record an existing payout")).to_have_count(0)
        dismiss()
        page.get_by_role("button", name="Record an existing payout", exact=True).click()
        submit = page.get_by_role("dialog").get_by_role("button", name="Record payout", exact=False)
        expect(submit).to_be_disabled()
        page.get_by_label("Agent discount review", exact=False).fill("FIN-2041")
        expect(submit).to_be_enabled()
        dismiss()
    elif case == "cashbook":
        visit("/admin/payments", "button:has-text('Outstanding Balances')")
        page.get_by_role("button", name="Review payments", exact=True).click()
        expect(page.get_by_text("Saved credit differs")).to_be_visible()
        page.get_by_role("button", name="Check Paystack", exact=True).click()
        expect(page.get_by_text("TEST-PAY-1")).to_be_visible()
        page.get_by_role("button", name="Next", exact=True).first.click()
        expect(page.get_by_text("TEST-PAY-2")).to_be_visible()
        page.get_by_role("button", name="Find payments", exact=True).click()
        expect(page.locator('input[value="QA001"]').first).to_be_visible()
        page.get_by_role("button", name="Outstanding Balances").click()
        page.get_by_title("View History").first.click(timeout=5000)
        panel("Payment History", "history")
        dismiss()
    elif case == "backup":
        visit("/admin/backup", "text=Drop your backup file here")
        page.locator('input[type="file"]').set_input_files(dict(name="sample.json",mimeType="application/json",buffer=b"{}"))
        expect(page.locator('input[name="mode"][value="skip"]')).to_be_checked()
        expect(page.get_by_role("button",name="Restore Now")).to_be_disabled()
        page.get_by_role("button",name="Test Run").scroll_into_view_if_needed()
        snap("backup")
    elif case == "profiles":
        visit("/admin/pilgrims", '[data-testid="row-pilgrim-qa"]')
        page.get_by_test_id("row-pilgrim-qa").click()
        panel("Pilgrim Profile", "pilgrim")
        profile = page.locator(".ops-panel")
        page.route("**/api/admin/bookings/qa/available-flights", lambda route: route.fulfill(json={
            "id": "umrah-a", "type": "umrah", "departureDate": "2031-01-10",
            "returnDate": "2031-01-20", "packageDates": []
        }), times=1)
        assign = profile.get_by_role("button", name="Assign flight", exact=True)
        assign.click(timeout=5000)
        pending = page.get_by_role("dialog", name="Assign flight")
        expect(pending).to_contain_text("No matching flight yet")
        expect(pending.get_by_role("button", name="Confirm flight")).to_be_disabled()
        snap("pending-flight")
        pending.get_by_role("button", name="Cancel").click()
        expect(pending).to_have_count(0)
        assign.click(timeout=5000)
        flight = page.get_by_role("dialog", name="Assign flight")
        expect(flight).to_contain_text("Example Air")
        expect(flight.get_by_role("button", name="Confirm flight")).to_be_enabled()
        expect(flight).not_to_contain_text("Confirm Change")
        snap("assign-flight")
        flight.get_by_role("button", name="Cancel").click()
        expect(flight).to_have_count(0)
        profile.evaluate("""el => {
            for (const target of el.querySelectorAll('.ops-profile-scroll, .ops-panel-body'))
                target.scrollTop = target.scrollHeight;
        }""")
        close = profile.get_by_role("button", name="Close details")
        snap("scrolled")
        if page.viewport_size["height"] <= 736:
            assert profile.locator(".ops-profile-scroll").evaluate("""el =>
                el.scrollTop > 0 && el.getBoundingClientRect().top >=
                document.querySelector('.ops-panel-close').getBoundingClientRect().bottom
            """)
        expect(close).to_be_in_viewport(ratio=1)
        if mobile:
            assert close.bounding_box()["y"] >= 44
        close.click()
        expect(profile).to_have_count(0)
        visit("/admin/agents", "button:has-text('Active Agents')")
        page.get_by_role("button", name="Active Agents").click()
        page.get_by_role("button", name="View Details & Clients").first.click(timeout=5000)
        panel("Agent Detail", "agent")
        dismiss()
    elif case == "passportview":
        visit("/admin/passports", '[title="Preview passport"]')
        page.route("http://localhost:4187/api/admin/passports/qa/file", lambda route:
                   route.fulfill(content_type="image/svg+xml", body='<svg xmlns="http://www.w3.org/2000/svg" width="390" height="310"><text x="20" y="80">Synthetic passport preview</text></svg>'))
        page.get_by_title("Preview passport").first.click()
        panel("Passport Document", "document")
        dismiss()
    elif case == "inbox":
        visit("/admin/ai-registrations?tab=conversations&session=whatsapp", "#pause-bot-on-reply")
        field = page.get_by_label("Reply to conversation")
        expect(field).to_have_attribute("placeholder", "Reply via WhatsApp…")
        expect(page.get_by_text("Read ·", exact=False).first).to_be_visible()
        expect(page.get_by_text("Delivery failed", exact=False).first).to_be_visible()
        field.fill("Draft for WhatsApp")
        expect(page.locator("#pause-bot-on-reply")).to_be_checked()
        snap("reply")
        check_composer(page, field, mobile, snap, "reply", "#pause-bot-on-reply")
        if page.viewport_size["width"] < 1024:
            page.get_by_label("Back to conversations").click()
        page.get_by_label("Review queue").select_option("payment_review")
        expect(page.get_by_text("Delivery backlog", exact=False)).to_be_visible()
        page.get_by_role("navigation", name="Conversation pages").get_by_text("Next").click()
        expect(page.get_by_text("2 / 2", exact=True)).to_be_visible()
        page.get_by_label("Review queue").select_option("")
        expect(page.get_by_text("1 / 2", exact=True)).to_be_visible()
        snap("threads")
        page.get_by_role("button").filter(has_text="Musa Test").first.click()
        expect(field).to_have_attribute("placeholder", "Reply via Telegram…")
        expect(field).to_have_value("")
        assert "session=telegram" in page.url
        if mobile:
            page.get_by_label("Back to conversations").click()
        page.get_by_role("button").filter(has_text="Aminah Sample").first.click()
        expect(field).to_have_value("Draft for WhatsApp")
        verify_send(page, field, page.get_by_role("button", name="Send", exact=True),
                    "/api/admin/ai-registrations/conversations/whatsapp/reply",
                    {"text": "Draft for WhatsApp", "pauseBot": True})
        page.get_by_role("button", name="Registrations", exact=True).click()
        expect(page.get_by_role("button", name="Retry once")).to_be_visible()
        expect(page.get_by_role("button", name="Dismiss failure")).to_be_visible()
        snap("registrations")
    elif case == "teamchat":
        visit("/admin/chat", ".chat-pane button:has-text('Operations')")
        channel = page.locator(".chat-pane").get_by_role("button", name="Operations", exact=True)
        channel.click()
        field = page.get_by_label("Team message", exact=True)
        field.fill("Team draft")
        snap("team")
        check_composer(page, field, mobile, snap, "team", '[aria-label="Send team message"]')
        if mobile:
            page.get_by_label("Back to team").click()
        page.get_by_role("button").filter(has_text="Sam Example").first.click()
        expect(field).to_have_attribute("placeholder", "Message Sam Example…")
        expect(field).to_have_value("")
        if mobile:
            page.get_by_label("Back to team").click()
        channel.click()
        expect(field).to_have_value("Team draft")
        verify_send(page, field, page.get_by_label("Send team message"), "/api/admin/chat/messages",
                    {"senderId": "fixture", "channelId": "group", "content": "Team draft"})
    elif case == "preferences":
        visit("/admin/settings", "#registration-whatsappStartMessage")
        menu = page.get_by_role("navigation", name="Settings sections")
        expect(menu.get_by_text("Travel providers")).to_have_count(0)
        field = page.locator("#registration-whatsappStartMessage")
        for index, (label, key) in enumerate([("WhatsApp greeting", "greeting"), ("Paystack", "paystack"),
                           ("Special requests", "addons"), ("WhatsApp greeting", "greeting")]):
            menu.get_by_text(label, exact=True).click()
            target = page.locator("#settings-" + key)
            expect(target).to_be_focused()
            page.wait_for_timeout(400)
            expect(menu.get_by_text(label, exact=True)).to_have_attribute("aria-current", "location")
            assert target.bounding_box()["y"] >= (menu.bounding_box()["y"] + menu.bounding_box()["height"] - 2 if mobile else 0)
            if index == 0:
                expect(field).to_have_value("Welcome to FlyRaudah")
                field.fill("Unsaved greeting")
            snap(key + str(index))
        expect(field).to_have_value("Unsaved greeting")
    elif case == "queueRetry":
        # A malformed success must never produce a false zero or an all-clear message.
        for endpoint in ("payments/stats", "payments?*", "bookings?*"):
            page.route("http://localhost:4187/api/" + endpoint, lambda route: route.fulfill(json={}), times=1)
        visit("/admin", '[data-testid="page-admin-overview"]')
        queue = page.get_by_role("region", name="Needs action now")
        expect(queue.get_by_text("Unavailable")).to_be_visible()
        expect(queue.get_by_text("123")).to_be_visible()
        expect(page.get_by_text("Couldn’t load pending payments.", exact=False)).to_be_visible()
        expect(page.get_by_text("Couldn’t load recent bookings.", exact=False)).to_be_visible()
        expect(page.get_by_text("All clear", exact=False)).to_have_count(0)
        snap("unavailable")
        queue.get_by_role("button", name="Retry counts").click()
        expect(queue.get_by_text("3", exact=True)).to_be_visible()
        expect(queue.get_by_text("Unavailable")).to_have_count(0)
        for _ in range(2):
            page.get_by_role("button", name="Try again").first.click()
        expect(page.get_by_text("No bookings yet")).to_be_visible()
        expect(page.get_by_text("Check pending payments", exact=True)).to_be_visible()
        expect(page.get_by_text("All clear", exact=False)).to_have_count(0)
    elif case == "queueLinks":
        from urllib.parse import urlsplit, parse_qs
        for label, path, params in [
            ("Pending payments", "/api/payments", {"status": "pending", "limit": "50"}),
            ("Pending visas", "/api/admin/visa", {"status": "pending"}),
            ("Chats needing help", "/api/admin/ai-registrations/conversations", {"filter": "needs_assistance"}),
            ("Open tickets", "/api/support/tickets", {"status": "open"}),
        ]:
            visit("/admin", '[data-testid="page-admin-overview"]')
            queue = page.get_by_role("region", name="Needs action now")
            def match(request):
                url = urlsplit(request.url)
                query = parse_qs(url.query)
                return url.path == path and query.get("limit") != ["0"] and all(query.get(k) == [v] for k,v in params.items())
            with page.expect_request(match, timeout=6500):
                queue.get_by_text(label, exact=True).click()
            expect(page.locator('[data-testid="page-admin-overview"]')).to_have_count(0)
            snap(label.split()[-1])
    elif case == "ops":
        visit("/admin", '[data-testid="page-admin-overview"]')
        queue = page.get_by_role("region", name="Needs action now")
        expect(queue.locator('a[href="/admin/payments?status=pending"]')).to_contain_text("3")
        expect(queue.locator('a[href="/admin/support"]')).to_contain_text("2")
        header = page.locator('[data-testid="page-admin-overview"] header')
        expect(header.locator('a[href="/admin/book-pilgrim"]')).to_be_visible()
        expect(header.locator('a[href="/admin/bookings"]')).to_be_visible(visible=not mobile)
        expect(page.get_by_text("(70%)", exact=True)).to_be_visible()
        expect(page.locator(".recharts-area-curve").first).to_be_visible()
        if page.viewport_size["width"] >= 1024:
            for label in ("3 pending payments", "123 pending visas", "4 conversations needing help", "2 open tickets"):
                expect(page.locator("main header").get_by_role("link", name=label)).to_be_visible()
            expect(page.locator("main header").get_by_role("link", name="123 pending visas")).to_contain_text("99+")
        expect(queue.get_by_text("123", exact=True)).to_be_visible()
        expect(queue.get_by_text("4", exact=True)).to_be_visible()
        for endpoint in ("payments/stats", "support/tickets", "admin/visa-stats", "admin/ai-registrations/stats"):
            assert calls.count("/api/" + endpoint) == 1, calls
        if page.viewport_size["width"] in (375, 390):
            assert queue.evaluate("""el => [...el.querySelectorAll('a')].every(a => {
                const r = a.getBoundingClientRect();
                return a.contains(document.elementFromPoint(r.left + r.width/2, r.bottom - 2));
            })"""), "A notification is covered on mobile"
        snap("overview")
        if mobile:
            page.get_by_role("button", name="More", exact=True).click()
            expect(page.get_by_role("dialog")).to_be_visible()
            snap("menu")
        else:
            page.get_by_title("Collapse sidebar").click()
            expect(page.get_by_title("Expand sidebar")).to_be_visible()
            snap("rail")
    elif case == "workspace":
        visit("/admin/ehajj", "button:has-text('Exit workspace')")
        expect(page.locator(".admin-sidebar-nav")).to_have_count(0)
        snap("standalone")
        page.keyboard.press("Escape")
        expect(page.locator('[data-testid="page-admin-overview"]')).to_be_visible()
        expect(page.get_by_text("No package bookings yet")).to_be_visible()
        expect(page.get_by_text("No revenue data yet")).to_be_visible()
    elif case == "visarow":
        visit("/admin/visa-management", 'td[data-field="Pilgrim"]')
        checkbox = page.get_by_label("Select application", exact=True)
        checkbox.check()
        expect(page.get_by_label("Select eligible on page", exact=True)).to_be_checked()
        checkbox.scroll_into_view_if_needed()
        snap("visa-selection")
        page.get_by_role("button", name="Update", exact=True).first.click()
        panel("Update Visa Application", "visa")
        dismiss()
        expect(checkbox).to_be_checked()
        checkbox.uncheck()
    elif case == "tags":
        visit("/admin/id-tags", "h1:text-is('ID Tags Generator')")
        page.get_by_role("button", name="Both", exact=True).click()
        page.get_by_role("button", name="Select Page", exact=True).click()
        snap("id-tags")
        with page.expect_download(timeout=15000) as download:
            page.get_by_role("button", name="Download PDF (1)", exact=True).click()
        pdf = download.value.path().read_bytes()
        assert pdf.startswith(b"%PDF") and pdf.count(b"/Type /Page\n") >= 2, "Expected both ID orientations"
    else:
        visit("/admin", "h1:text-is('Ground Staff')" if case == "field" else "h2:text-is('Select Package')")
        expect(page.locator('a[href="/admin/payments"]')).to_have_count(0)
        assert "/api/dashboard/admin-overview" not in calls
        if case == "desk":
            expect(page.get_by_text("Departs 2031-01-10", exact=True)).to_be_visible()
            expect(page.get_by_text("Choose a flight below · 22 slots left")).to_be_visible()
            expect(page.get_by_text("NaN slots left", exact=False)).to_have_count(0)
            page.get_by_text("Hajj from Kano", exact=True).click()
            expect(page.get_by_text("Selected flight", exact=True)).to_be_visible()
            places = page.get_by_text("8 departure places left", exact=True)
            expect(places).to_be_visible()
            places.evaluate("(el) => el.scrollIntoView({block: 'center', behavior: 'instant'})")
            snap("itinerary")
        snap(case)
        if case == "field":
            on_hold = page.locator("article").filter(has_text="Second Guest")
            expect(on_hold.get_by_role("button", name="Mark as done")).to_be_disabled()
            expect(on_hold.get_by_text("Upgrade on hold", exact=False)).to_be_visible()
            page.get_by_role("button", name="Review flagged rooms", exact=False).click()
            expect(page.locator("article")).to_have_count(1)
            card = page.locator("article").filter(has_text="Test Guest")
            expect(card.get_by_text("Paid room upgrade", exact=False)).to_be_visible()
            done = card.get_by_role("button", name="Mark as done")
            occupancy = card.get_by_role("spinbutton")
            sharing = card.get_by_role("combobox")
            occupancy.fill("4")
            sharing.select_option("no")
            expect(card.get_by_text("exceeds the recorded limit", exact=False)).to_be_visible()
            expect(done).to_be_disabled()
            occupancy.fill("2")
            sharing.select_option("yes")
            expect(card.get_by_text("Stop. Do not mix", exact=False)).to_be_visible()
            expect(done).to_be_disabled()
            snap("blocked")
            sharing.select_option("no")
            expect(done).to_be_disabled()
            card.get_by_role("checkbox").check()
            expect(done).to_be_enabled()
            card.get_by_role("button", name="View full pilgrim info").click()
            expect(card.get_by_text("Makkah · Sample Hotel")).to_be_visible()
            snap("review")
            for task in ("Visas", "Tickets"):
                page.get_by_role("button", name=task, exact=True).first.click()
            snap("tickets")
        visit("/admin/payments", "text=Ask an administrator for access to this page.")
        assert "/api/payments" not in calls


def check_composer(page, field, mobile, snap, name, control):
    height = page.viewport_size["height"]
    def visible(bottom):
        for node in (field, page.locator(control)):
            box = node.bounding_box()
            assert box["y"] >= 0 and box["y"] + box["height"] <= bottom + 1, (box, bottom)
    visible(height - 98 if mobile else height)
    if mobile:
        field.focus()
        page.evaluate('''() => {
          Object.defineProperty(visualViewport, "height", {value: innerHeight - 300, configurable: true});
          visualViewport.dispatchEvent(new Event("resize"));
        }''')
        page.locator("[data-chat-keyboard]").wait_for(timeout=4000)
        visible(height - 300)
        snap(name + "-keyboard")
        page.evaluate('''() => {
          delete visualViewport.height;
          visualViewport.dispatchEvent(new Event("resize"));
        }''')
        page.locator("[data-chat-keyboard]").wait_for(state="detached")
        visible(height - 98)


def verify_send(page, field, button, path, expected):
    # Hold a simulated local response while the operator starts their next reply.
    pending = []
    url = "http://localhost:4187" + path
    page.route(url, lambda route: pending.append(route), times=1)
    with page.expect_request(url, timeout=4000):
        button.click()
    # The request event can arrive before the route callback under delayed fetch.
    # Pump Playwright until the intercepted POST can actually be inspected.
    deadline = monotonic() + 4
    while not pending and monotonic() < deadline:
        page.wait_for_timeout(20)
    assert len(pending) == 1, f"Reply was not intercepted for {path}"
    route = pending[0]
    assert route.request.method == "POST" and route.request.post_data_json == expected
    field.fill("Next unsent draft")
    route.fulfill(json={"ok": True})
    expect(button).to_be_enabled()
    expect(field).to_have_value("Next unsent draft")
