# FlyRaudah booking and support plan

Based on main 85f2488. Follow the local checkpoints below. Each phase ships separately behind a reversible switch after staging checks. Keep channel work separate from the UI redesign. No change to package prices, wallet approvals, full-amount Paystack rules or existing verified records.

## 0. Capture the baseline

Trace current pilgrim, agent and staff journeys through web, WhatsApp and Telegram from signup to passport, schedule, special requests, approval, payment, receipt and visa/ticket tracking. Include staff registering under an agent. Save anonymised fixtures for new and resumed sessions, timed-out links, expired holds, wallet approval and duplicate events. Measure current page speed, webhook acknowledgement time, queue delay and error rates. Verify provider settings separately from code availability.

## 1. Check a payment from chat

### Local implementation and operating notes

The package Paystack lookup runs in the shared WhatsApp and Telegram handler. Send a receipt photo, a FlyRaudah slip PDF, a bare RDH reference, or `/verify REFERENCE`. Staff using the Booking Hub keep their existing bare booking lookup and should use `/verify REFERENCE` for a payment check. When a booking has several Paystack attempts, use the specific transaction reference. An unknown sender gets no booking details. Link the portal account or use the original self-service conversation.

Image recognition uses local QR detection and bundled English OCR. The PDF reader checks first-page links and selectable text. For a scanned PDF without readable text, send a photo or type the reference. If the assistant cannot identify a passport, send `/passport_photo` and resend it within five minutes. For a payment investigation send `/payment_help` to hand off in the staff inbox and `/bot` to resume. This flags a conversation for review and does not grant staff permission to settle payments.

Set `CHANNEL_PAYMENT_CHECKS=false` and restart the API to disable receipt detection and reference checking. No database migration. Before release, exercise media delivery in both provider sandboxes, check packaged OCR assets on Linux, and measure the impact of OCR on queue latency under concurrent uploads.

### Acceptance criteria

- Accept a photo alone, a receipt PDF, a transaction reference, a booking reference or a Check payment action. Decode a FlyRaudah QR locally and validate its signature through the existing receipt service. Never follow uploaded URLs. For other receipts, extract reference candidates with OCR. Check file type and size, restrict access and expire temporary media.
- Route by current step and document type. When uncertain ask “Is this a passport or payment slip?” before storing it against a record. Preserve the interrupted booking step and any other traveller’s details.
- Scope lookups to the linked customer or authorized staff/agent. For unknown senders offer secure account linking. A booking reference locates the booking and its existing transactions. Never disclose another customer’s details or treat the reference as proof.
- Show already verified payments immediately. For pending Paystack payments use existing server verification and settlement logic, matching reference, environment, successful status, amount, currency and booking. Serialize settlement with webhook and web callbacks. Credit once and deduplicate confirmation notifications. Route mismatched, late, duplicate or unrecognized transfers to finance. No new charge, automatic wallet adjustment or new offline payment method.
- If OCR fails, show Enter reference, Try another photo and Ask finance. Keep a single review case until independent reconciliation. Show “We’re checking your payment. Please don’t pay again.” A staff decision needs payment permissions, evidence and an audit trail. A failed receipt delivery only retries delivery.
- Test simultaneous chat, webhook and browser confirmation, a reused slip, wrong owner, multiple instalments on historic records, provider timeout and a cancelled booking.

### Railway production overrides

The production service preloads `railway-booking-rollout.mjs` before the API. It enables staged reminders and follow-ups for new accounts from 28 December 2026 at 02:40 UTC. Other environments retain the defaults below. To pause reminders set `PACKAGE_REMINDERS=off`. To return to one reminder use `PACKAGE_REMINDERS=single`. To disable new phone enrollment and callbacks use `PACKAGE_FOLLOWUPS_FROM=off`. Redeploy the service after changing variables. Removing overrides restores the production rollout.

## 2. Reliable document fallback and clearer conversations

### Local implementation and operating notes

- **Pilgrim, agent and staff forms** — After a failed scan, crop the portrait and enter the passport details in the existing form. The scan request has a 45-second timeout after upload. Retry with a clearer image if needed. Check the upload warning separately. Manual entry does not waive required files. Batch rows needing attention are labelled for manual entry.
- **WhatsApp and Telegram** — If a passport was uploaded but extraction fails, review the summary and send `confirm` to submit for staff verification. If the photo was rejected for quality, resend it or use `/manual_review` and confirm. If the document type itself is unclear, use `/passport_photo` and resend the passport. For live help, use `/human`. Never ask for full passport numbers via free-text chat.
- **Staff** — Complete manual fields in the existing restricted registration review. Re-extraction preserves corrections and confirmed portraits. A manual-review draft cannot use the instant booking button. A fresh, complete scan returns the registration to normal review rules. The existing duplicate, price and schedule checks continue to apply.
- **Messaging** — Payment status and final review headings use WhatsApp emphasis and Telegram message entities. No global Markdown or HTML parser is enabled.

### Acceptance criteria

- Reuse the passport handoff in RegistrationAgentService. For unreadable scans, missing fields, provider errors or timeouts, immediately offer manual details, retry or staff review across web and chat. Use a secure form for sensitive details. Retain entered fields and allow correction. Prevent late OCR overwriting manual edits. Keep mandatory checks and staff approval before processing manual cases.
- Add shared message templates with WhatsApp bold and italics, escaped Telegram formatting and plain-text fallback. Prioritize the next action, amount and deadline. Never format untrusted names as instructions. Test international names, long messages, stale buttons and switching language.

## 3. Approval, reminders and confirmation

- Extend packageHolds and the existing Resend option in utils/email.ts. Check sender domain verification, attachment support, bounce handling and WhatsApp template approval before enabling sends. Use test recipients first.
- On approval, announce the actual expiry in Lagos time and time left. For a normal unpaid 24-hour hold, schedule three reminders at 12 hours, 3 hours and 30 minutes remaining by WhatsApp and email where permitted. Space shorter holds proportionally. Do not send catch-up bursts or invent a deadline. Respect opt-outs and use approved WhatsApp templates outside the service window.
- Read live bookable places for the selected departure after valid holds and confirmed allocations. Label package capacity accurately. Omit uncertain counts. Recheck eligibility immediately before delivery. Stop on payment, cancellation or expiry and pause collection prompts during reconciliation.
- Persist a unique delivery per hold version, stage, recipient and channel. Handle extensions, overlapping workers, restarts and partial delivery failures. Send a verified PDF receipt and tracking action once on settlement. Test with a simulated clock and provider test accounts.

### Local implementation and release checks

- Leave PACKAGE_REMINDERS unset for one reminder. Set it to staged for the three-stage schedule after test delivery. Use off to suppress reminders including queued jobs. The switch leaves existing expiry processing and receipts enabled. No migration. A new expiry starts a new schedule in staged mode. Missed windows collapse into the current stage.
- The scheduler uses capacity_hold_expires_at and created_at, capped at a 24-hour duration. It locks each booking, preserves updated_at for wallet approvals and writes the current stage and bounded email retry state in custom_data. Chat jobs use unique keys per booking, expiry, stage, channel and destination. Outbound reminders recheck eligibility. Old jobs without a hold version are discarded. Chat STOP or /stop_reminders pauses that conversation until /resume_reminders. Preferences rely on retained inbound history.
- For messages outside the recent WhatsApp conversation window, configure an approved utility template with booking reference and WAT deadline, in that order. Use TWILIO_HOLD_REMINDER_SID or META_HOLD_REMINDER_TEMPLATE and optional META_HOLD_REMINDER_LANGUAGE (default en). Missing templates skip delivery. Existing review and payment templates keep their existing parameters. Full countdown and availability appear in free-form chat. Package availability is labelled separately when departure capacity is unavailable.
- Use the existing email settings for Resend. Verify a sender on the domain, test PDF attachment and tracking link, check suppression and bounce handling in the provider dashboard, and confirm the two WhatsApp parameters on an opted-in test number before rollout. No live delivery verified. Resend receives a stable idempotency key. SMTP cannot deduplicate ambiguous timeouts. Chat jobs cannot guarantee exactly-once delivery if a provider accepts a message immediately before a worker crash. Email retries are capped at three attempts per stage. Reminder records are independent of settlement.
- QA with disposable bookings and simulated providers covers a single retry after failed email, concurrent workers, delayed paid reminder suppression, shorter holds, opt-out, payment review, uploaded proof, staff and customer delivery, WAT template parameters, slot count and unchanged wallet approval snapshot.

## 4. Registration and support follow-up

- Require a valid international phone on new account completion across email, social and assisted signup. Reuse verified numbers where possible. Check Clerk configuration and server validation. Keep existing login, recovery and payment returns accessible. Never merge identities solely by phone.
- Offer a consented callback before an anonymous visitor leaves. Track meaningful milestones for identified users only. After a proposed 30 minutes of inactivity create one support case per unfinished journey with last completed step, selected package, reason, owner and next action. Separate a staff or agent contact from the actual pilgrim.
- Add a permission-controlled Follow-up queue with assignment, call notes, snooze, opt-out, resolved and automatic closure on completion. Minimize stored data, define retention and restrict exports. No outreach based on an unsubmitted phone field.

### Local implementation and release checks

- Apply the additive 0033_package_followups.sql migration before enabling this phase. It is included in scripts/migrate-ai-registration.mjs. Set PACKAGE_FOLLOWUPS_FROM to the rollout instant in ISO UTC. Leave it unset to disable. Existing profiles created earlier retain their sign-in path. The timestamp should stay fixed across releases.
- New email and social pilgrim accounts complete their phone in FlyRaudah after Clerk sign-in. A verified primary Clerk number is reused when available. Nigeria is the default for local input. Manual entry checks number format, not ownership. Existing recovery and payment pages remain accessible. The assisted form requires the main pilgrim phone for new walk-ins. Dependants can use the lead contact. No account matching by phone.
- Visitors can explicitly request a callback on signup or a package. A request creates a separate unverified case ready now, rate-limited to five submissions per IP per hour per server. Staff must confirm identity before disclosing any booking information. A visitor request cannot auto-close from a phone match. Mark it resolved after helping.
- Account completion only saves a phone number. It does not request a callback. International +, 00 and bare country codes are supported, with a valid Nigerian local number taking priority for ambiguous bare digits. Callback consent is separate. After 30 minutes without another completed step, the consented package becomes actionable. A saved booking closes that journey, including bookings awaiting payment. Payment collection remains in the hold workflow. Only the last step is recorded, never a copy of the form. Users can opt out of active account callbacks in the wizard.
- Support Tickets → Booking follow-ups uses support_tickets access. Claim before calling. Only the owner receives the phone number and editable note. Refresh before contact. Release to hand off, snooze for 24 hours, resolve when finished or mark Do not call to end the request. Records expire after 30 days from the last customer activity via package maintenance. No CSV export. When disabling the worker, arrange retention cleanup for existing rows.
- Before launch, test the cutover time and migration in staging, email/social signup and international numbers, consent withdrawal, the return from Paystack, assisted booking and support handover using test identities. No production migration or outreach during development.

## 5. Schedule cards

Use FlightSchedulePicker across roles. Keep departure city, airline, dates, route, available places and selection visible without loading images. Use a small responsive aircraft crop with a neutral fallback. For chat use one selected itinerary preview plus text controls. Do not imply a guaranteed aircraft model. Retain date filtering, keyboard selection and screen-reader labels.

Start with the existing hero-aircraft.webp after rights review. Research airline-specific images for flyadeal, Saudia, EgyptAir and Ethiopian against active schedules. [EgyptAir candidate](https://commons.wikimedia.org/wiki/File:Egypt_Air_(5902266596)_(2).jpg) lists CC BY 2.0 for the photograph. Confirm suitability and attribution before use, record author, licence, source and edits, serve compressed local variants.

### Local implementation and release checks

- The shared picker and selected chat preview resolve known airline names or IATA codes through a fixed asset list. Local 720px JPEGs include EgyptAir, Ethiopian Airlines, Saudia and flyadeal. See [credits and source licences](../artifacts/raudah-travels/public/schedules/credits.html). Keep credits and the respective share-alike licences with the photos. Unknown or combined airline names use FlyRaudah’s existing aircraft image. Aircraft are illustrative.
- Counts are snapshots. Package inventory includes holds. Where a departure has a known limit, display the smaller of the remaining package and flight capacities. No change to booking or payment enforcement.
- Check that the public HTTPS APP_URL serves the JPEG before turning on chat previews. CHANNEL_SCHEDULE_PHOTOS=false keeps chat text-only. The photo accompanies the selection response when short enough. Explicit media rejection falls back to the original controls. Confirm with staging delivery on all three transports before launch.

## 6. High-volume operations

Extend ChannelQueue with measured worker concurrency, fair per-sender ordering, retry isolation and backlog alerts. Benchmark 10,000 synthetic events across 1,000 conversations including bursts from one sender, retries and provider outages. Require no lost accepted events or duplicate financial effects. Track oldest pending job, failed sends and review wait times.

Add indexed, paginated staff filters for payment checks, passport review, booking help, overdue cases, human requests and delivery failures. Route uncertain classifications to people. Test simultaneous case assignment and department permissions. Profile slow queries, repeated polling, PDF rendering, uploads and reminder scans before changing them. Separate heavy work where measurement supports it.

### Operations and rollback

- Deploy API and assets before enabling the new inbox filters. Apply 0034_channel_capacity.sql after 0032 and 0033. It adds indexes only. For large tables, build the indexes concurrently outside the migration transaction beforehand. Roll back the app independently, retaining the indexes and jobs.
- CHANNEL_WORKERS defaults to one per process. Set to 2 for a measured staging trial. Restart with 1 to revert. Workers retain PostgreSQL row locks during failure backoff updates. Each direction preserves sender order. Failed inbound jobs require staff review before that sender resumes. Failed outbound jobs do not block new replies. Do not blindly replay ambiguous provider deliveries.
- In Channel Desk use Review queue for /payment_help, /booking_help, /human, passport OCR failures, waits of 30 minutes or more and other unclassified assistance. Errors shows failed conversational deliveries. The live panel flags a pending job after two minutes and displays failed sends and review waits. Wait is measured from the first outstanding request. Resume Bot releases the assignment.
- For a repeatable isolated load check set CHANNEL_BENCHMARK=1 and run the twilio-whatsapp-registration tests matching “drains ordered channel” and “paginates 1000”. This uses embedded PostgreSQL and mocked delivery. It does not establish external throughput, exactly-once financial settlement or provider behaviour after a network timeout. Before enabling concurrency, profile real staging latencies, message bursts, database pool contention, PDF generation, uploads and reminder scans.

### Chat shortcuts and corrections

- In WhatsApp and Telegram, try `new`, `/new` or `@new`. Try `@menu`, `@status`, `@track`, `bulk 3` or `@verify RDH-…`. Type `/help` for commands available to the current role.
- A close typo such as `/nwe` produces a suggestion. Send the corrected command yourself. Include any original arguments when asked. Never send PINs or card details. Replying “yes” is not a shortcut for accepting a suggestion. It can still confirm an existing booking step.
- Exact existing commands and numbered choices keep their original behaviour. For sensitive actions such as a wallet debit or cancellation, use the official slash spelling. A guessed spelling never triggers the action. While staff have the chat, the assistant stays silent until the bot is resumed.
- Command parsing lives in `artifacts/api-server/src/services/registration/chatCommands.ts`. Keep permission checks in the action handlers. Test typed commands, actual button IDs, draft continuity, notes, and chat takeover when adding new aliases.

## 7. Performance, search and release

Measure mobile and desktop before and after. Optimize public image sizes, route loading and caching. Target mobile p75 LCP ≤2.5s, INP ≤200ms and CLS ≤0.1. Check rendered page titles, canonical URLs, sitemap, robots rules and accurate structured data for public packages. Exclude private portals, payment returns and receipt verification from indexing and shared caches.

For each release run typecheck, build, all 22 protected UI suites, relevant API and channel tests, and desktop/mobile checks. Include print/PDF and QR scans, passport crop, special requests, wallet permissions and Paystack return. Run the full regression suite before production. Test real provider delivery only with approved test recipients and sandbox payments. Record any unavailable evidence explicitly.

Roll out to internal accounts first. Stop on duplicate credits, incorrect ownership, lost bookings, wrong reminders or material queue/checkout regression. Disable the affected switch, preserve pending work and reconcile before replay. Keep schema changes additive and separately reversible. No production switch during planning.

### Phase 7 local checkpoint · 28 December 2026

Public pages have route-specific titles and canonical links under https://flyraudah.com.ng. The server renders these before JavaScript runs. Client navigation refreshes them. Only active, open packages appear in the sitemap and package metadata. A slow package lookup falls back to a non-indexable application shell after 750 ms. Package metadata can lag edits by 30 seconds. Fingerprinted assets can be cached for a year. Portal pages, payment returns and verification pages use no-store and noindex.

Local Chrome homepage measurements used three runs per size with simulated sessions and network responses. The last column shows the slowest observed interaction during each size's three runs. These samples cannot establish production p75.

| Width | Previous median LCP | New median LCP | New CLS | Max interaction |
| --- | ---: | ---: | ---: | ---: |
| 1440 px | 436 ms | 392 ms | 0.00021 | 112 ms |
| 390 px | 324 ms | 340 ms | 0 | 112 ms |
| 375 px | 360 ms | 300 ms | 0 | 80 ms |

The initial JS entry fell from 309,143 to 219,815 bytes. Two 640 px hotel thumbnails total 64,688 bytes compared with 262,194 bytes for the originals. Chrome passed 183/183 scenarios across the three widths. All nine generated card, itinerary and voucher PDFs opened with one page of text each. All three card QR codes decoded offline.

Before switching traffic, check the production host and sitemap, recheck the rendered source of an active package, and verify private response headers through the deployment proxy. Measure real-device LCP, INP and CLS. Keep the previous API and matching asset build together for rollback. This phase adds no migration. Earlier migration and delivery checks still apply.

### Release review follow-up · 28 December 2026

- **Payment checks** — A customer can send `/bot` after `/payment_help` to keep using chat. The request stays in Payment checks. Only staff with Channel Desk and Payments access or an administrator should select **Mark Resolved** after checking payment status. Resuming automation alone does not settle, refund or extend a booking.
- **Wallet actions** — Type the complete slash command or use the provided action button. Misspelled commands and bare wallet instructions never authorize payments. Request another private link code if one expires.
- **Unclear images** — Send the reference for a receipt. For a passport, send `/passport_photo` and resend the image within five minutes. Do not send bank card details or PINs.
- **Departures** — A blank departure capacity leaves only the package cap. Zero means no seats. Review any existing zero limits before release. The final seat check runs inside the booking transaction across all packages sharing the departure. A full departure cannot accept new reservations even if a screen still has old availability.
- **Reminders** — Hold expiry and reminder delivery run independently. Confirm that existing queued reminders have drained before switching builds. Old reminders without recipient binding are skipped for privacy. Test account reassignment with approved test numbers before enabling staged delivery.
- **Callback queue** — A new visitor request after resolution reopens the case unassigned without old notes. **Do not call** closes outstanding callbacks for the same number. Suppression follows the existing 30-day retention policy. No new migration is required for these fixes.
