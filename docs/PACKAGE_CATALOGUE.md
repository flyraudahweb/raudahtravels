# Package publication and acquisition

## Staff checklist

1. In Admin → Packages, leave **Publish package** off while preparing an offer. Use drafts for training. An active package called “Test” is still public.
2. Check the price, tier, departure and return dates, airline, hotel inclusions, room type and supplements. Resolve any amber warnings before advertising. An Economy or Luxury name takes precedence over the generic Standard category in search and on cards.
3. Dated packages use the stored departure **and** return. A day and full English month matching the stored departure in the offer name (for example, **19th January Economy**) identifies this existing convention. Keep that date in the name. Shared Umrah and explicitly linked flights follow the same rule. Other names keep flexible departures.
   - If no matching open flight exists, the package dates remain bookable under the existing payment rules. For inclusions such as “Return Flights” the booking review shows **Flight details pending**. This reserves a package place only. A sold-out flight is different from a missing schedule.
   - Enter the confirmed route, airline, dates and capacity in **Admin → Packages → Flight Schedules**. A shared flight on the matching dates is available to both tiers. Do not move an existing booked flight to another group.
   - For a previous reservation, open **Admin → Pilgrims → main pilgrim → Assign flight**. Check the route, both dates and available seats before confirming. This assigns the group once without changing package, amount paid or price. Adding a schedule alone never assigns previous bookings. Ticket issuance stays separate.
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

No migration is required. Revert the application commit as a unit if needed. A rollback restores the former public inventory and shared-flight behaviour. Recheck public visibility and stop promotion if records are inconsistent.
