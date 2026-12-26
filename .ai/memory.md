# 🧠 Raudah Travels: AI Memory Root

> **Agent Instruction**: This is the source of truth for the project context. Before starting any task, read this file and its linked context documents.

## 🎨 ACTIVE INITIATIVE — Nusuk-Inspired Cross-Portal UI Redesign (Dec 2026)

> **MANDATORY FOR EVERY AI AGENT TOUCHING FRONTEND / UI CODE:**
> Read the dedicated shared memory & context folder at **[`.ai/nusuk-ui-redesign/README.md`](nusuk-ui-redesign/README.md)** and check live phase status in **[`05-progress-tracker.md`](nusuk-ui-redesign/05-progress-tracker.md)** BEFORE editing any UI component!
>
> - **Live Production Baseline:** `main` @ `b4a5da4` on Railway (`https://flyraudah.com.ng`) — WhatsApp & Telegram AI Registration (Twilio + Telegram + Special Requests + Department Collaboration + Hybrid Auto-Send + Staff-for-Agent Wallet Approvals + Editable `whatsappStartMessage`) is live and CI-green.
> - **Brand Rules:** Strictly preserve FlyRaudah's official Royal Indigo (`#2D3199`), Deep Navy (`#1C1F66`), Warm Orange (`#FF3B00`/`#F46421` with AA text steps `#C42D00`/`#FF8149`), and official `/logo.png` — **ZERO Nusuk green/gold, ZERO Saudi government emblems**.
> - **Context Docs:**
>   - [Entrypoint & Top 12 Invariants](nusuk-ui-redesign/README.md)
>   - [01 — Nusuk Design System (FlyRaudah Edition)](nusuk-ui-redesign/01-nusuk-design-system.md)
>   - [02 — FlyRaudah UI Inventory & 22 Protected Test Contracts](nusuk-ui-redesign/02-flyraudah-ui-inventory.md)
>   - [03 — Portal Redesign Blueprint (Phase 0 → Phase 6)](nusuk-ui-redesign/03-portal-redesign-blueprint.md)
>   - [04 — Live Production Risk & Regression Review](nusuk-ui-redesign/04-risk-and-regression-review.md)
>   - [05 — Live Progress Tracker & Verification Commands](nusuk-ui-redesign/05-progress-tracker.md)

---

## Development checkpoint — 12 November 2026

EHajj deployment on 12 November follows the user clarification that it is independent of Paystack. Super Admin enters pilgrim details and the externally received first payment in a standalone registration form. Encrypted drafts, passport/package deduplication, revision checks and durable submission claims protect the workflow. Migration 0013 creates ehajj_registrations, is registered in the journal and was applied to the shared database. Release c688f78 is deployed and active on Railway; CI passed 200 tests and both builds. Provider key/base are configured. SETTINGS_ENCRYPTION_KEY is configured on Railway with the user’s approval, and the production health check passed. The connection awaits a valid HTTPS provider URL. See [current EHajj context](context/ehajj-integration.md).

The user requested a fresh codebase index before continuing development. Start with [the refreshed project map](../docs/PROJECT_INDEX.md). The summaries below include historical observations and earlier implementation states.

- Local `main` and recorded `origin/main` are `a3e6ea6`, the Duffel fixes pushed on 8 November. This pass inspected local state without fetching the remote.
- Active travel routes use `/api/ota` and 23 allowlisted `/api/ota/v1` customer operations. Legacy `/api/flights` and `/api/hotels` return 410. `/app` is a responsive web starter that shares the existing search/checkout flow. `/admin/ota` and `/admin/ota-api` require Super Admin.
- EHajj registration is independent of local bookings and payment ledgers. Source, deployment and provider activation status are tracked in [EHajj context](context/ehajj-integration.md).
- An existing local Vite modification falls back to an API proxy on 8081, while the API defaults to 8080. Align process PORT and frontend/proxy ports before local browser work. Preserve and review this pending change.
- The working tree has 47 table declarations including three EHajj tables. Migration 0013 is registered in the journal and was applied to the configured database during deployment preparation.
- Latest launch observations are dated 8 November in [OTA readiness](../docs/OTA_LAUNCH_READINESS.md). Provider credentials, support contacts, funded balance, active signed webhooks and staging acceptance must be checked before live sales. Historical test/build results are in [OTA progress](ota-progress.md).
- This resumption pass updated documentation and memory. It did not perform runtime verification, provider requests, deployment, migrations or Git publication.

## 🏗️ Project Architecture
- **Type**: PNPM Monorepo
- **Frontend**: React/Vite (Port 5173) - [architecture.md](file:///c:/Users/DEEPMIND/Downloads/Travel-Master-Guide-main/Travel-Master-Guide-main/.ai/context/architecture.md)
- **Backend**: Express API (Port 8080)
- **Database**: Neon PostgreSQL (Drizzle ORM)
- **Auth**: Clerk (Native CDN loaded, DO NOT use `/api/__clerk` proxy on Railway)

## 🛠️ Critical Workflows
### Environment Variables
- **Local Dev**: Use a single root `.env` file.
- **Node Execution**: Use the `--env-file=../../.env` flag for Node scripts (required for Node 20.6+). This ensures environment variables are loaded before ESM imports are evaluated.
- **Vite/Railway**: `VITE_CLERK_PUBLISHABLE_KEY` must be present *before* the build step or the bundle will break.

### Database Migrations
- **Issue**: Windows to Neon connections often drop (`ECONNRESET`) during large SQL migrations.
- **Solution**: Always execute raw SQL from `lib/db/drizzle/` directly in the Neon Dashboard SQL Editor.

## 🚀 Active Development
- **OTA flight supplier development**. Start with the [multi-supplier architecture and onboarding guide](../docs/integrations/OTA_FLIGHT_SUPPLIERS.md) for routing, credential defaults and the booking safety contract.
- **Current requested work (2026-10-29): Duffel OTA expansion**. Read [OTA context](context/ota-expansion.md) and [progress memory](ota-progress.md) before continuing this work.
- **Travel search UI redesign**: User supplied Trip.com screenshots as UX references, retaining Raudah colours/content/features. Added popular/global airport selection, a responsive two-month calendar, passenger/age/room popovers, route-aware loading/cancellation, comparison cards and airline/stops/budget/time filters. Browser QA covered desktop/mobile and actual sandbox flight results using a temporary public-only relay; no bookings/payments were forwarded. Seven focused tests, frontend typecheck/build and diff checks pass. See the latest progress section. No new migration or credential/configuration changes.
- **Sandbox defaults corrected**: User requested test flights enabled by default and five prefilled selling rates. Saved these non-secret settings to the configured database and confirmed the live API returns airport suggestions plus 17 LOS–LHR offers priced in NGN. The host already has a working test credential; no credential/key change was needed. Fresh test installs now enable flight search; saved admin false and explicit env false take precedence. Admin switch/rate saves retain hosting secrets rather than copying/encrypting them. Latest targeted suites: 93 tests pass; API typecheck/build pass. Payments/hotels remain disabled pending their separate prerequisites.
- **Duffel webhook status**: Authorized test webhook created inactive; private signing configuration saved in ignored environment files. User now reports migrations 0009, 0010 and 0011 applied; the agent has not independently rechecked 0010/0011. Receiver deployment and signed-ping activation remain. Never expose stored secrets.
- **Travel dashboard updates/deep review**: Durable lifecycle notifications, owner-only timelines and urgent super-admin alerts are implemented. Deep review fixed financial/state races, rounding, stale browser/provider updates, worker recovery, pagination and admin drafts; added price preview and design polish. Latest checks: 101 tests, typecheck and both builds pass. Browser automation timed out; staging/mobile acceptance and launch gates remain. Read the latest progress section before continuing.
- **Payment security follow-up**: Shared Paystack verification now prevents OTA/package replay, rejects minted online/wallet credits and empty-key signatures, durably commits webhook credit, and serializes booking balances/wallet debits. Refund and redirect races were tightened. Latest targeted run: 90 tests across eight suites pass cleanly; full run had 120 passing assertions but registration cleanup timed out. Do not claim zero leakage or a fully green nine-suite run. Migrations are now user-reported complete; deployment and staging gates remain.
- See [current_sprint.md](file:///c:/Users/DEEPMIND/Downloads/Travel-Master-Guide-main/Travel-Master-Guide-main/.ai/epic/current_sprint.md) for the active focus.

## 📜 Session History
- [Session 1: Replit Migration](file:///c:/Users/DEEPMIND/Downloads/Travel-Master-Guide-main/Travel-Master-Guide-main/.ai/logs/session_1_replit_migration.md)
- [Session 5: Availability UI & Data Integrity](file:///c:/Users/DEEPMIND/Downloads/Travel-Master-Guide-main/Travel-Master-Guide-main/.ai/logs/session_5_availability_ui.md)
- [Session 6: Railway Deployment & Clerk Fixes](file:///c:/Users/DEEPMIND/Downloads/Travel-Master-Guide-main/Travel-Master-Guide-main/.ai/logs/session_6_railway_deployment.md)
- [Session 7: YouTube Hero Video Fix and Paystack Security Hardening](file:///c:/Users/DEEPMIND/Downloads/Travel-Master-Guide-main/Travel-Master-Guide-main/.ai/logs/session_7_video_and_paystack_security.md)
- [Session 8: Admin Booking Fixes & Dashboard Stability](file:///c:/Users/DEEPMIND/Downloads/Travel-Master-Guide-main/Travel-Master-Guide-main/.ai/logs/session_8_admin_booking_fixes.md)
- [Session 9: Agent Activity Tracking, ID Tag Printing & Seeding Automation](file:///c:/Users/DEEPMIND/Downloads/Travel-Master-Guide-main/Travel-Master-Guide-main/.ai/logs/session_9_agent_activity_and_id_tags.md)
- [Session 10: Registration Form Standardization & Interactive Passport Cropping](file:///c:/Users/DEEPMIND/Downloads/Travel-Master-Guide-main/Travel-Master-Guide-main/.ai/logs/session_10_registration_and_cropping.md)
- [Session 11: Registration Payment Fixes & Wallet Infrastructure Hardening](file:///c:/Users/DEEPMIND/Downloads/Travel-Master-Guide-main/Travel-Master-Guide-main/.ai/logs/session_11_registration_payment_and_wallet_hardening.md)
- [Session 12: Wallet Hardening & Paystack V2 Migration](file:///c:/Users/DEEPMIND/Downloads/Travel-Master-Guide-main/Travel-Master-Guide-main/.ai/logs/session_12_wallet_paystack_fixes.md)

2026-10-30: Restored header slideshow with fixed aircraft overlay. Added OTA-only mobile v1 API and super-admin Developer Centre (`/admin/ota-api`), detailed 23-operation/11-guide OpenAPI and mobile documentation, verified customer profile bootstrap, owner notification pagination/read actions, scoped/hashed/expiring/revocable backend search keys with atomic rate limits. Mobile apps use Clerk JWTs, never embedded server keys. Production migration `0012_ota_api_keys.sql` remains required for key management; not applied here. 109 regression tests pass excluding the known Windows registration suite. Builds pass. Local fixture UI QA desktop/mobile passed without real financial/authentication actions. See OTA context and generated docs.

2026-10-30 API review: added Admin Settings > Landing Page Edits > Photo slideshow / Static aeroplane, independent switches saved atomically as landing_hero (both, either or neither; no migration). OTA v1.0.1 contract now has standard OpenAPI/example/actual-response validation, a method registry, FlyRaudah screen blueprint and full response docs. Fixed traveller union ambiguity, POST refresh guide, method/JSON/encoding errors, trailing slash/HEAD keys, null body handling, DB-outage diagnostics, support/audit transaction and concurrent setting writes; fixed endpoint filtering and one-time-key UI handling. Final121 tests passed (10 suites, known registration suite excluded); earlier Windows temporary-PG startup timeout rerun passed. Browser fixtures verified all three changed header modes and guide/filtering. No production writes or financial actions. API key migration0012 still required if not applied; no new migration.

2026-10-30 flight-selection follow-up: fixed retained Wouter document scroll and loading-dialog focus restoration. Completed/failed/cancelled searches focus the results region; new checkout/booking routes start at top. Added request epochs/account isolation and synchronous mutation gates to checkout/booking UI, clearing stale data/busy/error updates; missing traveller arrays now show an error. Chrome verified last-of18-flight selection loads checkout atscroll0 and Back reveals results below fixednav using removed read-only fixtures. React/jsdom regression tests added; backend financial flow unchanged, no new migration or production writes. See OTA context for final validation.

2026-10-30 docs completeness: OTA contract1.0.2 now17 guides/23operations, named flight/hotel examples, environment/conventions/error/retry/pagination/lifecycle/release handoff details. Admin Developer Centre has generated TypeScript declarations, tested openapi-fetch session client, README, guarded Postman collection/environment downloads through fixed super-admin asset allowlist. Regenerate via pnpm run docs:ota; root typecheck includes SDK.137 regression tests pass/12 suites (known registration excluded). Chrome fixture checked developer card/hotel selection; fixtures removed, no live account/financial/production writes. No migration; starter does not implement native app/deep links/push or promise live launch readiness.

2026-10-30 launch-readiness review: read docs/OTA_LAUNCH_READINESS.md for current verified state. OTA schema through0012 present in configured DB; deployed v1 search returns76 sandbox offers. Checkout blocked by test Duffel/live Paystack mismatch, disabled sales and missing travel support email; Stays test search403. Receiver deployed/storage-ready but signing secret absent and provider hook inactive. No hosting/provider changes or purchases. Admin diagnostics and HTTPS callback validation fixed locally;145 tests/13 suites and workspace typecheck/API build pass (known registration excluded). Earlier pending-migration/undeployed-receiver statements are historical. Frontend build final result in ota-progress.md.
Launch-review final verification: frontend build passed too;145 tests/13 suites, workspace/client typecheck and both production builds passed. Fixes remain local, no new migration or production financial/configuration action.

2026-10-30 app starter: lazy /app, /app/login and /app/signup added; Clerk auth returns to app home, mobile bottom navigation/desktop sidebar, real package cards and shared booking search (variant app) continuing to existing results/checkout. See docs/OTA_APP_STARTER.md. Frontend typecheck/build and16 relevant tests pass. Exact390px layouts inspected without overflow; actual Clerk forms/login not verified because isolated browser SDK stayed unloaded. No purchases/accounts/provider settings/migrations, not pushed/deployed.

2026-11-05 deep OTA review: see docs/OTA_LAUNCH_READINESS.md latest section. Fixed overlapping admin config saves (snapshot conflict409), supplier refresh/reconciliation binding/mode validation, missing verified-refund email and cancellation wording.153 tests/14 suites, workspace/mobile typechecks and both production builds pass; registration suite excluded for known Windows issue. Fresh deploy still test flight-only, checkout/hotels off, blank support, webhook signing absent both modes; provider test hook inactive/Stays403. Direct DB unreachable so migration/Paystack mode not reconfirmed today (Oct30 observations remain historical). No new migration/purchases/production settings; changes local.
