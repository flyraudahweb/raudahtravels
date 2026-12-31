# Package publication and acquisition

## Staff checklist

1. In Admin → Packages, leave **Publish package** off while preparing an offer. Use drafts for training. An active package called “Test” is still public.
2. Check the price, tier, departure and return dates, airline, hotel inclusions, room type and supplements. Resolve any amber warnings before advertising. An Economy or Luxury name takes precedence over the generic Standard category in search and on cards.
3. For Umrah, Hajj and packages with tickets, enter an airline before publishing. You can save a draft while waiting.
   - **Existing package** — Go to **Admin → Packages → Add airline** on the card. Check the dates, choose or type an airline and press **Save airline**. Use **Edit airline** to change it. You can also find packages under **Flight Schedules**.
   - **New package** — Enter the departure and return dates once. Add the airline directly below them. Changing dates before any bookings exist carries the airline to the new dates. Make a separate package if travellers already booked and the dates need to change.
   - Use **Add another airline** only when customers may choose between carriers for the same trip. Packages with identical travel dates can have different airlines. Each airline uses the same package place limit. No aircraft seat count, route or flight number is needed. These entries describe intended travel. They do not issue airline tickets or guarantee airline inventory. Older detailed schedules keep any recorded limits.
   - For existing reservations use **Admin → Packages → Assign flights**. Select the airline, check the references and choose whole groups. Review and confirm up to 500 groups per batch. Repeat for other airlines. A conflicting assignment, changed group or insufficient capacity rejects the entire batch.
   - For one family use **Admin → Pilgrims → main pilgrim → Assign flight**. Neither action changes prices or payments.
   - If a flight package has no available airline, it stays out of customer menus and its direct page closes sales. For an existing unpaid reservation, use **Assign flights** before requesting payment. Payment reminders and new checkout links wait until the assigned airline and package dates match.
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

Apply `0037_package_flights.sql` before the application release. It preserves passenger assignments and leaves package flight lists empty for explicit review. Confirm the real airline names first. Existing flight packages will stop selling on the new release until staff add airlines. Pause sales before rolling back the application, retain the additive columns and recheck every channel before reopening. Older code ignores explicit restrictions and can offer unrelated flights if records are inconsistent.
