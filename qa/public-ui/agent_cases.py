"""Agent-only browser fixtures. All requests are intercepted locally by check.py."""
from playwright.sync_api import expect

CASES = {
    "agentprofile": "Profile settings",
    "agency": "AgentPortal and AgentOverview",
    "wallet": "AgentWallet and owner approvals",
    "clients": "AgentClients registration and package discount",
    "batch": "Batch registration shortcut",
    "statement": "AgentStatementView records and receipts",
    "reservations": "AgentBookings and AgentVisas",
    "restricted": "Account gates",
    "mismatch": "Agency ownership gate",
}
APPROVALS = "/api/payments/wallet/approvals"
WALLET = "/api/agents/wallet"


def response(case, req, path, calls, package):
    calls.append((req.method, path))
    if req.method != "GET":
        if case == "wallet" and req.method == "POST" and path == APPROVALS:
            calls.append(("payload", req.post_data_json))
            return {"ok": True}
        return None
    agent = dict(id="agency", userId="other" if case == "mismatch" else "fixture",
                 businessName="Safa Travel", agentCode="QA-101",
                 status="suspended" if case == "restricted" else "active")
    booking = dict(id="booking", reference="PK-010", fullName="Amina Test", status="confirmed",
                   totalPrice=2400000, amountPaid=2400000, package=package, packageId=package["id"],
                   createdAt="2026-06-01", visaStatus="approved", pilgrimCount=1)
    tx = dict(id="TR-1", type="topup", status="completed", amount=5500000, createdAt="2026-07-21", description="Top up")
    record = dict(id="record", commissionReference="COM-100", bookingReference="PK-010", bookingType="online",
                  customerName="Amina Test", earnedAt="2026-06-02", commissionAmount=100000,
                  amountPaid=60000, outstandingBalance=40000, status="partially_paid")
    payment = dict(id="payout", paymentNumber="PAY-002", paymentDate="2026-06-03", paymentMethod="cash",
                   transactionReference="RC-123", totalAmount=60000, status="completed", evidenceUrl="/api/files/test.pdf",
                   allocations=[dict(commissionRecordId="record", bookingReference="PK-010", amount=60000)])
    return {
        "/api/auth/profile": dict(id="fixture", role="agent", fullName="Safa Agent",
                                  clerkUserId="fixture-user", accountStatus="active"),
        "/api/agents/profile": agent,
        "/api/dashboard/agent-overview": dict(activeBookings=1, totalClients=1, totalCommissionsEarned=100000,
                                              walletBalance=5270000, recentBookings=[booking]),
        "/api/ota/updates": dict(updates=[]),
        "/api/agent/clients": dict(clients=[booking], total=1),
        "/api/agent/visas": dict(visas=[], total=0),
        "/api/config": dict(paystackEnabled=True),
        "/api/agents/package-discounts": dict(discounts=[dict(packageId=package["id"], discountValue=120000,
                                                             discountType="fixed")], commissionRate=20, commissionType="percentage"),
        WALLET: dict(balance=5270000, transactions=[tx, dict(tx, id="TR-2", type="debit", amount=230000, description="Debit")]),
        APPROVALS: dict(items=[dict(bookingId="BK-201", approvalId=None, business="Safa Travel", staff="Test Staff",
                                    amount=270000, snapshot="mock", name="Test Client", packageName=package["name"], reference="PK-703")]),
        "/api/agent/commission-statement": dict(agent=agent, records=[record], payments=[payment],
                    summary=dict(totalCommissionEarned=100000, onlineCommissionEarned=100000, offlineCommissionEarned=0,
                                 totalCommissionPaid=60000, completedPaymentsCount=1, outstandingBalance=40000,
                                 pendingVerificationAmount=0, recordsCount=1)),
    }.get(path)


def exercise(case, page, visit, snap, on_screen, calls, baseline, mobile, out):
    if case == "agentprofile":
        visit("/agent/profile", '[data-testid="page-agent-profile"]')
        snap("details")
        return
    if case in ("restricted", "mismatch"):
        visit("/agent/wallet", "body")
        expect(page.get_by_text("Account Suspended" if case == "restricted" else "Your agency profile", exact=False).first).to_be_visible()
        assert ("GET", WALLET) not in calls and ("GET", APPROVALS) not in calls
        snap("gate")
        return
    path = dict(agency="", wallet="/wallet", clients="/clients", batch="/clients", statement="/commissions",
                reservations="/bookings")[case]
    visit("/agent" + path, "main")
    if case == "reservations":
        expect(page.get_by_text("Client Bookings", exact=True)).to_be_visible()
        snap("bookings")
        visit("/agent/visas", "main h1")
        snap("visas")
    if case == "statement":
        expect(page.get_by_text("COM-100", exact=True)).to_be_visible()
        for name in ("COM-100", "PAY-002"):
            cell = page.get_by_text(name, exact=True)
            cell.evaluate("e=>e.scrollIntoView({block:'center',behavior:'instant'})")
            snap(name)
            if not baseline and mobile:
                assert cell.evaluate("e=>e.closest('table').parentElement.scrollWidth <= innerWidth")
        expect(page.locator('a[href="/api/files/test.pdf"]')).to_be_visible()
    if case in ("agency", "wallet"):
        expect(page.get_by_test_id("page-agent-" + ("overview" if case == "agency" else "wallet"))).to_be_visible()
        snap("home")
        if not baseline:
            expect(page.locator("main")).not_to_contain_text("5,270,000")
            page.get_by_role("button", name="Show balances").click()
            expect(page.locator("main")).to_contain_text("5,270,000")
            expect(page.locator("main")).to_contain_text("5,500,000")
            page.get_by_role("button", name="Hide balances").click()
            expect(page.locator("main")).not_to_contain_text("5,270,000")
            if mobile:
                tabs = page.get_by_role("navigation", name="Quick links")
                for label in ("Home", "Clients", "Wallet", "Bookings", "More"):
                    on_screen(tabs.get_by_text(label, exact=True))
                tabs.get_by_text("More").click()
                expect(page.get_by_role("dialog")).to_be_visible()
                page.keyboard.press("Escape")
            else:
                nav = page.get_by_role("navigation", name="Portal")
                expect(nav.locator('a[aria-current="page"]')).to_have_attribute("href", "/agent" + path)
            if case == "wallet":
                page.get_by_role("button", name="Review", exact=True).click()
                assert ("POST", APPROVALS) not in calls
                page.get_by_role("combobox").select_option("15")
                approve = page.get_by_role("button", name="Approve", exact=False).first
                approve.evaluate("e=>e.scrollIntoView({block:'center'})")
                snap("review")
                approve.click()
                expect(page.get_by_text("Approved once.", exact=False)).to_be_visible()
                assert calls.count(("POST", APPROVALS)) == 1
                assert ("payload", dict(bookingId="BK-201", snapshot="mock", minutes=15)) in calls
            else:
                expect(page.get_by_text("1 to review")).to_be_visible()
                page.get_by_text("Register client", exact=True).click()
                expect(page.get_by_role("dialog")).to_be_visible()
    if case in ("clients", "batch"):
        expect(page.get_by_test_id("button-register-client")).to_be_visible()
        snap("list")
        if case == "batch" and not baseline:
            visit("/agent", "main h1")
            page.get_by_text("Batch passport upload", exact=True).click()
        else:
            page.get_by_test_id("button-register-client").click()
        dialog = page.get_by_role("dialog")
        expect(dialog).to_be_visible()
        if case == "batch" and baseline:
            dialog.get_by_role("button", name="Batch").click()
        snap("register")

        if not baseline:
            expect(dialog.locator('ol[aria-label="Journey progress"] li')).to_have_count(5)
            button = dialog.get_by_role("button", name="Batch")
            expect(button).to_have_attribute("aria-pressed", "true" if case == "batch" else "false")
            dialog.get_by_role("combobox").first.click()
            page.get_by_role("option", name="Ramadan Umrah").click()
            expect(dialog.locator("aside strong:visible")).to_have_text("₦2,280,000")
            snap("discount")
            assert dialog.evaluate("d=>d.scrollWidth <= d.clientWidth+1")
            assert not any(method == "POST" for method,_ in calls)
