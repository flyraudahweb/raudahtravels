# Project Index — FlyRaudah (Raudah Travels & Tours)

> **Refreshed:** 2026-12-29 · **Baseline HEAD:** `20771d6` (live production on Railway at `https://flyraudah.com.ng`)
>
> This is the authoritative codebase navigation map and production-readiness inventory. Paths are relative to the repository root. Earlier documents (`project.md`, `deployment.md`, and pre-Dec 2026 logs in `.ai/`) contain outdated counts and pre-OTA/pre-redesign descriptions.

---

## 1. Monorepo Layout, Exact Versions & Build/Deploy Scripts

### Workspaces (`pnpm-workspace.yaml`)
8 packages (supply-chain guard: `minimumReleaseAge: 1440` — 1 day):
- `artifacts/raudah-travels/` (`@workspace/raudah-travels`): Main React SPA (public site, auth, Pilgrim dashboard, Agent portal, Admin/Staff console, OTA flights/hotels, `/app` mobile starter).
- `artifacts/api-server/` (`@workspace/api-server`): Express 5 API, route handlers, services, channel workers, OTA/EHajj integrations, SSR/static hosting, and 51 Vitest suites.
- `artifacts/mockup-sandbox/` (`@workspace/mockup-sandbox`): Standalone UI prototyping app.
- `lib/db/` (`@workspace/db`): PostgreSQL pool (`pg.Pool`), Drizzle ORM schema (68 tables across 29 modules), and 36 SQL migrations.
- `lib/api-spec/` (`@workspace/api-spec`): OpenAPI contract (`openapi.yaml`) and Orval codegen configuration.
- `lib/api-client-react/` (`@workspace/api-client-react`): Generated React Query hooks/API client + handwritten `src/custom-fetch.ts`.
- `lib/api-zod/` (`@workspace/api-zod`): Generated Zod runtime schemas.
- `scripts/` (`@workspace/scripts`): Verification, setup, and document-generation utilities.

### Exact Runtime & Stack Versions (Manifest / Catalog → Installed)
- **Runtime / Tooling:** Node `24` (local `v24.11.1`, CI Node `24`), pnpm `10.33.0`, TypeScript `~5.9.2` (`5.9.3`), Vitest `^5.0.3` (`5.0.3`), esbuild `0.27.3` (override).
- **Frontend:** React `19.1.0` (exact pin), Vite `^7.3.2` (`7.3.2`), Tailwind CSS `^4.1.14` (`4.2.1`) + `@tailwindcss/vite` `4.2.1`, Wouter `^3.3.5` (`3.9.0`), TanStack Query `^5.90.21` (`5.90.21`), `@clerk/react` `^6.4.7` (`6.4.7`), Zod `^3.25.76` (`3.25.76`).
- **Backend / DB:** Express `^5` (`5.2.1`), `@clerk/express` `^2.1.11` (`2.1.11`), Drizzle ORM `^0.45.2` (`0.45.2`), `drizzle-kit` `^0.31.9` (`0.31.9`), `pg` `^8.20.0` (`8.20.0`).

### Build, Deploy & CI Workflows
- **Root `package.json` scripts:** `dev:api`, `dev:frontend`, `dev` (uses `npx concurrently`, undeclared in root `package.json`), `build`, `build:api`, `build:frontend`, `db:push`, `typecheck` (`typecheck:libs` + artifacts/scripts + `typecheck:ota-client`), `docs:ota`.
- **`render-build.sh`:** Installs `pnpm` → `pnpm install --frozen-lockfile || pnpm install` → builds `@workspace/api-server` (`dist/index.mjs` via esbuild) + `@workspace/raudah-travels` (`dist/public/` via Vite with explicit `manualChunks`: `vendor-react`, `vendor-shared`, `vendor-clerk`, `vendor-radix`, `vendor-charts`, `vendor-pdf`, `vendor-interop`).
- **`railway.toml` (Active Production):** Nixpacks + `render-build.sh`; starts `node --enable-source-maps --import ./railway-booking-rollout.mjs artifacts/api-server/dist/index.mjs`; healthcheck `/api/readyz` (100s timeout, `ON_FAILURE` max 10). `railway-booking-rollout.mjs` defaults `PACKAGE_REMINDERS=staged` & `PACKAGE_FOLLOWUPS_FROM=2026-12-28T02:40:00Z` exclusively for Railway production environment/service IDs.
- **`render.yaml` & `nixpacks.toml`:** Aligned to Node 24 (`nodejs_24` in `nixpacks.toml`) and `GEMINI_PASSPORT_MODEL=gemini-2.5-flash` (`render.yaml`); start `node --enable-source-maps artifacts/api-server/dist/index.mjs` (without the Railway-only rollout preload).
- **GitHub Actions:**
  - `.github/workflows/registration.yml`: Node 24, pnpm `10.33.0` → frozen install → `@workspace/api-spec` codegen → `typecheck` → `api-server` test suite (640 tests / 51 suites) → `build:api` → `build:frontend`.
  - `.github/workflows/public-ui.yml`: Ubuntu 24.04, Node 24, Python 3.12, Playwright Chromium → `python qa/public-ui/check.py` (183 browser checks across desktop & mobile; 14-day artifact retention).

---

## 2. Database Layer, Migrations & Schema Drift

### Drizzle Schema (`lib/db/src/schema/` — 68 `pgTable` Declarations Across 29 Modules)
`lib/db/src/index.ts` configures `pg.Pool` (`connectionTimeoutMillis: 30000`, `idleTimeoutMillis: 20000`, `keepAlive: true`, SSL auto-enabled for Neon/Supabase/`sslmode=require`).

| Domain | Count | Tables |
|---|---:|---|
| **Identity & System** | 4 | `profiles`, `login_sessions`, `user_activity`, `backup_history` |
| **Packages & Bookings** | 7 | `packages`, `package_dates`, `package_accommodations`, `bookings`, `commissions`, `booking_amendment_requests`, `package_followups` |
| **Payments, Banking & Wallet Approvals** | 4 | `payments`, `paystack_settlements`, `bank_accounts`, `wallet_approvals` |
| **Agents, Staff, Chat & Commissions** | 15 | `agents`, `agent_clients`, `agent_wallets`, `wallet_transactions`, `admin_otp_requests`, `staff_permissions`, `staff_support_specialties`, `chat_channels`, `staff_messages`, `agent_applications`, `agent_package_discounts` (`agents.ts`, 11) + `commission_records`, `commission_payments`, `commission_payment_allocations`, `commission_payment_audit_logs` (`commission-payments.ts`, 4) |
| **Pilgrim Ops, Docs, Visa & Support** | 14 | `documents` (1), `document_departments`, `document_department_members`, `document_library_items`, `document_library_versions`, `document_library_shares`, `document_library_stars`, `document_library_activity` (`document-library.ts`, 7), `visa_applications`, `visa_providers` (2), `ground_staff_checks` (1), `notifications` (1), `support_tickets`, `support_messages` (2) |
| **Config, Forms & Contact** | 3 | `site_settings`, `booking_form_fields`, `contact_messages` |
| **AI Registration & Channels** | 7 | `ai_registration_sessions`, `ai_registration_messages`, `ai_registration_submissions`, `ai_registration_audit`, `ai_registration_jobs`, `ai_channel_links`, `ai_channel_link_codes` |
| **OTA Distribution** | 11 | **9 active:** `ota_bookings`, `ota_prebook_claims`, `ota_payment_credentials`, `ota_events`, `ota_payment_jobs`, `ota_duffel_events`, `ota_followups`, `ota_reservation_desk` (`ota.ts`, 8), `ota_api_keys` (1); **2 legacy:** `flight_bookings`, `hotel_bookings` |
| **EHajj Integration** | 3 | `ehajj_connections`, `ehajj_grants`, `ehajj_registrations` |

### Migrations (`lib/db/drizzle/` — 36 SQL Files)
- Files: `0000_soft_eternals.sql` through `0035_package_notices.sql`.
- **Journal Gap (`meta/_journal.json`):** Only **18 of 36** migrations are registered (`0000`–`0003`, `0007`–`0020`). **18 migrations are unregistered:** `0004_user_deletion_support`, `0005_room_surcharge_child_infant_batch`, `0006_package_flexibility`, and `0021_booking_review_guards` through `0035_package_notices`.
- **`migrate-ai-registration.mjs`:** Applies only **7 files** under advisory lock `746281010`: `0007` (if `ai_registration_sessions` missing), `0008`, `0031`, `0032`, `0033`, `0034`, `0035`. It does not execute `0004`–`0006` or `0021`–`0030`.
- **Production Note:** Always run large SQL migrations directly in the Neon SQL Editor (Windows connections to Neon frequently drop with `ECONNRESET`).

### Verified Schema Drift (Drizzle vs. SQL Migrations)
1. **Schema-only tables (2 legacy):** `flight_bookings` and `hotel_bookings` have `pgTable` declarations in `lib/db/src/schema/` with no `CREATE TABLE` in `0000`–`0035`.
2. **SQL-only tables (2 active):** `legacy_upload_grants` (`0018_booking_consistency.sql`) and `package_notices` (`0035_package_notices.sql`, plus 3 DB triggers on `payments`, `bookings`, and `visa_applications`) exist in SQL migrations with no `pgTable` declaration in `lib/db/src/schema/`.
3. **Column drift (`archive_reason`):** `bookings.archive_reason` and `payments.archive_reason` are declared in Drizzle schema and actively written by `routes/bookings.ts` and `routes/payments.ts`, but no SQL migration `0000`–`0035` adds `archive_reason` (present in DB only via `drizzle-kit push` or manual DDL).

---

## 3. Backend API Map, Services, Workers & Health (`artifacts/api-server/src/`)

### Middleware & Mount Order (`src/app.ts`)
1. `trust proxy` (`TRUST_PROXY_HOPS`, 0..5) → `pino-http` → `/api` `Cache-Control: private, no-store` + `X-Robots-Tag: noindex, nofollow`
2. `/api/__clerk` (`clerkProxyMiddleware`, production only — note Railway uses native Clerk CDN)
3. `helmet` → fail-closed `cors` → body parsers (`128kb` w/ `rawBody` on Paystack/OTA payment webhooks; `10mb` JSON; `1mb` urlencoded w/ `rawBody` on WhatsApp webhooks)
4. `clerkMiddleware` → in-memory `/api` abuse throttle (`900/min` user, `400/min` IP when `TRUST_PROXY_HOPS` set; webhook-exempt) → `activeAccount` guard (webhook-exempt)
5. **Mounted Routers:**
   - `/api/ota/v1` → `mobileOtaRouter` (23 frozen customer-only operations in `mobileApiPaths.ts`)
   - `/api` → `otaRouter` (76 handlers: search, checkout, bookings, updates, callbacks, webhooks, admin OTA, reservations desk, follow-ups, developer centre)
   - `/api/flights` & `/api/hotels` → HTTP `410 Gone` (legacy stubs in `routes/flights.ts`, `routes/hotels.ts`)
   - `/api` → `src/routes/index.ts`:
     - Inline endpoints: `/account/storage-notice`, `/config`, `/public/settings`, `/bank-accounts`, `/public/booking-form-fields`, `POST /contact`, rate-limited `/package-followups/callback`
     - **21 mounted routers (in mount order):** `health`, `auth`, `packages`, `bookings`, `payments`, `notifications`, `/package-followups` (`packageFollowups`), `support`, `ai`, `agents`, `commissionPayments`, `documents`, `documentLibrary` (`/admin/document-library/*`, 16 handlers), `dashboard`, `upload`, `whatsapp`, `telegram`, `aiRegistration`, `channelLinks`, `ehajj` (mounted BEFORE `admin`), `admin` (108 handlers), `backup` (6 handlers)
6. Error handlers (`mobileOtaError`, generic `/api` JSON handler) + production SPA/SSR static serving via `servePublicSite` (`artifacts/raudah-travels/dist/public`).

### Service Domains (`src/services/` — 98 Files)
- **`payments/` (17):** `packagePaystack`, `channelPaystack`, `paystackProof`, `paystackSettlement`, `packageConfirmation`, `packageHolds`, `holdTiming`, `packageNotices`, `packageSummary`, `walletApprovals`, `bookingReceiptEmail`, `bookingSlip`, `bookingSlipData`, `receiptPdf`, `channelNotifications`, `channelChecks`, `slipReader`.
- **`registration/` (22):** `RegistrationAgentService`, `RegistrationService`, `ConversationService`, `ChannelIdentityService`, `CompanyAssistantService`, `DepartmentCollaborationService`, `DuplicateDetectionService`, `RetentionService`, `ConnectionChecks`, `chatCommands`, `config`, `database` (`AsyncLocalStorage` transaction context), `departure`, `journeyProgress`, `normalizers`, `packageDraft`, `packages`, `passportValidity`, `pricing`, `readiness`, `scheduleAvailability`, `validation`.
- **`channels/` (13):** `ChannelQueue`, `ChannelAdapter`, `TwilioWhatsAppAdapter`, `WhatsAppAdapter`, `TelegramAdapter`, `PackageBroadcastService`, `bookingDelivery`, `channelRateLimit`, `media`, `messageStyle`, `packageTemplates`, `schedulePreview`, `travelDocuments`.
- **`ota/` (32):**
  - Suppliers: Duffel (`provider`, `duffelWebhooks`, `duffelWebhookProtocol`), Bilalsadasub (`bilalOrders`, `domesticFareChecks`), Nuitee (`nuitee`, `nuiteeFlights`), Travelport (`travelport`, `travelportHotels`).
  - Booking/Ops: `booking`, `paymentQueue`, `maintenance`, `bookingUpdates`, `followups`, `reservationDesk`, `earnings`, `walletFunding`, `flightSuppliers`, `flightItinerary`, `featuredHotels`, `metroAirports`.
  - Config/FX/Readiness: `config`, `exchangeRates`, `readiness`, `appOrigin`.
  - Mobile/Developer API: `mobileRoutes`, `mobileApiPaths`, `apiDocumentation`, `apiDeveloperTools`, `apiKeys`, `apiKeyPolicy`, `mobileClientAssets`.
- **`commissions/` (2):** `commissionPaymentService`, `rates`.
- **`passport/` (1):** `PassportExtractionService` (Gemini + Mistral fallback).
- **Root services (11):** `ehajj`, `ehajjDocuments`, `ehajjRegistrations`, `groundStaff`, `agentStatus`, `analyticsPeriod`, `landingHero`, `publicSite`, `roomUpgradePricing`, `specialRequests`, `visaPolicy`.

### Background Workers & Intervals (`src/index.ts` & Modules, all `.unref()`)
- **Startup gates:** `assertRegistrationReady()` (blocks startup if AI registration is enabled & misconfigured), `ensureDefaultData()`, `ensureBucket()`.
- **`startChannelWorker()` (`ChannelQueue.ts`):** 1 or 2 workers (`CHANNEL_WORKERS=2`), polls every **1s** (up to 10 jobs/tick).
- **`startOtaMaintenance()` (`ota/maintenance.ts`):** **6 independent 60s stages** — `payment queue` (`processOtaPayments`), `supplier inbox` (`processDuffelEvents`), `booking maintenance` (`maintainBookings`), `package holds` (`maintainPackageHolds`), `package notices` (`maintainNotices`), `package reminders` (`maintainReminders`).
- **Session expiry & media purge (`src/index.ts`):** every **30 min** (`expireStaleSessions` + `purgeRetainedMedia`).
- **In-memory rate-limit cleanup intervals:** `app.ts` (60s API throttle), `routes/index.ts` (5m contact/callback), `routes/agents.ts`, `channelRateLimit.ts`.

### Health & Readiness Endpoints (`routes/health.ts`)
- `GET /api/healthz`: Liveness probe returning `200 { status: "ok" }`.
- `GET /api/readyz`: Verifies required DB tables/columns (`payments`, `paystack_settlements`, `bookings`, conditionally all 7 OTA tables if OTA enabled/present, and `ai_registration_jobs` if AI registration enabled); returns `200 { status: "ready" }` or `503 { status: "unavailable" }`.
- `GET /api/health/details`: Clerk-authenticated presence probe for AI registration, WhatsApp, Telegram, and R2 (no secrets exposed).

---

## 4. Frontend Portal Map (`artifacts/raudah-travels/src/`)

> **Design System & Invariants:** Nusuk-inspired cross-portal UI redesign (Phases 0–6 deployed) preserving FlyRaudah's official Royal Indigo `#2D3199`, Deep Navy `#1C1F66`, Warm Orange `#FF3B00`/`#F46421`, and `/logo.png`. Zero `oklch()` in base tokens or ID tags (for `html2canvas` PDF export compatibility). See [`.ai/nusuk-ui-redesign/README.md`](../.ai/nusuk-ui-redesign/README.md).

### Top-Level Routes (`App.tsx` — Clerk + `AccountSession` + `RouteErrorBoundary` + Wouter)
- **Public:** `/`, `/packages`, `/packages/:id`, `/become-agent`, `/about`, `/contact`, `/privacy`, `/terms`, `/faq`.
- **Auth:** `/sign-in/*?`, `/sign-up/*?`, `/forgot-password/*?` (`AuthEntry`), `/auth/redirect` (`AccountGate`).
- **Mobile Starter (`/app/*?`, `TravelApp`):** `/app`, `/app/login`, `/app/signup`.
- **OTA Flights & Hotels:** `/flights/*?` (`/flights`, `/flights/checkout/:offerId`, `/flights/confirmation/:id`), `/hotels/*?` (`/hotels`, `/hotels/checkout/:quoteId`, `/hotels/confirmation/:id`), `/travel/bookings/:id` (`TravelBooking`).
- **Pilgrim Dashboard (`/dashboard/*?`, `UserDashboard` on `PortalShell`):**
  `/dashboard`, `/my-trips`, `/bookings`, `/bookings/:id`, `/bookings/:id/pay`, `/book/:id`, `/packages` (redirects `/packages`), `/payments`, `/documents`, `/card`, `/card/:id` (`PilgrimPass`), `/visa`, `/profile`, `/notifications`, `/support`, `/amendments`.
- **Agent Portal (`/agent/*?`, `AgentPortal` on `PortalShell`, gates suspended/blocked):**
  `/agent`, `/clients`, `/packages`, `/bookings`, `/my-trips`, `/notifications`, `/visas`, `/wallet`, `/commissions`, `/support`, `/profile`.
- **Admin & Staff Console (`/admin/*?`, `AdminConsole` with RBAC `useGetMyPermissions` / `useEhajjAccess` / `useDocumentLibraryAccess` — 32 routes):**
  `/admin`, `/analytics`, `/ai`, `/packages`, `/bookings`, `/payments`, `/pilgrims`, `/ground-staff`, `/book-pilgrim`, `/document-library`, `/id-tags`, `/passports`, `/visa-management`, `/amendments`, `/ai-registrations`, `/agents`, `/commission-payments`, `/bank-accounts`, `/users`, `/support`, `/enquiries`, `/chat`, `/staff`, `/activity`, `/booking-form`, `/backup` (`super_admin` only), `/settings`, standalone `/ehajj` (exits console chrome), plus Travel Distribution `/ota`, `/ota-reservations`, `/ota-follow-ups`, `/ota-api`.

### Shared Frontend Libraries & UI Kits
- **`src/lib/` (23 modules):** `pilgrim-checkout`, `package-payment`, `package-registration`, `packagePresentation`, `booking-slip`, `bookingSnapshot`, `agent-wallet`, `commissionPayments`, `ehajj`, `groundStaff`, `ota`, `otaVisibility`, `travelSearch`, `flightItineraryPdf`, `passportScan`, `portrait`, `specialRequests`, `upload`, `deskDraft`, `routeMetadata`, `providerDisplay`, `placesData`, `utils`.
- **`src/components/nusuk/` (8):** `PortalShell`, `BentoTile`, `BottomSheet`, `DigitalPilgrimCard`, `DigitalWalletHero`, `JourneyStepper`, `ResponsiveDataView`, `StickySummaryPanel`.
- **`src/components/ota/` (26 files)**, **`src/components/ui/` (55 shadcn primitives)**, **`src/hooks/` (4: `useFormFieldConfig`, `useOnlineStatus`, `use-mobile`, `use-toast`)**, **`src/utils/printReceipt.ts`**.

---

## 5. Test Suite & Browser QA Inventory

### Vitest Suites (`artifacts/api-server/tests/` — 51 `.test.ts` Files)
Configured with `fileParallelism: false` (+ helpers in `tests/helpers/`: `ota-contract.ts`, `test-pool.ts`). Latest full CI run on `20771d6`: **640/640 passing**.

- **22 Protected Frontend / UI Contract Suites:**
  - *Public / App (4):* `navbar`, `footer`, `public-travel-design`, `travel-app`.
  - *Pilgrim / Agent / Checkout (8):* `pilgrim-dashboard`, `pilgrim-checkout`, `assisted-registration`, `flight-schedule-picker`, `batch-passport-upload`, `booking-form-fields`, `special-requests`, `account-session`.
  - *Admin / Portal UI (6):* `channel-registration-ui`, `document-library-ui`, `ehajj-workspace`, `ground-staff`, `analytics-portrait`, `storage-capacity-notice`.
  - *OTA UI / Visibility (4):* `ota-navigation`, `ota-ui-state`, `ota-visibility`, `travel-search-ui`.
- **29 Backend Unit & Embedded-PostgreSQL Integration Suites:**
  - *OTA / Suppliers / FX / Contract (10):* `ota` (PG, incl. EHajj), `ota-api-contract`, `ota-developer-tools`, `ota-flight-suppliers`, `ota-readiness`, `ota-workers`, `duffel-signatures`, `exchange-rates`, `travelport`, `travelport-hotels`.
  - *Channels / Registration / OCR / Templates / Docs (13):* `registration` (PG), `twilio-whatsapp-registration` (PG), `connections`, `chat-commands`, `extraction`, `passport-scan-fallback`, `package-summary-and-broadcast`, `package-templates`, `package-tools`, `schedule-channel-delivery`, `schedule-preview`, `travel-attachments`, `travel-documents`.
  - *Payments / Pricing / Commissions (4):* `paystack-proof`, `slip-reader`, `child-fare-pricing`, `commission-payments` (PG).
  - *Public SSR & Pool (2):* `public-site`, `test-pool` (PG).

### Playwright Browser QA (`qa/public-ui/`)
- Files: `check.py` (orchestrator), `fixture.mjs` (synthetic test-only Vite build), `travel_cases.py`, `pilgrim_cases.py`, `agent_cases.py`, `admin_cases.py`, `requirements.txt`, `README.md`.
- Flags: `--travel-only`, `--pilgrim-only`, `--agent-only`, `--admin-only`, `--channels-only`, `--compare`, `--baseline-only` across `1440×900`, `390×844`, and `375×667` (183 checks in full run).

---

## 6. Operational & Production Readiness Checklist

### Encryption & Signing Keys
- **`SETTINGS_ENCRYPTION_KEY` (REQUIRED, 64-char hex):** Used for AES-256-GCM encryption (with AAD) of stored DB credentials across AI Registration (`site_settings.ai_registration_config`), OTA (`site_settings.ota_config`), and EHajj (`ehajj_connections` + `ehajj_registrations`), AND for HMAC-SHA256 signing of WhatsApp receipt PDF URLs and printed QR verification codes (`receiptPdf.ts`). Must remain permanent and backed up.
- **`SESSION_SECRET`:** Listed in `.env.example` and auto-generated in `render.yaml`, but **unused anywhere in runtime `src/`** (authentication is exclusively Clerk).

### Environment Variable Gaps (`.env.example` vs. Runtime `src/`)
- **Active in code, undocumented in `.env.example`:**
  - *Payments / Channels / Rollout:* `PACKAGE_PAYSTACK_MODE`, `PACKAGE_PAYSTACK_PREVIOUS_SECRET_KEY`, `PACKAGE_REMINDERS`, `PACKAGE_FOLLOWUPS_FROM`, `PACKAGE_NOTICES`, `CHANNEL_PAYMENT_CHECKS`, `CHANNEL_SCHEDULE_PHOTOS`, `CHANNEL_WORKERS`, `AI_REGISTRATION_AUTO_APPROVE_CLEAN`, `AI_REGISTRATION_AGENT_INSTANT_PAYMENT`, `WHATSAPP_START_MESSAGE`, `WHATSAPP_JOURNEY_TEMPLATE`, `TWILIO_HOLD_REMINDER_SID`, `TWILIO_JOURNEY_CONTENT_SID`, `TWILIO_WHATSAPP_SANDBOX_JOIN`, `META_HOLD_REMINDER_TEMPLATE`, `META_HOLD_REMINDER_LANGUAGE`, `LOG_LEVEL`.
  - *Travelport OTA (14 vars):* `TRAVELPORT_{TEST,LIVE}_{CLIENT_ID,CLIENT_SECRET,USERNAME,PASSWORD,PCC,ACCESS_GROUP}`, `TRAVELPORT_PAYSTACK_{TEST,LIVE}_SECRET_KEY`.
  - *Build / Dev / Railway:* `BASE_PATH`, `FRONTEND_PORT`, `VITE_PORT`, `RAILWAY_ENVIRONMENT_ID`, `RAILWAY_SERVICE_ID`.
- **In `.env.example`, unused in runtime `src/`:** `SESSION_SECRET`, `OTA_DEFAULT_RATES_AS_OF` (plus `VITE_MAPBOX_TOKEN`, referenced only in dead legacy `components/flights/FlightMapExplorer.tsx`).

### Public Webhooks & Callback Endpoints (Exempt from Clerk `activeAccount` + API Throttle)
- `POST /api/payments/paystack/webhook` (shared package + OTA Paystack) & `GET /api/payments/paystack/channel-return`
- `POST /api/ota/payments/webhook` (OTA Paystack alias) & `GET/POST /api/ota/duffel/webhook/:mode`
- `POST /api/whatsapp/twilio/webhook` (Twilio) & `GET/POST /api/whatsapp/webhook` (Meta Cloud API)
- `POST /api/telegram/webhook`
- Public verification/receipt checks: `GET /api/payments/receipts/check`, `GET /api/payments/receipts/FlyRaudah.pdf` (HMAC-signed, 30-minute TTL).

### External Dependencies (13)
1. Neon PostgreSQL
2. Clerk (Auth & Sessions — `VITE_CLERK_PUBLISHABLE_KEY` required at frontend build time)
3. Paystack (packages, OTA, agent wallet)
4. Cloudflare R2 (S3-compatible private passport/document storage)
5. Resend REST API / Nodemailer SMTP (credentials stored in DB `site_settings`, not env)
6. Twilio WhatsApp / Meta WhatsApp Cloud API
7. Telegram Bot API
8. Google Gemini + Mistral AI (passport OCR & package description drafts)
9. Duffel v2 (international flights & stays)
10. Bilalsadasub (domestic flights)
11. Nuitee (hotels & flights)
12. Travelport JSON v11 (GDS/NDC air & hotels)
13. EHajj HTTPS API (standalone portal), plus Frankfurter / ExchangeRate-API (FX reference rates)

### Open Operational & Repo Discrepancies to Track
1. **Migration & Schema Drift:** 18/36 SQL migrations missing from `lib/db/drizzle/meta/_journal.json`; `archive_reason` column missing from SQL migrations `0000`–`0035`; `legacy_upload_grants` and `package_notices` exist in SQL only (missing Drizzle `pgTable` declarations).
2. **WhatsApp Production Utility Templates:** All 9 Twilio utility templates (`flyraudah_*_v1`) are submitted/received with 0 approved yet and shared Twilio sandbox (`+14155238886`) still configured (out-of-window WhatsApp notices skip cleanly until approved).
3. **Deployment Config Parity:** `render.yaml` (`GEMINI_PASSPORT_MODEL=gemini-2.5-flash`) and `nixpacks.toml` (`nodejs_24`) have been aligned with CI/code defaults; neither uses `--import ./railway-booking-rollout.mjs` (which is Railway-production-specific in `railway.toml`).
4. **Root Clutter:** Tracked legacy scratch/proposal files remain at repository root (`scratch-*`, `test-init.ts`, `test-packages*.json`, `test-print.*`, `dom.txt`, `seed.mjs`, `bilalsada_proposal/`, `rimi_starlink_proposal/`) — inspect before executing or pruning.

---

## 7. Local Development & Verification Commands

```powershell
# Install dependencies (Node 24, pnpm 10.33.0)
pnpm install --frozen-lockfile

# Run API (port 8080) and frontend (port 5173) in separate terminals
pnpm run dev:api
pnpm run dev:frontend

# Typecheck across libs, artifacts, scripts, and mobile OTA client
pnpm run typecheck

# Production builds
pnpm run build:api
pnpm run build:frontend

# Codegen & OTA contract docs
pnpm --filter @workspace/api-spec run codegen
pnpm run docs:ota

# Full API + UI test suite (51 suites)
pnpm --filter @workspace/api-server run test
```

For the fast 22-suite protected UI contract gate and browser QA commands, see [`.ai/nusuk-ui-redesign/05-progress-tracker.md`](../.ai/nusuk-ui-redesign/05-progress-tracker.md).

---

## 8. Key Documentation Links
- [Shared AI Memory Root](../.ai/memory.md)
- [Nusuk-Inspired UI Redesign Blueprint & Tracker](../.ai/nusuk-ui-redesign/README.md)
- [Booking Channel Rollout & Production Overrides](BOOKING_CHANNEL_ROLLOUT.md)
- [Package Notifications & Templates](PACKAGE_NOTIFICATIONS.md)
- [Package publication, acquisition and launch checks](PACKAGE_CATALOGUE.md)
- [Launch acceptance, monitoring and release decision](LAUNCH_ACCEPTANCE.md)
- [OTA Launch Readiness](OTA_LAUNCH_READINESS.md) · [OTA Flight Suppliers](integrations/OTA_FLIGHT_SUPPLIERS.md) · [OTA Mobile API](OTA_MOBILE_API.md) · [OTA App Starter](OTA_APP_STARTER.md)
- [EHajj Integration Review](integrations/EHAJJ_INTEGRATION_REVIEW.md)
