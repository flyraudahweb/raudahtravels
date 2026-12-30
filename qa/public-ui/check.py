"""Isolated public UI checks. All browser traffic is intercepted, including documents."""
import argparse
import html
import json
import mimetypes
import os
from datetime import datetime, timezone
from pathlib import Path
import shutil
import subprocess
import sys
import traceback
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True  # Keep the test harness from marking a clean checkout dirty.
import travel_cases
import pilgrim_cases
import admin_cases
import agent_cases
from PIL import Image, ImageChops
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[2]
UI = ROOT / "artifacts/raudah-travels"
TEMP = ROOT / "tmp/public-ui"
ORIGIN = "http://localhost:4187"
CHAT = "https://wa.me/15550100100?text=Start%20my%20booking"
SIZES = [(1440, 900), (390, 844), (375, 667)]
PACKAGES = [
    dict(id=key, type=kind, name=name, category=category, season=season,
         isActive=True, status="active", description="Stay in Makkah and Madinah with return flights and ground transfers.",
         price=price, depositAmount=400000, agentDiscount=0, durationDays=10,
         departureDate="2031-01-10", returnDate="2031-01-20", departureCities=["Abuja", "Kano"],
         airlines=["Test Air"], maxCapacity=30, currentBookings=8, isRegistrationClosed=closed,
         inclusions=["Hotel accommodation", "Visa processing", "Transfers"], imageUrl=None, starRating=4)
    for key, kind, name, category, season, price, closed in [
        ("umrah-a", "umrah", "Ramadan Umrah", "premium", "Ramadan", 2400000, False),
        ("hajj-b", "hajj", "Hajj from Kano", "standard", None, 12750000, True),
        ("visa-c", "visa_only", "Umrah Visa", "budget", None, 600000, False)
    ]
]


def api(url, chat, imagery):
    key = url.path
    if key == "/api/packages":
        kind = parse_qs(url.query).get("type", [None])[0]
        return {"packages": [p for p in PACKAGES if not kind or p["type"] == kind]}
    if key.startswith("/api/packages/"):
        return next(p for p in PACKAGES if p["id"] == key.split("/")[-1])
    return {
        "/api/auth/profile": dict(role="user", clerkUserId="fixture-user", accountStatus="active"),
        "/api/public/settings": dict(landing_hero=dict(slideshowEnabled=imagery, aircraftEnabled=imagery)),
        "/api/public/channel-registration": dict(enabled=chat, whatsappEnabled=chat, whatsappUrl=CHAT),
        "/api/ota/config": dict(flightsPublicStatus="live", hotelsPublicStatus="live",
                                multiCityFlightSearchEnabled=True),
        "/api/ota/exchange-rates": dict(sellingRates={}, reference=dict(rates={}, status="stale")),
    }.get(key, {})


def check(ok, reason):
    if not ok:
        raise AssertionError(reason)


def on_screen(locator):
    expect(locator).to_be_visible()
    check(locator.evaluate("""element => {
      const r=element.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;
      return r.left>=-1 && r.right<=innerWidth+1 && element.contains(document.elementFromPoint(x,y));
    }"""), f"Control clipped or covered: {locator}")


# Include private pages, checkout, staff handoffs and external contact controls.
LAUNCH_CASES = ["home", "contact", "catalogue", "detail", "member", "entry",
                "phonecompletion", "registration", "resume", "balance", "return",
                "pass", "documents", "agency", "wallet", "publication", "desk",
                "field", "inbox", "visarow"]


def run_case(browser, build, out, size, case, baseline_only, api_delay_ms=0):
    width, height = size
    mobile = width < 768
    context = browser.new_context(viewport={"width": width, "height": height}, has_touch=mobile,
                                  is_mobile=mobile, reduced_motion="reduce", service_workers="block",
                                  locale="en-GB", timezone_id="Africa/Lagos")
    page = context.new_page()
    page.set_default_timeout(25000)
    if api_delay_ms:
        # Only delay fixture API calls. Asset and transport speeds remain local.
        page.add_init_script("""(() => {
          const original = window.fetch;
          window.fetch = async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : input, location.href);
            if (url.pathname.startsWith('/api/'))
              await new Promise(resolve => setTimeout(resolve, %d));
            return original.call(window, input, init);
          };
        })()""" % api_delay_ms)
    errors = []
    shots = []
    member = case == "member" or case in travel_cases.MEMBERS or case in pilgrim_cases.MEMBERS or case in admin_cases.CASES or case in agent_cases.CASES
    calls = []
    if member:
        page.add_init_script("window.__testMember = true")

    def intercept(route):
        req = route.request
        url = urlsplit(req.url)
        if case == "home" and url.path.endswith(".mp4"):
            errors.append("Launch film downloaded before the visitor clicked play")
            return route.abort()
        if case in admin_cases.CASES and url.netloc == "localhost:4187" and url.path.startswith("/api/") and req.method == "GET":
            calls.append(url.path)
            reply = admin_cases.response(case, url.path, PACKAGES[0], url.query)
            if reply is not None:
                return route.fulfill(json=reply)
        if case in agent_cases.CASES and url.netloc == "localhost:4187" and url.path.startswith("/api/"):
            reply = agent_cases.response(case, req, url.path, calls, PACKAGES[0])
            if reply is not None:
                return route.fulfill(json=reply)
        if case in pilgrim_cases.CASES and url.netloc == "localhost:4187" and url.path.startswith("/api/"):
            reply = pilgrim_cases.response(case, req, url.path, calls, PACKAGES[0])
            if reply is not None:
                return route.fulfill(json=reply)
        if case in travel_cases.CASES and url.netloc == "localhost:4187" and url.path.startswith("/api/ota/"):
            reply = travel_cases.response(case, req.method, url.path, calls)
            if reply is not None:
                return route.fulfill(json=reply)
        if case == "contact" and req.method == "POST" and url.netloc == "localhost:4187" and url.path == "/api/contact":
            return route.fulfill(json={"success": True})
        if req.method != "GET":
            errors.append(f"Unexpected {req.method} {url.path}")
            return route.abort()
        if url.netloc != "localhost:4187":
            if req.resource_type == "image":
                name = "medina-mosque" if "26436662" in url.path else "hero-kaaba"
                return route.fulfill(path=UI / f"src/assets/images/{name}.png", content_type="image/png")
            return route.fulfill(body="", content_type="text/css" if req.resource_type == "stylesheet" else "text/plain")
        if req.resource_type == "media":
            return route.fulfill(status=204)
        if case == "imagery" and url.path == "/api/public/channel-registration":
            return route.fulfill(json=dict(enabled=True, whatsappEnabled=True, whatsappSandbox=True, whatsappUrl=CHAT))
        if url.path.startswith("/api/"):
            return route.fulfill(json=api(url, case != "disabled", case == "imagery"))
        f = (build / ("index.html" if req.resource_type == "document" else url.path[1:])).resolve()
        if not f.is_relative_to(build) or not f.is_file():
            errors.append(f"Missing local asset {url.path}")
            return route.fulfill(status=404)
        mime = "application/javascript" if f.suffix == ".js" else mimetypes.guess_type(str(f))[0]
        return route.fulfill(path=f, content_type=mime or "application/octet-stream")

    context.route("**/*", intercept)
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
    prefix = f"{case}-{width}"
    metrics = {}
    if case == "home":
        page.add_init_script("""
          window.vitals = {};
          // Local interaction sample only. Chrome may omit events under 16 ms.
          if (PerformanceObserver.supportedEntryTypes.includes("event")) {
            new PerformanceObserver(list => {
              for (const entry of list.getEntries())
                if (entry.interactionId)
                  window.vitals.maxInteractionMs = Math.max(window.vitals.maxInteractionMs || 0, entry.duration);
            }).observe({type: "event", durationThreshold: 16, buffered: true});
          }
          if (PerformanceObserver.supportedEntryTypes.includes("layout-shift")) {
            window.vitals.layoutShift = 0;
            new PerformanceObserver(list => {
              for (const entry of list.getEntries())
                if (!entry.hadRecentInput) window.vitals.layoutShift += entry.value;
            }).observe({type: "layout-shift", buffered: true});
          }
          if (PerformanceObserver.supportedEntryTypes.includes("largest-contentful-paint")) {
            new PerformanceObserver(list => {
              window.vitals.largestPaintMs = Math.round(list.getEntries().at(-1).startTime);
            }).observe({type: "largest-contentful-paint", buffered: true});
          }
        """)

    def snap(name):
        page.wait_for_timeout(300)
        file = f"{prefix}-{name}.png"
        page.screenshot(path=out/file, animations="disabled")
        shots.append(file)
        check(page.evaluate("document.documentElement.scrollWidth <= innerWidth"), f"Overflow in {name}")
        if width >= 1440 and case == "home":
            check(page.evaluate("""() => {
              const frame = document.querySelector('#home-hero-heading')?.closest('.max-w-7xl');
              if (!frame || document.querySelector('.raudah-page-width')) return false;
              const {width, left} = frame.getBoundingClientRect();
              return Math.abs(width - 1280) < 2 && Math.abs(left * 2 + width - document.documentElement.clientWidth) < 2;
            }"""), f"Public page must use the centered 80rem layout in {name}")
        if width >= 1440 and case in ("ops", "agency", "pilgrim"):
            # The page frame should use its parent, including when a sidebar is present.
            check(page.evaluate("""() => {
              const frame = document.querySelector('main > .raudah-page-width');
              if (!frame) return false;
              const parent = frame.parentElement, style = getComputedStyle(parent);
              const available = parent.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
              return frame.clientWidth >= Math.min(available, 1792) - 2;
            }"""), f"Unused desktop space in {name}")

    def visit(path, selector):
        page.goto(ORIGIN + path, wait_until="domcontentloaded")
        if mobile:
            page.add_style_tag(content=":root{--raudah-safe-top:44px;--raudah-safe-bottom:34px}")
        page.locator(selector).first.wait_for()
        page.wait_for_timeout(200)

    try:
        if case in admin_cases.CASES:
            admin_cases.exercise(case, page, visit, snap, calls, mobile)
        elif case in agent_cases.CASES:
            agent_cases.exercise(case, page, visit, snap, on_screen, calls, baseline_only, mobile, out)
        elif case in pilgrim_cases.CASES:
            pilgrim_cases.exercise(case, page, visit, snap, on_screen, calls, baseline_only, mobile, out)
        elif case in travel_cases.CASES:
            travel_cases.exercise(case, page, visit, snap, on_screen, calls, baseline_only, mobile, out)
        elif case in ("home", "imagery", "disabled"):
            visit("/", "#home-hero-heading")
            if not baseline_only:
                expect(page.locator('link[rel="canonical"]')).to_have_attribute("href", "https://flyraudah.com.ng/")
            search = page.get_by_role("region", name="Travel booking search")
            expect(search).to_be_visible()
            expect(page.locator('[data-testid="home-hero-images"] img')).to_have_count(
                5 if case == "imagery" and not mobile else 0)
            expect(page.locator('a[href="/app"]')).to_have_count(0)
            snap("header")
            if case == "home":
                metrics = page.evaluate("window.vitals")
                if mobile:
                    menu = page.get_by_test_id("button-mobile-menu")
                    on_screen(menu)
                    menu.click()
                    expect(page.get_by_role("dialog").locator('a[href^="tel:"]')).to_have_count(2)
                    snap("menu")
                    page.keyboard.press("Escape")
                    expect(menu).to_be_focused()
                if not baseline_only:
                    expect(page.locator('[aria-label="Pilgrimage steps"] li')).to_have_count(5)
                    chat = page.get_by_label("Chat on WhatsApp", exact=True)
                    expect(chat).to_have_attribute("href", CHAT)
                    page.get_by_label("Pilgrimage steps").evaluate("el=>el.scrollIntoView({block:'center'})")
                    snap("journey")
                    if mobile:
                        chat.evaluate("el=>el.scrollIntoView({block:'center',behavior:'instant'})")
                    else:
                        page.evaluate("window.scrollTo({top:innerHeight,behavior:'instant'})")
                    on_screen(chat)
                    snap("chat")
                    page.evaluate("window.scrollTo({top:0, behavior:'instant'})")
                expect(page.locator('#whatsapp-experience a[href^="https://wa.me"]')).to_have_attribute("href", CHAT)
                video = page.locator("#whatsapp-experience video")
                expect(video).to_have_attribute("preload", "none")
                film = "mobile" if mobile else "web"
                expect(video.locator("source").last).to_have_attribute("src", f"/videos/raudah-whatsapp-launch-{film}.mp4")
                check(video.evaluate("v=>!v.autoplay && v.paused"), "Video autoplays")
                search.get_by_role("button", name="Departure dates").click()
                expect(page.locator(".rdp-month")).to_have_count(1 if mobile else 2)
                snap("calendar")
                page.keyboard.press("Escape")
                search.get_by_role("button", name="Hotels", exact=True).click()
                search.get_by_role("button", name="Check-in and Check-out dates").click()
                expect(page.locator(".rdp-month")).to_have_count(1 if mobile else 2)
                page.keyboard.press("Escape")
                search.get_by_role("button", name="Packages", exact=True).click()
                expect(page.get_by_test_id("landing-packages-panel")).to_be_visible()
                page.locator("#raudah-app-heading").evaluate("el=>el.scrollIntoView({block:'center'})")
                snap("services")
                metrics["maxInteractionMs"] = page.evaluate("window.vitals.maxInteractionMs ?? null")
            elif case in ("disabled", "imagery") and not baseline_only:
                expect(page.locator("#whatsapp-experience")).to_contain_text("Feature preview")
                expect(page.locator('#whatsapp-experience a[href^="https://wa.me"], a[aria-label="Chat on WhatsApp"]')).to_have_count(0)
        elif case == "catalogue":
            visit("/packages", "article")
            expect(page.locator("article")).to_have_count(3)
            snap("list")
            if not baseline_only:
                query = page.get_by_role("searchbox", name="Search packages")
                query.fill("kAnO  HAJJ")
                expect(page.locator("article")).to_have_count(1)
                expect(page.locator("article")).to_contain_text("Hajj from Kano")
                query.fill("not-a-real-departure")
                expect(page.locator("article")).to_have_count(0)
                page.get_by_role("button", name="Clear filters", exact=True).click()
                expect(query).to_have_value("")
                expect(page.locator("article")).to_have_count(3)
                shortcuts = page.get_by_role("group", name="Quick filters")
                expect(shortcuts.get_by_role("button")).to_have_count(5)
                check(shortcuts.evaluate("el=>el.scrollWidth<=el.clientWidth+1"), "Quick filters require scrolling")
                for shortcut in shortcuts.get_by_role("button").all():
                    on_screen(shortcut)
                    check(shortcut.evaluate("el=>el.offsetWidth>=44 && el.offsetHeight>=44"), "Small tap target")
                shortcuts.get_by_text("Ramadan").click()
                expect(page.locator("article")).to_have_count(1)
                page.get_by_role("group", name="Quick filters").get_by_text("All", exact=True).click()
            if mobile:
                page.get_by_role("button", name="Filters", exact=True).click()
                panel = page.get_by_role("dialog")
                snap("filters")
            else:
                panel = page.locator("aside")
            panel.get_by_role("combobox").click()
            page.get_by_role("option", name="Visa Only").click()
            if mobile:
                panel.get_by_role("button", name="Show packages").click()
            expect(page.locator("article")).to_have_count(1)
            expect(page.locator("article")).to_contain_text("Umrah Visa")
            if not baseline_only:
                shortcuts.get_by_text("All", exact=True).click()
                expect(page.locator("article")).to_have_count(3)
        elif case in ("detail", "member", "closed"):
            key = "hajj-b" if case == "closed" else "umrah-a"
            visit(f"/packages/{key}", "main h1")
            if not baseline_only and case == "closed":
                expect(page.locator('meta[name="robots"]')).to_have_attribute("content", "noindex, nofollow")
            elif not baseline_only:
                expect(page.locator('link[rel="canonical"]')).to_have_attribute("href", "https://flyraudah.com.ng/packages/umrah-a")
                expect(page).to_have_title("Ramadan Umrah | Raudah Travels & Tours")
                structured = json.loads(page.locator('script[type="application/ld+json"]').text_content())
                check(structured["mainEntity"]["@type"] == "TouristTrip" and structured["name"] == "Ramadan Umrah", "Incorrect package metadata")
            snap("top")
            if member:
                on_screen(page.get_by_role("button", name="Test account"))
                check(page.locator("header.raudah-public-header").evaluate("el=>getComputedStyle(el).zIndex") == "40"
                      or baseline_only, "Header competes with dialog layer")
            links = page.locator('a[href*="/dashboard/book/"]')
            expect(links).to_have_count(0 if case == "closed" else 2)
            if case != "closed":
                href = "/dashboard/book/umrah-a"
                for link in links.all():
                    expect(link).to_have_attribute("href", href if member else "/sign-in?redirect_url=" + href)
                expect(page.locator("main table tbody tr")).to_have_count(4)
                if mobile:
                    on_screen(page.get_by_label("Package booking").get_by_role("link"))
                if case == "detail":
                    page.locator("main table").evaluate("el=>el.scrollIntoView({block:'center'})")
                    snap("policy")
                    if not baseline_only:
                        page.locator("main summary").first.click()
                        expect(page.locator("main table")).not_to_be_visible()
                        page.locator("main summary").first.click()
                        expect(page.locator("main table")).to_be_visible()
        else:
            visit("/"+case, "h1")
            snap("info")
            if case == "contact" and not baseline_only:
                form = page.locator("form").filter(has=page.locator("textarea"))
                form.locator("input").first.fill("QA Traveller")
                form.locator("textarea").fill("Private booking question")
                form.get_by_text("Send enquiry").click()
                expect(form.get_by_role("alert")).to_be_visible()
                form.locator('input[type="email"]').fill("qa@example.com")
                form.get_by_text("Send enquiry").click()
                expect(page.get_by_role("link", name="Open WhatsApp")).to_have_attribute("href", "https://wa.me/2348035378973")
            if case == "privacy" and not baseline_only:
                expect(page.locator('main a[href="mailto:contact@flyraudah.com.ng"]')).to_be_visible()
            if case == "terms" and not baseline_only:
                expect(page.get_by_text("full outstanding balance", exact=False)).to_be_visible()
    except Exception as exc:
        frame = traceback.extract_tb(exc.__traceback__)[-1]
        errors.append((str(exc) or f"{type(exc).__name__} at {Path(frame.filename).name}:{frame.lineno} · {frame.line}")[:1000])
        if not page.is_closed():
            failure = prefix+"-failure.png"
            page.screenshot(path=out/failure, timeout=5000)
            shots.append(failure)
    finally:
        context.close()
    return dict(case=case, size=size, errors=errors, screenshots=shots, metrics=metrics)


def report(out, results, revision, baseline, baseline_only):
    failed = sum(bool(r["errors"]) for r in results)
    title = f"FlyRaudah public UI · {revision} · {len(results)-failed}/{len(results)} passed"
    hints = {
        **travel_cases.CASES,
        **pilgrim_cases.CASES,
        **agent_cases.CASES,
        **admin_cases.CASES,
        "home": "Home.tsx · Navbar.tsx · TravelSearchForm.tsx",
        "catalogue": "Packages.tsx · PackageCard.tsx",
        "detail": "PackageDetail.tsx · PackageCancellationPolicy",
        "member": "PackageDetail.tsx · Navbar.tsx · packageBookingHref",
        "closed": "PackageDetail.tsx · registration availability",
        "disabled": "Home.tsx · WhatsAppLaunchSection.tsx",
        "imagery": "Home.tsx · desktop imagery settings",
    }
    markup = ['''<!doctype html><html lang="en"><meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>FlyRaudah UI checks</title>
        <style>
          *{box-sizing:border-box} body{font:15px/1.5 system-ui;background:#f6f8fe;color:#1c1f66;max-width:1140px;margin:auto;padding:16px}
          header{padding:24px;border-radius:20px;background:linear-gradient(120deg,#12145c,#2d3199);color:white}
          h1{margin:0;font-size:clamp(22px,3vw,32px);line-height:1.25}p{margin:8px 0}
          section,nav{padding:16px;background:white;margin:16px 0;border-radius:16px;border:1px solid #dce3f0}
          nav{display:grid;grid-template-columns:minmax(95px,1.5fr) repeat(3,1fr);gap:5px;align-items:center;font-size:14px}
          nav a{padding:5px;text-align:center;border-radius:8px;background:#eef0ff;text-decoration:none;font-weight:600}
          nav a:hover{outline:2px solid #2d3199}section:target{border:2px solid #2d3199}
          section>a{float:right}a{color:#2d3199}.fail,pre{background:#fff1ea;color:#a12000}
          pre{white-space:pre-wrap;overflow-wrap:anywhere;padding:12px}small{display:block;color:#475569}
          .pair{display:inline-flex;flex-wrap:wrap;vertical-align:top;gap:8px;margin:12px 8px 4px 0}
          .pair a{width:min(231px,100%);font-size:13px}img{display:block;width:100%;border:1px solid #dce3f0;border-radius:8px}
        </style><header>''',
        '<h1>'+html.escape(title)+'</h1>',
        '<p>Simulated visitors and packages. Select a result to inspect its screenshots.</p>',
        '<p>Run '+html.escape(out.name)+'</p>']
    if baseline_only:
        markup.append('<b>Reference capture only. Some checks skipped.</b>')
    if baseline:
        markup.append('<p>Compared with '+html.escape(baseline.name)+'. Inspect image changes before treating them as defects.</p>')
    markup.append('</header><nav id="checks"><b>Scenario</b>')
    markup.extend(f'<b>{w} × {h}</b>' for w, h in SIZES)
    for case in dict.fromkeys(r["case"] for r in results):
        markup.append(f'<b>{case.capitalize()}</b>')
        for w, _ in SIZES:
            entry = next((r for r in results if r["case"] == case and r["size"][0] == w), None)
            if not entry:
                markup.append('<span>—</span>')
            elif entry["errors"]:
                markup.append(f'<a class="fail" href="#{case}-{w}">Fail</a>')
            else:
                markup.append(f'<a href="#{case}-{w}">Pass</a>')
    markup.append('</nav>')
    for r in results:
        r["changes"] = {}
        case = r["case"]
        r["inspect"] = hints.get(case, f"pages/public/{'FAQ' if case == 'faq' else case.capitalize()}.tsx")
        markup.append(f'<section id="{case}-{r["size"][0]}"><a href="#checks">Results ↑</a>'
                      f'<b>{case.capitalize()} · {r["size"][0]} × {r["size"][1]} · {"FAIL" if r["errors"] else "PASS"}</b>')
        markup.append('<small>Where to look · '+html.escape(r["inspect"])+'</small>')
        if r["errors"]:
            markup.append('<pre>'+html.escape("\n".join(r["errors"]))+'</pre>')
        if r.get("metrics"):
            markup.append(f'<p>Initial render in this test browser · {html.escape(str(r["metrics"]))}</p>')
        for name in r["screenshots"]:
            markup.append('<div class="pair">')
            label = name.removesuffix(".png")
            if baseline and (baseline/name).is_file():
                with Image.open(out/name) as new, Image.open(baseline/name) as old:
                    if old.size == new.size:
                        histogram = ImageChops.difference(old.convert("RGB"), new.convert("RGB")).convert("L").histogram()
                        diff = round(100*sum(histogram[16:])/(new.width*new.height), 2)
                        r["changes"][name] = diff
                        label += f" · {diff}% changed"
                        if diff > 0:
                            shutil.copyfile(baseline/name, out/("before-"+name))
                            markup.append(f'<a href="before-{name}"><img loading="lazy" src="before-{name}" alt="Before {name}">Before · {name}</a>')
            markup.append(f'<a href="{name}"><img loading="lazy" src="{name}" alt="{name}">{label}</a></div>')
        markup.append("</section>")
    markup.append("</html>")
    (out/"index.html").write_text("\n".join(markup), encoding="utf8")
    (out/"report.json").write_text(json.dumps(dict(revision=revision, baseline_only=baseline_only,
        baseline=baseline.name if baseline else None, failures=failed, checks=results), indent=2), encoding="utf8")
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf8") as summary:
            print("##", title, file=summary)
            for row in results:
                if row["errors"]:
                    print(f'- {row["case"]} at {row["size"][0]} px failed. Check {row["inspect"]}.', file=summary)
            print("Download the public-ui artifact and open index.html for screenshots and errors.", file=summary)
    print(title, out/"index.html")
    return failed


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--engine", choices=("chromium", "webkit"), default="chromium")
    cli.add_argument("--launch-only", action="store_true", help="Check the launch journeys in isolation")
    cli.add_argument("--api-delay-ms", type=int, default=0, help="Delay each simulated API fetch")
    cli.add_argument("--portals-only", action="store_true", help="Pilgrim, agent and staff acceptance checks")
    cli.add_argument("--pilgrim-only", action="store_true", help="Only exercise the pilgrim journey")
    cli.add_argument("--travel-only", action="store_true", help="Only exercise the app and OTA journeys")
    cli.add_argument("--channels-only", action="store_true", help="Channel desk, settings and team chat")
    cli.add_argument("--admin-only", action="store_true", help="Check admin and staff workspaces")
    cli.add_argument("--agent-only", action="store_true", help="Check the agent portal only")
    cli.add_argument("--compare", type=Path, help="Earlier report folder")
    cli.add_argument("--baseline-only", action="store_true", help="Capture pre-redesign references without new UI assertions")
    args = cli.parse_args()
    if not 0 <= args.api_delay_ms <= 5000:
        cli.error("Expected 0–5000 ms")
    if args.launch_only and any((args.portals_only, args.pilgrim_only, args.travel_only,
                                  args.channels_only, args.admin_only, args.agent_only, args.baseline_only)):
        cli.error("--launch-only requires the complete launch checks")
    revision = subprocess.check_output(["git", "rev-parse", "--short=12", "HEAD"], cwd=ROOT, text=True).strip()
    if subprocess.check_output(["git", "status", "--porcelain", "--", "artifacts/raudah-travels", "qa/public-ui"], cwd=ROOT):
        revision += "-dirty"
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    if args.launch_only or args.engine != "chromium" or args.api_delay_ms:
        revision += f"-{args.engine}-{args.api_delay_ms}ms" + ("-launch" if args.launch_only else "")
    out = TEMP/"reports"/f"{stamp}-{revision}"
    out.mkdir(parents=True)
    if args.compare and not (args.compare/"report.json").is_file():
        cli.error("Expected a prior report folder containing report.json")
    subprocess.run(["node", str(Path(__file__).with_name("fixture.mjs"))], cwd=ROOT, check=True)
    results = []
    with sync_playwright() as pw:
        browser = (pw.webkit.launch() if args.engine == "webkit" else
                   pw.chromium.launch(channel=os.environ.get("QA_BROWSER_CHANNEL") or None))
        try:
            cases = [] if args.travel_only else ["home", "catalogue", "detail", "member", "closed", "disabled",
                                                 "imagery", "about", "contact", "faq", "privacy", "terms"]
            for size in SIZES:
                scenarios = (LAUNCH_CASES if args.launch_only else admin_cases.CHANNEL_CASES if args.channels_only else admin_cases.CASES if args.admin_only else agent_cases.CASES if args.agent_only else pilgrim_cases.CASES if args.pilgrim_only
                             else [*pilgrim_cases.CASES, *agent_cases.CASES, *admin_cases.CASES] if args.portals_only
                             else [*cases, *travel_cases.CASES] if args.travel_only
                             else [*cases, *travel_cases.CASES, *pilgrim_cases.CASES, *agent_cases.CASES, *admin_cases.CASES])
                for case in scenarios:
                    if case == "pass" and args.baseline_only:
                        continue
                    try:
                        row = run_case(browser, (TEMP/"build").resolve(), out, size, case, args.baseline_only, args.api_delay_ms)
                    except Exception as exc:
                        row = dict(case=case, size=size, errors=[str(exc)[:1000]], screenshots=[])
                    results.append(row)
                    print(size[0], case, row["errors"] or "PASS", flush=True)
        finally:
            browser.close()
            failed = report(out, results, revision, args.compare, args.baseline_only)
    return int(bool(failed))


if __name__ == "__main__":
    sys.exit(main())
