"""Local fixtures only. Keep privileged writes blocked in check.py."""
from playwright.sync_api import expect

CASES = {
    "ops": "Admin overview and shortcuts",
    "field": "Limited ground staff permissions and tasks",
    "desk": "Registration-only staff",
    "workspace": "Standalone EHajj exit",
    "visarow": "Responsive visa records and selection",
    "tags": "ID tag controls",
}


def response(case, path, package):
    staff = case in ("field", "desk")
    return {
        "/api/auth/profile": dict(id="fixture", role="staff" if staff else "admin",
                                  fullName="Test Operator", clerkUserId="fixture-user", accountStatus="active"),
        "/api/admin/staff/my-permissions": dict(permissions=["ground_staff" if case == "field" else "register_pilgrim"], specialties=[]),
        "/api/admin/ground-staff": [],
        "/api/dashboard/admin-overview": dict(totalRevenue=23500000, totalPilgrims=80, activePackages=6,
                                              pendingPayments=3, totalAgents=7, openSupportTickets=2,
                                              revenueByMonth=[]),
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
    if case == "ops":
        visit("/admin", '[data-testid="page-admin-overview"]')
        queue = page.get_by_role("region", name="Needs action now")
        expect(queue.locator('a[href="/admin/payments"]')).to_contain_text("3")
        expect(queue.locator('a[href="/admin/support"]')).to_contain_text("2")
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
            expect(page.get_by_text("NaN slots left", exact=False)).to_have_count(0)
        snap(case)
        if case == "field":
            for task in ("Visas", "Tickets"):
                page.get_by_role("button", name=task, exact=True).first.click()
            snap("tickets")
        visit("/admin/payments", "text=Ask an administrator for access to this page.")
        assert "/api/payments" not in calls
