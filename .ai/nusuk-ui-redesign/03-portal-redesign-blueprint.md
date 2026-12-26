# 03 — Cross-Portal Redesign Blueprint & Phased Delivery Plan

> **Purpose:** Concrete surface-by-surface UI/UX specifications for applying FlyRaudah's Nusuk-inspired big-screen desktop and native-feel mobile design across **all 6 product surfaces**, sequenced into **7 atomic, zero-downtime phases (Phase 0 → Phase 6)**.
>
> **Strict Rule:** Zero database migrations and zero API contract changes in UI redesign phases. Each phase ships as its own independently testable, <2-minute rollbackable PR.

---

## Phase 0 — Safe Foundations & Performance Guardrails (Zero Visible Disruption)

**Goal:** Install additive design tokens, fix mobile viewport/safe-area infrastructure, build the reusable `components/nusuk/` primitive kit, and split the 2.59 MB monolithic `AdminConsole` chunk — **without altering any live route's rendered DOM yet**.

- **Files:**
  - `artifacts/raudah-travels/index.html` — Update viewport meta to `width=device-width, initial-scale=1.0, viewport-fit=cover` (remove `maximum-scale=1`), add `<meta name="theme-color" content="#1C1F66" />` and `apple-mobile-web-app-capable` / `status-bar-style`.
  - `artifacts/raudah-travels/src/index.css` — Append strictly **additive** `--raudah-*` tokens and `.raudah-*` utilities in `#hex`/`hsl()` ONLY (**ZERO `oklch()`**, **ZERO edits** to existing `:root` vars or `[data-ota-print]` rules).
  - `artifacts/raudah-travels/src/components/nusuk/` — Create `PortalShell.tsx`, `BentoTile.tsx`, `DigitalWalletHero.tsx`, `DigitalPilgrimCard.tsx`, `JourneyStepper.tsx`, `BottomSheet.tsx`, `StickySummaryPanel.tsx`, `ResponsiveDataView.tsx`.
  - `artifacts/raudah-travels/vite.config.ts` & `src/App.tsx` / `AdminConsole.tsx` — Add Vite `manualChunks` (`vendor-react`, `vendor-clerk`, `vendor-radix`, `vendor-charts`, `vendor-pdf`) and lazy-load `TravelBooking` + heaviest Admin sub-pages (`AdminEhajj`, `AdminAiRegistrations`, `AdminBookPilgrim`, `AdminIdTags`, `AdminAnalytics`, `AdminDocumentLibrary`, `AdminOta*`) behind `<Suspense>` + `RouteErrorBoundary`.

---

## Phase 1 — Public Web Polish (`/`, `/packages`, `/packages/:id`, `Navbar`, `Footer`, Info Pages)

**Goal:** Elevate the already-live Nusuk public refinement (`docs/NUSUK_UI_IMPLEMENTATION.md`) to studio-grade finish on desktop and zero-occlusion smoothness on mobile, strictly preserving all `navbar.test.ts`, `footer.test.ts`, `public-travel-design.test.ts`, and `ota-visibility.test.ts` assertions.

- **Desktop (Big Screen `1280px–1920px`):**
  - `Navbar.tsx`: Keep `bg-white/95 border-[#DCE3F0]` and `max-w-7xl px-4 md:px-8`; lower z-index from `z-50` to `z-40` so Radix modals/Clerk popovers never tie; bump mobile menu button from `36px` to `44px` (`w-11 h-11`).
  - `Home.tsx`: Preserve user-approved full-bleed slideshow/aircraft hero + overlapping white `OtaSearchWidget` card + exact `#home-hero-heading` text; refine `#2D3199` active product tabs; add a clean **5-Step Horizontal Circular Journey Strip** (`Browse → Upload Passport → Verify & Pay → Receive Visa → Travel Peacefully`) between Hero and Featured Packages; polish `WhatsAppLaunchSection` (`preload="metadata"` untouched) and `AppSection` (using official `/logo.png` while preserving `"Raudah App coming soon"` and no `a[href="/app"]` per test contract).
  - `Packages.tsx` & `PackageCard.tsx`: Soft `#F8F9FF` Nusuk header band with quick category chips (`All`, `Hajj`, `Umrah`, `Ramadan`, `Visa Only`), desktop sticky left filter rail (`lg:w-72`), strict `aspect-[16/10] object-cover` photography, upfront NGN price + deposit note, crisp dual actions.
  - `PackageDetail.tsx`: Soft `#F8F9FF` title/price header, responsive gallery, **4-column circular-icon Highlight Strip** (Duration, Departure, Star Rating, Availability), section anchor pills, scannable inclusion checklist + collapsible cancellation summary (preserving exact `<table>` caption & 4 rows), sticky right-hand Booking Summary card.
- **Mobile (`375px–430px`):**
  - **Zero-Occlusion WhatsApp FAB:** Offset floating WhatsApp button safely above `PackageDetail` sticky CTA bar and `env(safe-area-inset-bottom)` (`bottom-24 md:bottom-6`) so it NEVER overlaps headlines or CTAs (beating Nusuk's `home-mobile.png` flaw).
  - Clean full-width bottom `FilterSheet` (`rounded-t-[28px]`, `max-h-[85dvh]`), `16px` inputs, `44px+` touch targets.
- **Image Optimization:** Convert oversized local PNGs (`hero-kaaba.png` 1.55 MB, `medina-mosque.png` 1.60 MB, `consultancy.png` 1.61 MB) to WebP (<150 KB each) with explicit `aspect-*` containers.

---

## Phase 2 — OTA Flights/Hotels & `/app` Mobile Starter (`/flights/*`, `/hotels/*`, `/travel/bookings/:id`, `/app/*`)

**Goal:** Unify OTA search/checkout/confirmation and `/app` onto FlyRaudah's exact Nusuk design language and fix `/app`'s brand logo mismatch.

- **Official Brand Fix:** Replace custom `"raudah."` wordmark in `TravelApp.tsx` with official `/logo.png`.
- **Desktop OTA:** Unified `#F6F8FE` canvas, soft `#F8F9FF` header bands, sticky left filter rail on `FlightResults`, clean Nusuk-proportioned offer cards, `StickySummaryPanel` fare/room breakdown in `TravelCheckout`. Preserve `SearchPopoverContent` ancestor rules (no `overflow-hidden`/`transform`), Wouter scroll-to-top, `resultsSection` focus reveal, `TravelBooking` `h1.text-white`, and `[data-ota-print]` print styling.
- **Mobile `/app`:** Upgrade 4-tab bar to unified **5-tab frosted native bottom bar** (`Explore | Flights | My Trips | Packages | Account`, keeping `nav[aria-label="App bottom navigation"]` and guest `/app/login` links intact), atmospheric frosted header, floating active-trip status pill (`TravelUpdates`), and 2-col Bento service shortcuts (`Flights`, `Hotels`, `Packages`, `Pilgrim Portal`).

---

## Phase 3 — Auth & Pilgrim Portal + Digital FlyRaudah Pilgrim Card (`/sign-in`, `/sign-up`, `/dashboard/*`)

**Goal:** Deliver the signature Nusuk-app native feel for pilgrims on mobile and calm Bento clarity on desktop — centered on the **Digital FlyRaudah Pilgrim Card** and **Journey Stepper**.

- **Auth (`SignInPage`, `SignUpPage`, `ForgotPasswordPage`):** Calm atmospheric `#12145C → #2D3199` brand split panel on desktop + clean card on mobile; remove any `overflow-hidden` wrapping `<SignIn>`/`<SignUp>` that clips country-code dropdowns; preserve Clerk `/*?` wildcards and `forceRedirectUrl`.
- **Pilgrim Shell (`UserDashboard.tsx`):** Migrate to `PortalShell` (`#F6F8FE` canvas, desktop collapsible dark indigo rail `248px <-> 72px`, frosted mobile header, **5-tab native bottom bar** with centerpiece spotlight tab: `Home | Bookings | Card | Pay | More`, plus grouped `BottomSheet`).
- **Pilgrim Home (`UserDashboardIndex.tsx`) — Nusuk Bento Layout:**
  1. **Top Hero Split:** Active Journey Card (departure countdown, live 6-stage `JourneyStepper`, floating active-status pill for pending balance/visa/flight updates) paired with **Digital FlyRaudah Pilgrim Card Mini-Pass** (1-tap expands full-screen portrait QR pass).
  2. **Asymmetric 2-Col Quick-Action Bento:** `Book Package` (`#FF3B00`), `Pay Balance` (`#2D3199`), `Visa & Tickets` (`#1C1F66`), `WhatsApp / Telegram Desk` (`#EEF0FF`, housing `ChannelRegistrationCard`).
  3. **Restrained White KPI Strip** (`Bookings`, `Paid / Balance`, `Departures`, `Unread`) + Upcoming Trips & Recent Payments (preserving empty-state strings asserted by `pilgrim-dashboard.test.ts`).
- **Digital FlyRaudah Pilgrim Card (`DigitalPilgrimCard`):** Accessible from Home mini-pass, centerpiece mobile `Card` tab, and `DashboardVisa.tsx`. Portrait smart-pass displaying circular headshot + halo, Full Name, Pilgrim ID / Booking Ref, Package & Departure Batch, Nationality, Visa status badge, large high-contrast `QRCodeCanvas`, 1-tap Visa/Ticket PDF links, and Print/Save.
- **Booking Wizard (`BookingWizard.tsx`) & Balance Checkout (`DashboardPayExisting.tsx`):**
  - Replace plain step list with `JourneyStepper` (5 steps).
  - Desktop 2-column layout (form left + live `StickySummaryPanel` right showing base price, `SpecialRequestSelector` upgrades, children, deposit/total).
  - **CRITICAL:** Pure CSS responsive layout ONLY — never conditionally unmount `PackageBookingForm` across breakpoints; always close Radix confirmation dialog BEFORE invoking Paystack inline popup; keep `PassportScanner` `ReactCrop` in a centered non-draggable `Dialog` (`max-h-[90dvh]`).

---

## Phase 4 — Travel Agent Portal + Digital Wallet Hero & Batch Ops (`/agent/*`)

**Goal:** Transform the Agent Portal into a fast, trust-inspiring B2B command center anchored by Nusuk's **Dark Digital Wallet Hero** (with client-safe privacy mask) and Masar-style Batch Client Operations.

- **Agent Shell (`AgentPortal.tsx`):** Migrate from flat non-fixed `w-64` sidebar to shared collapsible `PortalShell` (fixing existing exact-match active route bug in `NavItem`, preserving `agentProfile.userId === profile.id` and `suspended`/`blocked` gates).
- **Mobile 5-Tab Bar:** `Home | Clients | Wallet` *(centerpiece!)* `| Bookings | More` (Packages, Visas, Commissions, My Trips, Notifications, Support, Profile, Sign Out).
- **Agent Home (`AgentOverview.tsx`) & Wallet (`AgentWallet.tsx`):**
  - Centerpiece **`DigitalWalletHero`** (`#12145C → #2D3199`, `••••••` privacy eye toggle so agents can show screens to pilgrims without exposing balances, white `Full Wallet →` pill, Received/Used/Available split, inline pending `WalletApprovals` counter).
  - **`AgentWallet.tsx`:** Keep `<WalletApprovals owner />` prominently surfaced ABOVE transaction history (two-step `Review -> Approve once` untouched, 30s polling untouched, receipt print popup untouched).
  - **Asymmetric Agent Quick-Ops Bento:** `+ Register Client` (`#FF3B00`), `Batch Passport Upload` (`#2D3199`), `Agent Packages & Discounts` (`#1C1F66`), `Client Visas` (crisp white tile). Replace loud 4-color KPI gradients with calm white KPI Bento cards.
- **Client, Batch & Commission Ops (`AgentClients`, `AgentBookings`, `AgentVisas`, `AgentStatementView`):**
  - Replace unprefixed `grid-cols-5` / `grid-cols-3` in `AgentClients.tsx` with responsive `grid-cols-1 sm:grid-cols-2 lg:grid-cols-3` grids.
  - Add mobile card stacks to `AgentStatementView.tsx` (`/agent/commissions`) so agents never wrestle horizontal `text-xs` tables on phones.
  - Add `JourneyStepper` + live `StickySummaryPanel` (respecting per-package discount > commission precedence & `discountReady` guard) to single/batch registration. Preserve `?packageId=` auto-open, `BatchPassportUpload`, and `ReactCrop` non-draggable `Dialog`.

---

## Phase 5 — Admin & Staff Dashboards — Masar Desktop Ops + Mobile Quick-Ops (`/admin/*`)

**Goal:** Bring Nusuk Masar's disciplined B2B operational clarity to FlyRaudah's 32-route Admin & Staff Console while giving field & office staff a genuine native-feel mobile experience — with **100% strict RBAC, Print/PDF, R2, and Standalone EHajj preservation**.

- **Admin/Staff Shell (`AdminConsole.tsx`):**
  - Keep collapsible dark indigo sidebar (`ALL_NAV_GROUPS` RBAC filtering untouched) + add sleek **Masar Desktop Ops Topbar** (current section breadcrumb, live pending counters for Payments, Channel Desk/Inbox, Visas, Open Support Tickets, Staff Training Manual PDF quick-link).
  - **PRESERVE** early-return standalone full-viewport shell for `/admin/ehajj` (`AdminEhajj.tsx`) and `overflow-visible` container for `/admin/ota-api` sticky TOC!
  - Mobile 5-Tab Bar: Role-aware (`Ground Staff` first for field staff; `Home | Bookings | Payments | Pilgrims | More` for admins, with grouped `BottomSheet` and safe-area padding).
- **Overview (`AdminOverview.tsx`):** Replace 6 rainbow gradient cards with calm white Masar KPI Bento cards (`tabular-nums`, clickable to action queues) + **"Needs Action Now" Ops Queue Bento** above existing Recharts Revenue/Donut charts & `OtaOperationsSummary`.
- **High-Density Desktop Tables + Mobile Card Stacks:**
  - Upgrade `AdminBookings`, `AdminPayments`, `AdminPilgrims`, `AdminVisaManagement`, `AdminAgents`, `AdminCommissionPayments`, `AdminAnalytics`, `AdminPassports`, and `GlobalPackageDatesDialog` with sticky filter toolbars, horizontal scroll-snap status chips, slide-over detail drawers (preserving list scroll), and `md:hidden` mobile cards for every currently horizontal-only table.
  - `AdminCommissionPayments` & `AdminAgents`: Convert multi-row wrapping tabs on mobile to clean horizontal scrollable pill tabs (`overflow-x-auto no-scrollbar`).
- **Walk-in Registration (`AdminBookPilgrim.tsx`), Ground Staff (`AdminGroundStaff.tsx`), ID Tags (`AdminIdTags.tsx`), & Document Library (`AdminDocumentLibrary.tsx`):**
  - `AdminBookPilgrim`: Add `JourneyStepper` + live sticky summary; preserve 350ms duplicate passport sneak-peek (`applyPreviousPilgrimRecord`, `⚑` repeat badge), `AgentPicker`, `WalletApprovals`, and non-draggable `ReactCrop` `Dialog`.
  - `AdminGroundStaff`: Enhance mobile-first field roster cards with `44px+` touch buttons, quick room verification pills, and clear visa/ticket actions (preserving all `ground-staff.test.ts` buttons/inputs).
  - `AdminIdTags`: **NEVER apply Tailwind v4 `oklch` utilities to `[data-pdf-card]` / `LandscapeCard` / `PortraitCard`**; polish surrounding filter/toolbar UI only.
  - `AdminDocumentLibrary`: Polish toolbar & mobile view switcher while preserving all `document-library-ui.test.ts` controls and `contextmenu` actions.

---

## Phase 6 — WhatsApp/Telegram Channel Desk, Live Inbox & Settings (`AdminAiRegistrations`, `ChannelConversationsInbox`, `AdminSettings`, `AdminTeamChat`)

**Goal:** Polish FlyRaudah's highest-velocity real-time collaboration tools for both desktop dispatch desks and mobile staff on the move.

- **Channel Registrations Desk & Live Inbox (`AdminAiRegistrations.tsx`, `ChannelConversationsInbox.tsx`):**
  - Fix hardcoded `h-[calc(100dvh-210px)]` / `lg:h-[calc(100vh-230px)]` to fluid `flex-1` + `100dvh` safe-area math so the bottom **Reply Composer** & **"Pause bot on reply"** switch sit cleanly above the mobile bottom bar and iOS soft keyboard.
  - Refine split-pane Inbox cards, department handoff timeline (`Department Progress` / `Handoff -> Dept`), and Registration Review drawer/modal (keeping `ReactCrop` in a non-draggable `Dialog`, preserving duplicate sneak-peek, `SpecialRequestSelector`, Paystack link generation, and `?tab=conversations&session=` deep-links).
- **Admin Settings (`AdminSettings.tsx` + `RegistrationAgentSettings.tsx`):**
  - Add a clean **sticky left section rail (desktop) / horizontal jump pills (mobile)** across the 12 settings sections so admins stop scrolling 1,335 lines to find Paystack, Landing Hero, Special Request Add-ons, or `whatsappStartMessage` — while keeping all DOM IDs (`#registration-*`), `[role="radio"]` switches, and `["public-channel-registration-home"]` cache invalidation 100% intact.
- **Team Chat (`AdminTeamChat.tsx`):** Upgrade `calc(100vh - 200px)` to `100dvh` safe-area layout matching `ChannelConversationsInbox`.
