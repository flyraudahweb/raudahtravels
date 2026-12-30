# OTA and mobile API launch readiness

## Phase 7 · 30 December 2026

**Release decision — keep public flights and hotels on Coming soon.** The production configuration returned both searches and all checkout flags disabled. The Neon supplier constraint already includes Travelport flights and hotels. The isolated test database now runs migrations 0026 and 0028 as well. No production migration is needed for this change.

| Supplier and product | Evidence from the supplier's test environment | Outstanding checks |
| --- | --- | --- |
| Duffel Air | A refundable Duffel Airways fare was refreshed, bought with the test balance and retrieved with an electronic ticket. Cancellation was confirmed, the order showed cancelled, and the refund matched the quote. | FlyRaudah Paystack test payment, signed events, timeout recovery and customer refund reconciliation |
| Duffel Stays | Search returned HTTP 403 with the test account. | Confirm Stays entitlement and repeat the full hotel flow |
| Travelport Air | Pre-production search and AirPrice succeeded. One JFK to LAX fare moved from GBP 120.22 to GBP 120.70 on refresh. | Confirm authorised test inventory, ticketing and settlement arrangement, then demonstrate issue, retrieval, cancellation and refund |
| Travelport hotels | Makkah search returned nine priced properties. Availability returned 20 rates at one hotel. Its first quote matched. | Confirm test guarantee/payment arrangement, voucher, cancellation and refund |
| Nuitee Air and hotels | Simulated service responses only | Stage both products separately and verify the account-card debit for each |
| Bilalsadasub Air | Simulated supplier checks only | Verify wallet debit, ticket PDF, exception handling and servicing with a sandbox key |

### Staging acceptance for each supplier and product

1. Use an isolated database, synthetic travellers, a staging HTTPS callback and a test-only Paystack merchant. Check the stored gateway setting as well as the environment. The saved shared key takes precedence over `PAYSTACK_SECRET_KEY`. For dedicated test accounts use `NUITEE_PAYSTACK_TEST_SECRET_KEY`, `BILALSADASUB_PAYSTACK_TEST_SECRET_KEY` or `TRAVELPORT_PAYSTACK_TEST_SECRET_KEY`. Use `NUITEE_TEST_API_KEY` and `BILALSADASUB_TEST_API_TOKEN` for the respective sandboxes. Keep credentials out of reports.
2. Set the product to test mode in staging. Check the matching Paystack window in OTA diagnostics. A successful settings check does not certify a purchase. Confirm search, refresh, price, taxes, dates, party size and cancellation terms. Refuse the old total if a fare changes.
3. Pay once in staging. Deliver the verification callback twice, including a concurrent replay. Compare the gateway reference, amount, currency, booking ID and supplier record. Expect exactly one verified customer payment and one purchase. Verify delivery and retrieval in My Trips on desktop and mobile.
4. For a timeout after submission, reconcile the original reservation instead of ordering again. A Travelport locator alone does not prove ticketing. Missing tickets stay under review. Automatic retrieval runs for up to a day for eligible holds, with no further purchase. A missing hotel confirmation number requires review. For manual recovery, match flight booking metadata or hotel property, dates and guests, plus the paid quote.
5. Cancel only a designated refundable test reservation. Verify supplier cancellation, then separately verify the refund against the original Paystack transaction. Escalate ticketed and NDC cancellations to the supplier. Keep the case open until both sides reconcile.
6. Pause one supplier. Check that its unpaid drafts cannot start payment, that existing paid records remain available, and another enabled supplier still works. Record the run date, release, product, mode and redacted evidence before authorising sales for that product alone.

References include [Duffel test mode](https://duffel.com/docs/api/overview/test-mode/duffel-airways), [Travelport ticketing](https://support.travelport.com/webhelp/JSONAPIs/Airv11/Content/Air11/Ticketing/TicketingGuide.htm), [Travelport held GDS cancellations](https://support.travelport.com/webhelp/JSONAPIs/Airv11/Content/Air11/Book/APIRef_ReservationCancelGDS.htm) and [Paystack payment sessions](https://paystack.com/docs/api/integration/).

## Historical review — 8 November 2026

The deployed OTA is in test mode with flight search enabled, hotel search and online checkout disabled, and travel support contacts blank. Both deployed webhook receivers report storage ready and signing unconfigured. The configured Duffel test credential returned 66 LOS–LHR offers. A Stays search returned HTTP 403 and the listed test webhook is inactive. These checks created no reservations or payments.

- Stays confirmations, refreshes and reconciliation now validate the booked rate under the accommodation against the checkout's amount and currency. Duffel quotes and bookings expose totals at different levels. [Stays booking schema](https://duffel.com/docs/api/v2/bookings/get-booking)
- A Duffel `202 Accepted` purchase remains in review and retains the provider request ID for support. The checkout ID also travels as the client correlation ID. Signed events can resolve an accepted request without submitting a second purchase. Cancelled bookings stay cancelled when a later supplier read shows stale confirmed data. [Creation response handling](https://duffel.com/docs/api/overview/response-handling/order-and-booking-creation)
- The Paystack redirect must match the checkout reference. Hotel checkout rechecks that the quote can still be paid online before starting the Paystack transaction. An explicitly unpaid flight order stays out of confirmed state. Flight confirmation emails include the airline reference, segment times and operating carriers. [Paystack Transaction API](https://paystack.com/docs/api/transaction/#initialize) and [Duffel Orders](https://duffel.com/docs/api/v2/orders/create-order)
- Live checkout requires a live webhook signing secret. In Admin → OTA, save the secret, send a signed ping, activate the live webhook, and verify the required booking, failure, cancellation and schedule-change events before enabling sales.

Deploy the fixes, configure a travel support email and approved selling rates, and complete staging payment-to-confirmation and recovery tests with matching test credentials. For live sales, activate the Duffel account, create a live read/write token, fund Duffel Balance and verify matching live Paystack credentials and callbacks. Enable only the channels that pass acceptance. Hotel sales also need confirmed Stays access. These fixes require no OTA migration. [Duffel launch guide](https://duffel.com/guides/getting-started)

## Prior review — 5 November 2026

The service is **not ready for live purchases**. Fresh public deployment checks returned readiness 200 and confirmed test mode, flight search enabled, hotels/checkout disabled and blank travel support contacts. Both test/live webhook receivers report storage ready but no signing secret. Read-only provider checks confirmed the existing test webhook is inactive and hotel search still returns 403.

Direct database inspection could not connect during this review. The migration/schema and live-Paystack observations below remain the last successful checks from 30 October; they were not independently reconfirmed on 5 November. A ready HTTP response confirms the deployed core readiness checks, not every optional table, provider product or funded payment path. Do not rerun migrations merely because this inspection failed.

New fixes prepared locally in this review:

- **Concurrent settings saves:** two simultaneous changes could overwrite newer pricing or an encrypted credential. Saves now compare the original stored settings snapshot atomically, returning 409 on conflict. Refresh/review before retrying; no schema migration required. This protects overlapping backend saves, not intentional overwrites submitted later from a stale browser form.
- **Supplier refresh integrity:** a response with the expected supplier ID but a different checkout metadata value, total, currency or mode could replace saved itinerary data. Refresh now checks these bindings before updating. A supplier-authorised fare adjustment needs operator review rather than silent acceptance.
- **Reconciliation mode:** manual and webhook reconciliation now reject supplier records explicitly marked for the opposite test/live mode.
- **Refund emails:** a completed refund could receive no email after a prior cancellation notification. Verified full refunds now reset notification delivery and are included in email maintenance. Cancellation emails explicitly distinguish cancellation from refund completion.

Production steps, in order:

1. Deploy the reviewed fixes and the pending admin Api Provider naming changes.
2. Configure an approved support email in super-admin OTA Settings → Support; save and review selling FX rates, fees and margins against actual provider/payment/FX costs.
3. Create/use a separate staging service with matching test payment and provider credentials. Recheck stored Paystack mode; do not overwrite shared live payment settings to conduct tests.
4. Obtain Stays access from the API Provider if hotel booking is part of launch; validate supported prepaid rates and guest/room flows.
5. Install the matching webhook signing secret on the intended deployment, verify a signed ping and activate the existing endpoint. Preserve the hosting encryption key.
6. Complete real-session staging purchase/refund/notification acceptance, including duplicate callbacks, concurrent requests, expired offers and interrupted supplier calls. Verify that unknown reservation outcomes are reconciled without a repeated purchase.
7. Before live activation, verify live product access, matching live credentials, supplier funding, transactional email delivery, worker uptime, backup/restore, edge throttling, monitoring and operator reconciliation ownership.

The native mobile app remains a starting point. /app login/signup use Clerk and need verification on a real device with a real session. Result and checkout actions continue into the existing web flow. Push, infant fares, paid extras and self-service changes and cancellations remain outside the supported release scope. Nigerian domestic inventory beyond the current provider still needs an approved supplier integration if required for launch.

Final local verification: **153 tests passed across 14 suites**, workspace/mobile-client TypeScript checks passed, both API/frontend production builds passed and diff checks passed. The separate registration integration suite was excluded because of its known Windows setup/cleanup issue. The first broad run hit the disposable PostgreSQL setup timeout; the fresh rerun passed. New race tests also caught a JSON-versus-JSONB comparison error in the initial fix; the final guard explicitly casts the existing JSON column and passes the integration test. Existing nonfatal frontend sourcemap, NODE_ENV and large-chunk warnings remain.

Current verification results are recorded in `.ai/ota-progress.md`. These are source and regression fixes, not proof of zero vulnerabilities or successful production ticket issuance. No live payment, reservation, account creation or production configuration was performed during this review.

## Historical verification — 30 October 2026

Verified 2026-10-30 through source review, read-only database inspection, public deployed endpoint checks and Duffel test-account discovery requests. No customer profile, booking, payment, refund, webhook activation or hosting setting was changed.

## Working now

- Deployed `GET /api/healthz`: 200.
- Deployed `GET /api/readyz`: 200, ready.
- Deployed `GET /api/ota/config` and `GET /api/ota/v1/capabilities`: 200. Mode test, flight search enabled, hotel search and online checkout disabled.
- Deployed `GET /api/ota/v1/places?q=Lagos`: 200, 15 suggestions.
- Deployed `POST /api/ota/v1/flights/search`: LOS–LHR, one adult, departure 35 days ahead returned 200 and 76 sandbox offers, all with positive integer server-priced NGN totals. These are test offers, not proof of production ticket issuance or Nigerian domestic coverage.
- Unauthenticated `GET /api/ota/v1/me`: 401 as required.
- `GET /api/ota/v1/admin/settings`: 404; operator routes are not exposed through the mobile customer surface.
- Configured project database contains the OTA booking, audit, payment-job, supplier-inbox and API-key tables, including booking revision and refresh-attempt columns. No missing OTA migration was detected through 0012. Deployed receiver independently reports storage ready.
- Approved NGN selling-rate map contains NGN, USD, GBP, EUR, SAR and AED.

## Blocking hotel booking

- A discovery-only request to `/stays/search` using the supplied Duffel test credential returned **403**, without creating a reservation. This credential currently cannot perform the tested Stays search; confirm organisation/product entitlement with Duffel.
- Hotel search is disabled in saved OTA settings. Enable only after Stays access and the search → rates → quote → booking workflow have been validated in the intended environment.
- The current implementation supports prepaid balance-funded Stays rates, not every possible hotel payment model.

## Blocking flight/hotel payments

- OTA/Duffel are in **test** mode; the configured Paystack secret is **live**. Existing validation correctly refuses this combination for sales.
- Online checkout is disabled.
- Travel support email and phone are blank. A support email is required by sales validation; configure an operator-approved address rather than inventing one.
- Choose a separate staging environment with matching test provider/payment settings for purchase acceptance. Do not replace the shared site's working live Paystack settings to test OTA.
- Live release needs a live Duffel credential, relevant product entitlement, adequate provider funds, matching live Paystack settings and completed staging acceptance. Test search success does not verify these.

## Blocking supplier webhook delivery

- The existing Duffel test webhook is present and **inactive**.
- Deployed receiver `GET /api/ota/duffel/webhook/test` returns 200, `storageReady: true`, `signatureConfigured: false`.
- The corresponding secret and webhook ID are present in private local environment configuration but are not installed on the deployed receiver.
- Install the matching secret on hosting, preserving the existing `SETTINGS_ENCRYPTION_KEY`. Alternatively save through super-admin settings only when the deployed encryption key is known to be correct. Do not guess or replace that encryption key, or create a duplicate webhook to work around this issue.
- Send a ping, wait for a signature-verified delivery and then activate using the super-admin controls. Verify worker processing and customer updates afterwards.

## Code fixes prepared in this review

- Super-admin Check connections now distinguishes missing PostgreSQL tables/columns from connectivity/permission failures; it no longer directs operators to rerun migrations for every database failure.
- Diagnostics include optional API-key storage, current mode/switches, callback origin, support contact, signing-secret presence and payment-mode matching. They explicitly distinguish accepted flight credentials from Stays entitlement and purchase funding.
- Hosted callback validation now requires a complete HTTPS origin. Malformed URLs, embedded credentials, paths, queries and fragments are rejected when enabling sales, creating checkout and initializing payment. Payment initialization uses the validated origin.
- Added regression coverage for these diagnostics, super-admin access, secret redaction and invalid callback handling.
- These code fixes are local until committed/pushed and successfully deployed. They do not change any hosting or supplier settings.

## Mobile implementation still required

The customer API, OpenAPI contract and client starter are implemented. A finished native app is not included. Implement Clerk sign-in and verified-profile bootstrap, secure token storage, screens and account isolation, hosted-payment browser return/resume, saved booking recovery and actual iOS/Android acceptance.

First-party mobile customers use Clerk session JWTs. The optional super-admin-created search keys are for trusted servers, not mobile binaries and not customer booking access.

The API reports multi-city availability based on the enabled flight suppliers. Infant fares, ancillary sales, native push and self-service exchanges and cancellations are outside API scope. Customers use support requests for changes and cancellations.

No Tiqwa, Wakanow or other Nigerian domestic supplier integration has been implemented. Supplier research is separate from current functionality. Confirm an account, contract, exact airline coverage and API specification before adding an adapter.

## Acceptance still outstanding

1. Signed-in deployed web/mobile profile bootstrap, owner-only bookings and denied cross-account/operator access with real sessions.
2. Matching-mode staged payment → verified payment → exactly one supplier purchase → issued ticket/hotel confirmation → customer document retrieval.
3. Declines, duplicate callbacks, concurrent attempts, stale quotes, price changes, process interruption and unknown supplier outcomes. Never retry an uncertain supplier purchase automatically.
4. Verified supplier events, worker recovery, booking updates, notification/email delivery and support response.
5. Staged cancellation/refund reconciliation. A cancelled supplier booking must not be displayed as a completed customer refund without payment evidence.
6. Confirmed operating support contacts, reconciliation procedures and suitable edge throttling.

## Local verification

- 145 tests passed across 13 suites, covering OTA integration, mobile contracts/client assets, UI state/navigation, worker isolation, payment proofs, signatures, FX and related connection/extraction behaviour.
- The existing registration integration suite was excluded because of its separately documented Windows setup/cleanup issue; this is not a claim that every repository test passed.
- The first sandboxed run encountered Windows temporary-file/PostgreSQL permissions errors. The subsequent isolated test run with normal local child-process access passed.
- Workspace TypeScript checks, including the mobile client, and both API/frontend production builds passed. The frontend retains existing nonfatal NODE_ENV, sourcemap and large-chunk warnings.

See [deployment operations](OTA_DEPLOYMENT.md), [mobile API contract](OTA_MOBILE_API.md) and [provider comparison](research/OTA_PROVIDER_COMPARISON_2026-10-30.md).
