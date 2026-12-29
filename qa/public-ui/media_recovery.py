"""Run after node qa/public-ui/fixture.mjs. No external requests or live accounts."""
import mimetypes
import os
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

from check import TEMP, api


def exercise(browser, width, scenario):
    build = (TEMP / "build").resolve()
    ctx = browser.new_context(viewport={"width": width, "height": 850},
                              is_mobile=width < 768, service_workers="block")
    page = ctx.new_page()
    film = "mobile" if width < 768 else "web"
    path = f"/videos/raudah-whatsapp-launch-{film}.mp4"
    source = build / path[1:]
    total = source.stat().st_size
    requests = []
    failed = []
    host = "media.flyraudah.com.ng"
    site = "flyraudah.com.ng"

    def route_request(route):
        req = route.request
        url = urlsplit(req.url)
        if url.path == path:
            start = int(req.headers.get("range", "bytes=0-").split("=")[1].split("-")[0])
            requests.append((url.hostname, start))
            if url.hostname == host and (scenario == "initial" or
                    (scenario == "seek" and start >= 3 * 1024 * 1024)):
                failed.append(start)
                return route.abort()
            with source.open("rb") as stream:
                stream.seek(start)
                body = stream.read(1024 * 1024)
            return route.fulfill(status=206, body=body, content_type="video/mp4", headers={
                "Access-Control-Allow-Origin": "*", "Accept-Ranges": "bytes",
                "Content-Range": f"bytes {start}-{start + len(body) - 1}/{total}",
            })
        if url.hostname != site:
            return route.fulfill(status=204)
        if url.path.startswith("/api/"):
            return route.fulfill(json=api(url, True, False))
        asset = (build / (url.path[1:] or "index.html")).resolve()
        if not asset.is_relative_to(build) or not asset.is_file():
            return route.fulfill(status=404)
        mime = "application/javascript" if asset.suffix == ".js" else mimetypes.guess_type(str(asset))[0]
        route.fulfill(path=asset, content_type=mime or "application/octet-stream")

    ctx.route("**/*", route_request)
    try:
        page.goto(f"https://{site}/")
        video = page.locator("#whatsapp-experience video")
        video.scroll_into_view_if_needed()
        video.evaluate("v => {v.muted=true; window.film=v}")
        assert not requests
        page.get_by_role("button", name="Play Raudah WhatsApp launch film").click()
        page.wait_for_function("film.currentTime > 0.05", timeout=20000)
        assert requests[0][0] == host
        if scenario == "seek":
            assert video.evaluate("v => v.currentSrc") == f"https://{host}{path}"
            video.evaluate("v => {window.target=v.duration*0.75; v.currentTime=target}")
            page.wait_for_function("film.currentTime > target + 0.05", timeout=20000)
        expected = host if scenario == "healthy" else site
        assert video.evaluate("v => v.currentSrc") == f"https://{expected}{path}", requests
        assert bool(failed) == (scenario != "healthy")
        print(width, scenario, "PASS", flush=True)
    finally:
        ctx.close()


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=os.getenv("QA_BROWSER_CHANNEL") or None)
        for width in (1440, 390):
            for scenario in ("healthy", "initial", "seek"):
                exercise(browser, width, scenario)
        browser.close()
