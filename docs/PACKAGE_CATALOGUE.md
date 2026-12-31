# Package publication and acquisition

## Staff checklist

1. In Admin → Packages, leave **Publish package** off while preparing an offer. Use drafts for training. An active package called “Test” is still public.
2. Check the price, tier, departure and return dates, airline, hotel inclusions, room type and supplements. Resolve any amber warnings before advertising. An Economy or Luxury name takes precedence over the generic Standard category in search and on cards.
3. Open **Admin → Packages → Create package** or edit a package. For Umrah, Hajj and ticket packages, select confirmed flights before publishing. Save a draft if schedules are not ready.
   - Enter the actual departure and return dates. Under **Confirmed flights**, choose a matching schedule or create one with the airline, both routes and allocated seat count. Supply flight numbers to distinguish separate departures on the same airline and route. Different flights can run on the same dates.
   - Reuse a saved schedule for Economy and Luxury when they draw from one allocation. Separate records have separate seat limits. The system tracks round-trip allocations, not live supplier inventory or overlapping individual flight legs.
   - Open **Flight Schedules** to pause new bookings on a shared flight or adjust capacity. Existing travellers retain their assignment. Check every linked package before changing a shared limit.
   - For existing reservations use **Admin → Packages → Assign flights**. Choose a flight, filter by reference, check origins and select groups manually or choose **Select groups that fit**. Review and confirm up to 500 groups per batch. Repeat for other flights. Check unspecified cities before confirming. A conflicting assignment, changed group or insufficient seats rejects the entire batch.
   - For one family use **Admin → Pilgrims → main pilgrim → Assign flight**. Neither action issues tickets or changes booking prices or payments.
4. Publish and verify the signed-out list, detail page, price, city or airline search and messaging menus. For closed sales, check the countdown on the detail page. Do not submit a live payment as a test.
5. Uncheck **Publish package** to withdraw an offer. Restoring an archive creates a draft. A concurrent publication change may require refreshing and reopening the editor. Existing booking history is retained.

## Visibility

| State | Catalogue and public detail | Sitemap | New bookings |
| --- | --- | --- | --- |
| Draft, inactive or archived | Hidden | Excluded | Rejected |
| Published, open | Visible | Eligible | Subject to availability and channel rules |
| Expired, disable | Hidden | Excluded | Rejected |
| Expired, closed badge or both | Visible with registration closed | Excluded | Rejected |

Publication uses both `status = active` and `isActive = true`. API integrations should send both flags explicitly. Older create requests that omit them still use the legacy defaults. Authorised staff may fetch current and archived inventory. Search metadata refreshes on changes in the serving process. Other instances can retain the previous catalogue for up to 30 seconds. External search indexes refresh separately.

A zero package capacity has no overall limit. A zero flight capacity is sold out. WhatsApp and Telegram also respect the registration allowlist, group size and seat checks. Sold-out packages may still have a public information page.

## Checks before acquisition

The 30 December 2026 read-only catalogue review found four active offers. All listed ten places. The only shared flight was Kano–Jeddah on 5–19 January 2027. None of the four advertised windows match it. Add or confirm schedules before promotion. Three records have inconsistent hotel details. The customer UI suppresses the conflicting general star badge. Staff must verify the underlying contracts.

| Advertised dates (2027) | Tier | Base NGN | Rating field | Makkah inclusion |
| --- | --- | ---: | ---: | ---: |
| 19 Jan–2 Feb | Economy | 2,700,000 | 4 | 3 |
| 19 Jan–2 Feb | Luxury | 3,000,000 | 5 | 4 |
| 2–16 Feb | Economy | 2,700,000 | 5 | 3 |
| 2–16 Feb | Luxury | 3,000,000 | 5 | 5 |

Saved claims disagree on customer totals. Obtain dated evidence for volumes, ratings, company registration, licences, outcomes and testimonials before publishing. The [NAHCON Umrah register](https://nahcon.gov.ng/umrah-licensed-companies/) includes a historical entry ending in 2023. The [Hajj company list](https://nahcon.gov.ng/licensed-tour-companies/) also names Raudah. Neither alone establishes current authorisation for the advertised season. Existing internal values are retained.

## Verification and rollback

Run the protected UI suites, public-site, OTA, registration and schedule delivery tests with the isolated database. Run `python -B qa/public-ui/check.py` with Chrome configured. Check the registration case at 390×844 and 375×667 for a single booking, payment initialisation, verification and receipt link. These synthetic completions measure the test journey only. Record actual customer conversion separately if approved analytics are available.

Apply `0037_package_flights.sql` before the application release. It preserves passenger assignments and leaves package flight lists empty for explicit review. Prepare real schedules first. Existing flight packages will stop selling on the new release until staff attach confirmed flights. Pause sales before rolling back the application, retain the additive columns and recheck every channel before reopening. Older code ignores explicit restrictions and can offer unrelated flights if records are inconsistent.
