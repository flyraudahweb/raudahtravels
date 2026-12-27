"""Local fixtures only. Keep privileged writes blocked in check.py."""
from playwright.sync_api import expect

CHANNEL_CASES = {
    "inbox": "WhatsApp and Telegram replies, deep links and keyboard",
    "teamchat": "Team chat composer and direct messages",
    "preferences": "Settings shortcuts and draft preservation",
}
CASES = {
    **CHANNEL_CASES,
    "ops": "Admin overview and shortcuts",
    "field": "Limited ground staff permissions and tasks",
    "desk": "Registration-only staff",
    "workspace": "Standalone EHajj exit",
    "visarow": "Responsive visa records and selection",
    "tags": "ID tag controls",
}


def response(case, path, package):
    if case in CHANNEL_CASES:
        sessions = [dict(sessionId=channel, channel=channel, channelUserId=channel, displayName=name,
                         currentStep="select_package", status="active", humanTakeover=False, unreadCount=0,
                         lastMessageBody="Can you help me choose a package?", needsAssistance=False)
                    for channel, name in [("whatsapp", "Aminah Sample"), ("telegram", "Musa Test")]]
        base = "/api/admin/ai-registrations"
        for row in sessions:
            if path == base + "/conversations/" + row["sessionId"]:
                return dict(conversation=row, messages=[dict(id="qa1", type="text", direction="inbound",
                            body=row["lastMessageBody"], createdAt="2026-12-25T12:30:00Z")])
        result = {
            base: dict(submissions=[], total=0, totalPages=1),
            base + "/stats": dict(byStatus={}, conversations={}),
            base + "/jobs": dict(jobs=[]),
            base + "/conversations": dict(conversations=sessions, counts=dict(all=2, active=2, unread=0, needsAssistance=0, failed=0, humanTakeover=0)),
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
    if case == "desk" and path == "/api/packages":
        # Exercise schedules outside Umrah, with and without a capacity.
        flight = dict(id="flight-hajj", outbound="2031-01-10", returnDate="2031-01-20",
                      outboundRoute="KANO-JEDDAH", status="open")
        hajj = dict(package, id="hajj-scheduled", name="Hajj from Kano", type="hajj",
                    capacity=30, packageDates=[flight])
        return dict(packages=[package, hajj])
    staff = case in ("field", "desk")
    return {
        "/api/auth/profile": dict(id="fixture", role="staff" if staff else "admin",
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
        "/api/agents": dict(agents=[], total=0),
        "/api/admin/document-library/departments": dict(departments=[], superAdmin=False),
        "/api/admin/visa": dict(visas=[dict(id="visa1", pilgrimName="Sample Traveller", status="pending")], total=1, totalPages=1),
        "/api/admin/ehajj/products": dict(products=[]),
        "/api/admin/pilgrims": dict(pilgrims=[dict(id="qa", fullName="Aminah Sample", reference="QA001", package=package, status="confirmed")], total=1, totalPages=1),
        "/api/admin/ehajj/access": dict(allowed=case == "workspace", manage=False),
    }.get(path)


def exercise(case, page, visit, snap, calls, mobile):
    if case == "inbox":
        visit("/admin/ai-registrations?tab=conversations&session=whatsapp", "#pause-bot-on-reply")
        field = page.get_by_label("Reply to conversation")
        expect(field).to_have_attribute("placeholder", "Reply via WhatsApp…")
        field.fill("Draft for WhatsApp")
        expect(page.locator("#pause-bot-on-reply")).to_be_checked()
        snap("reply")
        check_composer(page, field, mobile, snap, "reply", "#pause-bot-on-reply")
        if page.viewport_size["width"] < 1024:
            page.get_by_label("Back to conversations").click()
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
    elif case == "ops":
        visit("/admin", '[data-testid="page-admin-overview"]')
        queue = page.get_by_role("region", name="Needs action now")
        expect(queue.locator('a[href="/admin/payments"]')).to_contain_text("3")
        expect(queue.locator('a[href="/admin/support"]')).to_contain_text("2")
        header = page.locator('[data-testid="page-admin-overview"] header')
        expect(header.locator('a[href="/admin/book-pilgrim"]')).to_be_visible()
        expect(header.locator('a[href="/admin/bookings"]')).to_be_visible(visible=not mobile)
        expect(page.get_by_text("(70%)", exact=True)).to_be_visible()
        expect(page.locator(".recharts-area-curve").first).to_be_visible()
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
        snap(case)
        if case == "field":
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
    assert len(pending) == 1
    route = pending[0]
    assert route.request.method == "POST" and route.request.post_data_json == expected
    field.fill("Next unsent draft")
    route.fulfill(json={"ok": True})
    expect(button).to_be_enabled()
    expect(field).to_have_value("Next unsent draft")
