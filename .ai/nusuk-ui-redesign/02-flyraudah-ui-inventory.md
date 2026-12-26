# 02 — FlyRaudah Frontend Inventory & Protected Test Contracts

> **Purpose:** Complete source-code map of `artifacts/raudah-travels` (routes, pages, portal modules, shared components, print views, mobile responsiveness gaps) AND the **exact protected test/selector contracts** across all 22 Vitest UI test suites so zero features or tests regress during the redesign.

---

## 1. Frontend Stack & Configuration (`artifacts/raudah-travels`)

- **Core Stack:** React `19.1.0` (exact workspace pin), TypeScript `~5.9.2`, Vite `^7.3.2` (`vite.config.ts`, `@` -> `src`, `@assets` -> `attached_assets`, `/api` proxy -> `localhost:${PORT||8080}`, build output `dist/public`), Wouter `^3.3.5`, TanStack Query `^5.90.21` + `@tanstack/react-virtual`, Clerk `@clerk/react ^6.4.7`.
- **Styling:** Tailwind CSS v4 (`@tailwindcss/vite`, no `tailwind.config.*`), `src/index.css` (263 lines, `@theme inline` + `:root`/`.dark` HSL variables, `.shadow-brand*`, `.shadow-cta`, `.glass*`, `@media print` for `[data-ota-print]`), `tw-animate-css`, `@tailwindcss/typography`, shadcn/ui (`new-york`, 51 primitives in `src/components/ui/`).
- **UI & Domain Libraries:** 26 `@radix-ui/*` packages, `lucide-react`, `react-icons`, `framer-motion`, `recharts`, `embla-carousel-react`, `vaul` (`ui/drawer.tsx`), `sonner`, `cmdk`, `react-day-picker`, `react-hook-form` + `zod`, `jspdf` + `jspdf-autotable`, `html2canvas@1.4.1`, `exceljs`, `xlsx`, `jszip`, `pdfjs-dist`, `qrcode.react`, `react-image-crop`, `leaflet`, `browser-image-compression`.
- **Viewport & Assets (`index.html`, `public/`):**
  - Currently `<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1" />` — **missing `viewport-fit=cover`**, `theme-color`, and Apple mobile web-app meta tags; `maximum-scale=1` fails WCAG 1.4.4 pinch-zoom.
  - Fonts: Google Fonts loads `Lato` (`300/400/700/900`) and `Amiri` (`400/700`).
  - Public assets: `logo.png`, `favicon.svg`, `opengraph.jpg`, `Raudah_Travels_Staff_Training_Manual.pdf`, `FlyRaudah-Document-Library-Cheat-Sheet.pdf`, `videos/raudah-whatsapp-launch-{web,mobile}.{mp4,jpg}`.
- **Dead/Unused Legacy Files (0 runtime imports — DO NOT wire into new layouts; keep untouched or remove only with test check):**
  - `src/components/flights/*` (8 files), `src/pages/flights/{FlightAdmin,FlightSearch,FlightCheckout,FlightConfirmation}.tsx`, `src/pages/hotels/{HotelDetail,HotelSearch,HotelCheckout,HotelConfirmation}.tsx`, `src/components/OtpGate.tsx`, `src/components/StorageCapacityNotice.tsx` *(unit-tested directly by `tests/storage-capacity-notice.test.ts` — DO NOT delete)*.

---

## 2. Complete Route & Portal Inventory (`src/App.tsx`)

### A. Public & Auth Routes
| Route | File | LOC | Notes |
|---|---|---|---|
| `/` | `pages/public/Home.tsx` | 488 | Full-bleed slideshow/aircraft hero + overlapping `OtaSearchWidget` + `PackageCard` + `WhatsAppLaunchSection` + `AppSection` + WhatsApp FAB |
| `/packages` | `pages/public/Packages.tsx` | 426 | Package catalogue, desktop filters + mobile filter `Sheet`, price slider |
| `/packages/:id` | `pages/public/PackageDetail.tsx` | 315 | Detail view, sticky desktop card, mobile safe-area CTA bar, cancellation table |
| `/become-agent` | `pages/public/BecomeAgent.tsx` | 398 | Agent recruitment & application entry |
| `/about`, `/contact`, `/faq`, `/privacy`, `/terms`, `*` | `pages/public/{About,Contact,FAQ,Privacy,Terms}.tsx`, `pages/not-found.tsx` | 21–303 | Info & legal pages (`Terms.tsx` shares cancellation table contract with `PackageDetail.tsx`) |
| `/sign-in/*?`, `/sign-up/*?`, `/forgot-password/*?`, `/auth/redirect` | `pages/auth/{SignInPage,SignUpPage,ForgotPasswordPage}.tsx`, `components/AccountGate.tsx` | 83–152 | Clerk path/hash routing + `AuthEntry` + `AccountGate` role router |

### B. Mobile Travel App & OTA Flights/Hotels (Lazy-Loaded)
| Route | File | LOC | Notes |
|---|---|---|---|
| `/app/*?` (`/app`, `/app/login/*?`, `/app/signup/*?`) | `pages/app/TravelApp.tsx` | 606 | Mobile-first starter (`min-h-[100dvh]`, 4-tab bottom nav). **Bug:** Uses custom `"raudah."` logo instead of `/logo.png`. |
| `/flights/*?` | `pages/flights/index.tsx` -> `TravelSearchPage`, `TravelCheckout`, `TravelBooking` | 20 | Delegates to `components/ota/*` |
| `/hotels/*?` | `pages/hotels/index.tsx` -> `TravelSearchPage`, `TravelCheckout`, `TravelBooking` | 20 | Delegates to `components/ota/*` |
| `/travel/bookings/:id` | `components/ota/TravelBooking.tsx` | 747 | Confirmation, payment callback, `[data-ota-print]` itinerary, PDF download, support |

### C. Pilgrim Portal (`/dashboard/*?` — Roles: `user`, `pilgrim`)
- Shell: `pages/dashboard/UserDashboard.tsx` (324L; fixed `w-[240px]` desktop sidebar + 5-item mobile bottom bar + Radix bottom "More" sheet).
- Pages:
  - `/dashboard` — `UserDashboardIndex.tsx` (319L: KPIs, `TravelUpdates`, `ChannelRegistrationCard`, recent payments, upcoming trips, quick links)
  - `/dashboard/my-trips` — `DashboardMyTrips.tsx` -> `components/ota/MyTravelTrips.tsx` (309L)
  - `/dashboard/bookings`, `/dashboard/bookings/:id` — `DashboardBookings.tsx` (505L)
  - `/dashboard/bookings/:id/pay` — `DashboardPayExisting.tsx` (304L: Paystack balance checkout & receipt)
  - `/dashboard/book/:id` — `BookingWizard.tsx` (1,234L: 5-step wizard + `PassportScanner` + `FlightSchedulePicker` + `SpecialRequestSelector` + Paystack)
  - `/dashboard/payments` — `DashboardPayments.tsx` (201L + `printReceipt`)
  - `/dashboard/documents` — `DashboardDocuments.tsx` (206L)
  - `/dashboard/visa` — `DashboardVisa.tsx` (193L)
  - `/dashboard/amendments` — `DashboardAmendments.tsx` (270L)
  - `/dashboard/notifications` — `DashboardNotifications.tsx` (148L)
  - `/dashboard/support` — `DashboardSupport.tsx` (275L)
  - `/dashboard/profile` — `DashboardProfile.tsx` (147L)

### D. Travel Agent Portal (`/agent/*?` — Role: `agent`, gates suspended/blocked)
- Shell: `pages/agent/AgentPortal.tsx` (291L; flat non-fixed `w-64` desktop sidebar + mobile bottom bar + Radix bottom "More" sheet). *(Note existing bug at L28: desktop `NavItem` uses `useRoute(`${href}/*`)` which misses exact non-root paths.)*
- Pages:
  - `/agent` — `AgentOverview.tsx` (346L: 4 KPIs, `TravelUpdates`, `ChannelRegistrationCard mode="agent"`, Wallet hero + recent txs + print receipt, recent clients)
  - `/agent/clients` — `AgentClients.tsx` (1,980L: roster + 5-step single/batch registration + `PassportScanner` + `BatchPassportUpload` + Paystack/Wallet)
  - `/agent/packages` — `AgentPackages.tsx` (251L: discounted packages + `CountdownBanner`)
  - `/agent/bookings` — `AgentBookings.tsx` (785L: status tabs, payment & detail dialogs)
  - `/agent/wallet` — `AgentWallet.tsx` (241L: wallet hero + **`<WalletApprovals owner />`** + tx history & receipt print)
  - `/agent/commissions` — `AgentCommissions.tsx` -> `AgentStatementView.tsx` (389L)
  - `/agent/visas` — `AgentVisas.tsx` (243L), `/agent/my-trips` (`MyTravelTrips.tsx`), `/agent/notifications`, `/agent/support`, `/agent/profile` (`AgentProfile.tsx`, 260L)

### E. Admin & Staff Console (`/admin/*?` — Roles: `super_admin`, `admin`, `staff`)
- Shell: `pages/admin/AdminConsole.tsx` (545L; collapsible `w-60`/`w-16` desktop sidebar + RBAC permission filtering via `useGetMyPermissions()`, `useEhajjAccess()`, `useDocumentLibraryAccess()` + mobile bottom bar prioritizing `Ground Staff` for field staff).
- **Standalone Exception:** `/admin/ehajj` (`AdminEhajj.tsx`, 1,869L) intentionally returns early **outside** `AdminConsole` chrome as a full-viewport workspace (`Esc` exits). Keep this behavior intact!
- **All 32 Admin Routes:**
  - Core & Analytics: `AdminOverview.tsx` (268L), `AdminAnalytics.tsx` (765L), `AdminAiAssistant.tsx` (485L), `AdminActivity.tsx` (432L)
  - Packages & Bookings: `AdminPackages.tsx` (1,023L + `GlobalPackageDatesDialog.tsx`), `AdminBookings.tsx` (805L), `AdminBookPilgrim.tsx` (2,335L + `AgentPicker` + `WalletApprovals` + duplicate sneak-peek + `ReactCrop`), `AdminAmendments.tsx` (289L), `AdminBookingForm.tsx` (294L)
  - Finance & Agents: `AdminPayments.tsx` (1,119L), `AdminAgents.tsx` (1,833L), `AdminCommissionPayments.tsx` (1,875L + 7 subcomponents in `components/admin/commissions/`), `AdminBankAccounts.tsx` (196L)
  - Pilgrims, Visas & Field Ops: `AdminPilgrims.tsx` (2,740L), `AdminGroundStaff.tsx` (262L + `GroundPilgrim.tsx`), `AdminIdTags.tsx` (856L — `html2canvas` + `jsPDF`), `AdminPassports.tsx` (671L), `AdminVisaManagement.tsx` (756L), `AdminDocumentLibrary.tsx` (2,190L + `DocumentPdfPreview` + `DocumentUploadQueue`)
  - Channels, Comms & Users: `AdminAiRegistrations.tsx` (3,325L) + `ChannelConversationsInbox.tsx` (1,396L), `AdminSupport.tsx` (407L), `AdminEnquiries.tsx` (271L), `AdminTeamChat.tsx` (362L), `AdminUsers.tsx` (508L), `AdminStaff.tsx` (682L)
  - System, EHajj & OTA: `AdminSettings.tsx` (1,335L + `RegistrationAgentSettings.tsx` 835L), `AdminBackup.tsx` (838L, `super_admin` only), `AdminEhajj.tsx` (1,869L), `AdminOta.tsx` (959L), `AdminOtaReservations.tsx` (265L), `AdminOtaFollowups.tsx` (141L), `AdminOtaApi.tsx` (1,255L — needs `overflow-visible` parent for sticky TOC)

### F. Print & PDF Generation Entrypoints (8 Total — DO NOT BREAK)
1. `src/utils/printReceipt.ts` (261L) — popup HTML receipt (`AdminPayments`, `DashboardPayments`, `DashboardPayExisting`)
2. `AdminIdTags.tsx` — popup batch ID tag print sheet (`@page { margin: 5mm }`) + hidden `[data-pdf-card]` `html2canvas` -> `jsPDF` export
3. `AdminPilgrims.tsx` — popup roster & ID tag print windows (`preparePrintedPortraits`)
4. `AgentOverview.tsx` & `AgentWallet.tsx` — popup wallet receipt print windows
5. `TravelBooking.tsx` & `AdminOtaReservations.tsx` — in-page `window.print()` via `body:has([data-ota-print])` in `src/index.css` + `print:hidden`
6. `lib/flightItineraryPdf.ts` — programmatic jsPDF itinerary download

---

## 3. Current Mobile Responsiveness Gaps (Redesign Targets)

1. **Missing Safe-Area & Viewport Fit:** `index.html` lacks `viewport-fit=cover`; `UserDashboard`, `AgentPortal`, and `AdminConsole` fixed mobile headers & bottom bars have **zero `env(safe-area-inset-*)` padding**.
2. **Horizontal-Scroll-Only Wide Tables (Need Mobile Card Views):**
   - `AdminAgents.tsx`, `AdminCommissionPayments.tsx`, `CommissionReportsTab.tsx`, `AgentStatementView.tsx` (`/agent/commissions`), `AdminVisaManagement.tsx`, `AdminAnalytics.tsx`, `OtaEarnings.tsx`, `GlobalPackageDatesDialog.tsx` (unwrapped `<table>` inside dialog).
3. **Rigid Unprefixed Multi-Column Form Grids:** `AgentClients.tsx` (`grid-cols-5` L1494, `grid-cols-3` L1543), `AdminPilgrims.tsx` detail modal (`grid-cols-2`/`grid-cols-3`).
4. **Nested Tab Bars & Multi-Row Filter Clutter:** `AdminCommissionPayments` (6 wrapping tabs), `AdminOta` (5 tabs + toggles), `AdminAiRegistrations` (2 tabs + 4 status pills + 2 selects), `AdminAgents` (5 tabs), `AdminDocumentLibrary` (dept nav + 7 views + 5 layouts), `AdminSettings` (12 stacked sections with no jump-bar), `AdminEhajj` (double sticky mobile headers).
5. **Divergent Shell Chrome:** 4 unrelated sidebar implementations (`UserDashboard` `240px`, `AgentPortal` non-fixed `256px`, `AdminConsole` collapsible `240px/64px`, `TravelApp` light `224px`) and 3 mismatched portal canvases (`#F0F2FF`, `#F8FAFC`, `#FAFAFC`).
6. **Cramped Touch Targets & Mobile Font Sizing:** Numerous admin/agent buttons use `h-7`/`h-8` (`28–32px`, below `44px` minimum), `Navbar` menu trigger is `w-9 h-9`, and mobile form inputs use `text-xs`/`text-sm` (triggering iOS Safari auto-zoom).

---

## 4. Protected Test & Selector Contract (ALL 22 Vitest Suites)

> **CRITICAL:** All 22 frontend-touching test suites reside in `artifacts/api-server/tests/` (aliasing `@` -> `../raudah-travels/src`). NEVER change or remove any selector, class, route, heading text, or focus behavior below without first verifying impact.

| Test Suite (`artifacts/api-server/tests/`) | Target Component(s) | Hard-Asserted DOM, Class, Text & Behavior Invariants |
|---|---|---|
| `navbar.test.ts` | `Navbar.tsx` | `<header>` MUST have `bg-white/95` & `border-[#DCE3F0]` and NOT `bg-transparent`; MUST NOT contain `38°C`, `Makkah`, `08036264607`, `08034803504`; nav wrapper has `max-w-7xl px-4 md:px-8` (NOT `container`); `header img[alt="Raudah Travels & Tours"]` has `style === null`; `[data-testid="button-mobile-menu"]` opens `[role="dialog"]` with `tel:08036264607` & `tel:08034803504` |
| `footer.test.ts` | `Footer.tsx` | Inner container has `max-w-7xl px-4 md:px-8` (NOT `container`); `footer .grid` has **exact length 5 direct children**; `children[0]` has no `tel:` links; `children[1]` has `"Contact & Offices"`, `"Head Office"`, `"Abuja Office"`, `"Niger Republic Office"`, `tel:08034803504`, `https://wa.me/08035378973` |
| `public-travel-design.test.ts` | `Home`, `Packages`, `PackageDetail`, `PackageCard`, `Terms`, `BookingWizard`, `DashboardPayExisting`, `DashboardPayments` | **`Home`:** NO `a[href="/app"]`; includes `"Raudah App coming soon"`; MUST NOT contain `"Why Choose Raudah Travels?"` or `"Begin Your Sacred Journey Today"`; `#home-hero-heading` = `"Travel simply. Pray peacefully. Explore with confidence."`; `[aria-labelledby="home-hero-heading"]` combined text = `"Travel simply. Pray peacefully. Explore with confidence.Raudah Travel & Tours"`; `[data-testid="home-hero-images"] img` = 5 on desktop (0 when disabled); mobile hero has `bg-gradient-to-br` & 0 `<img>`; `"Hajj"` filter renders `<article>`. **`PackageCard`:** `a[href="/sign-in?redirect_url=/dashboard/book/<id>"]` `"Book Now"`, signed-in `/dashboard/book/<id>`, NO nested `a a`, disabled `"Sold Out"`/`"Registration Closed"`, `"per person"`, `"Agent: ₦..."`, no `"VAT"`. **`Packages`:** `"premium"`, `"Clear filters"`, `"Try again"`, `[role="slider"]`, `[role="alert"]` `"Unable to load packages"`, `"No packages found"`. **`PackageDetail` & `Terms`:** `"Required Deposit: ₦..."`, `<table>` caption `"Package cancellation and refund rules"` (4 `tbody` rows matching `Terms`), `a[href="/terms#package-cancellations"]`, 2 booking links. **`BookingWizard`:** `#packageDepartureCity`, `#passportNumber`, `#passportIssueDate`, `#specialRequests`, `label[for="firstName"]`=`"First Name"`, `label[for="lastName"]`=`"Last Name"`, `input[type="radio"][value="4"\|"2"]`, `"Continue"`, `"Back"`, `"Clear selection"`, `"Pay Online · ₦..."`, `[role="dialog"] button` `"Continue to Paystack"`, `"Review and pay"`, `"Start a separate booking"`; MUST NOT render omitted fields (`#passportExpiry`, Bank Transfer, Cash at Office, etc.). **`DashboardPayExisting`/`Payments`:** `"Pay Online · ₦..."`, `"Check payment status"`, `"Print Receipt"`, `"Payment verification pending"`, `"Payment Confirmed!"`, `[title="Print receipt"]` on verified only, no `"Record Payment"` |
| `pilgrim-dashboard.test.ts` | `AccountGate`, `UserDashboard*`, `RouteErrorBoundary` | `h1` contains pilgrim `fullName`; empty states `"No payments yet"`, `"No upcoming trips"`, `"No bookings yet"`, `"No payments recorded"`; `[role="alert"] button` retries (`"Reload page"`); `DashboardDocuments` `[data-testid="button-upload-document"]` & `#fileUpload`; `DashboardProfile` `#fullName`, `#phone`, `button[type="submit"]` |
| `travel-app.test.ts` | `TravelApp.tsx` | `nav[aria-label="App bottom navigation"]` links `"My trips"` & `"Account"` -> `"/app/login"` for guests; `a[href="/packages/<id>"]`; `[role="status"]` `"Preparing secure sign-in"`; `"Try again"`; Clerk `/app/login`, `/app/signup`, `forceRedirectUrl="/app"` |
| `ota-navigation.test.ts` & `ota-ui-state.test.ts` | `TravelSearchForm`, `TravelSearchPage`, `FlightResults`, `TravelCheckout`, `TravelBooking`, `TravelPolicies` | `input[name="journey"]`, `[aria-label="Remove flight 3"]`, `select[aria-label="Cabin class for all flights"]`, `button[aria-label="Travellers"]`, `[aria-label="Swap airports for flight 2"]`, `"Add another flight"`, `"Search flights"`; `[aria-label="Flight search results"]` focusable (`tabIndex`) + `focus()` + `scrollIntoView`; `TravelShell` `scrollTo(0, 0)` on path change; `TravelCheckout` `given_0`/`family_0`/`passport_0`/`country_0`/`expiry_0`/`terms`, `"Save and continue"`, `"Continue at ₦..."`; **`TravelBooking` `h1` MUST have class `text-white`**, `[role="alert"]` receives focus, `"Pay ₦..."`, `"I have paid"`, `"Accept fare and pay"`, `"Download itinerary PDF"`, `"Print itinerary / voucher"`, `"Your reservation is confirmed"` |
| `ota-visibility.test.ts` | `TravelSearchForm`, `TravelSearchPage`, `Navbar`, `AppSection`, `TravelVisibilityControl` | `variant="landing"` buttons `"Packages"`, `"Flights"`, `"Hotels"`, `[data-testid="landing-packages-panel"]`, `[data-testid="travel-coming-soon-card"]` (`data-kind`, `data-status`); `Navbar` places `/packages` before `/flights` & shows `"Soon"` badge; `AppSection` links `/flights`, `/hotels`, `/dashboard/my-trips`; `TravelVisibilityControl` `[role="group"][aria-label="Flight Search visibility"\|"Hotel Search visibility"]` & toggle buttons |
| `channel-registration-ui.test.ts` | `ChannelRegistrationCard`, `RegistrationAgentSettings` | `[data-testid="channel-registration-card-{user,staff,agent}"]`, `"Connect WhatsApp / Telegram"`, `"Unlink"`, `"WhatsApp"`, `"Telegram"`, `"Open in WhatsApp"`, `"Open in Telegram"`; `RegistrationAgentSettings` `[role="radio"]` (`"Twilio WhatsApp"` / `"Meta WhatsApp Cloud API"`), inputs `#registration-{twilioAccountSid,twilioAuthToken,twilioWhatsAppNumber,whatsappPublicNumber,telegramBotUsername}`, switches `#registration-{autoApproveCleanRegistrations,agentInstantPaymentChoice}`, `"Save registration settings"` |
| `document-library-ui.test.ts` | `AdminDocumentLibrary.tsx` | `select[aria-label="Document layout"]` (5 options), `input[aria-label="Search documents"]`, `input[type="file"][multiple]`, `[role="dialog"] form` (`category`, `tags`), `<progress>`, `[aria-label="Folder information for <name>"]` contextmenu -> `[role="menuitem"]` `"Folder information"`, `[aria-label="Select <name>"]` |
| `ehajj-workspace.test.ts` | `AdminEhajj.tsx` | `"Browse packages"`, `"Packages & pilgrims"`, `"Next"`, `"Exit workspace"` (`Escape`), focus shifts to `"Packages & pilgrims"` & `[aria-label="Pilgrim summary"]`, `select[aria-label="Filter by assigned package"]` |
| `ground-staff.test.ts` | `AdminGroundStaff.tsx` | `"View full pilgrim info"`, `"Mark as done"`, `"Reopen"`, `"Visas"`, `"Tickets"`, `"Arrivals"`, `"Transport"`, `"Rooms to verify"`, `"Missing tickets"`, `"Refresh"`, `article input[type=number]`, `article select`, `article input[type=checkbox]`, `a[href*="/documents/visa"]` |
| `assisted-registration.test.ts` | `AdminBookPilgrim`, `AgentClients`, `AgentPicker`, `WalletApprovals` | `AdminBookPilgrim`: `"Add agent"`, `"Continue"`, `"Edit commission"`, `"Change"`, `"Remove agent"`, `"Review agent"`, `"Create Booking"`, `"Pay Online"`, `"Check payment status"`, `"Retry family registration"`, `"Charge wallet"`, `"Register Another for this Package"`, `"Create 2 Bookings"`, `[aria-label="Search agents"]`, `#agent-commission`. `AgentClients`: `"Next Step"`, `"Wallet"` (`aria-pressed`), `"Complete Registration"`, `"Batch"`, `"← Back to Passports"`, `"Next →"`, `"Continue to Payment →"`, `"← Back to Details"`, `"Register 2 Clients"`. `AgentPicker`: `input[type="search"]`, `"Next"`, `"Prev"`, `ArrowDown`. `WalletApprovals`: `"Review"`, `"Revoke"`, `"Confirm revocation"`, `<select>`, `article button` (`"Approve"`/`"Pay"`) |
| `flight-schedule-picker.test.ts`, `batch-passport-upload.test.ts`, `storage-capacity-notice.test.ts` | `FlightSchedulePicker`, `BatchPassportUpload`, `StorageCapacityNotice` | `"Show more flights"`, `"Change flight"`, `"Keep selected flight"`, `"Clear selection"`; `input[accept*="pdf"]`, `"Continue with"`; `[role="alertdialog"]`, `"Remind me in 30 seconds"` |
| Logic & Contract Suites (6) | Frontend libs | `account-session.test.ts`, `analytics-portrait.test.ts`, `booking-form-fields.test.ts`, `pilgrim-checkout.test.ts`, `special-requests.test.ts`, `travel-search-ui.test.ts` |

### Additional `data-testid`s to Preserve Across All Portals
- **Page roots:** `page-admin-{overview,analytics,ai,packages,bookings,payments,pilgrims,book-pilgrim,id-tags,passports,visa-management,amendments,ai-registrations,agents,commission-payments,bank-accounts,users,support,enquiries,chat,staff,activity,booking-form,settings}`, `page-agent-{overview,clients,packages,bookings,visas,wallet,commissions,profile,apply}`, `page-dashboard-{bookings,payments,documents,notifications,profile,support,amendments}`.
- **Interactive controls:** `button-{mobile-menu,sign-out,agent-signout,admin-signout,upload-document,submit-document,mark-all-read,save-profile,register-client,apply-agent,save-agent-profile,filter-special-requests,save-booking,confirm-verify,confirm-reject,save-special-request-addons,invite-staff}`, `channel-conversations-inbox`, `special-request-{selector,total-badge,addon-<id>}`, `section-special-request-addons`, `special-addon-card-<id>`, `channel-registration-{card,error}-<mode>`, `card-{booking,payment,document,notification,package}-<id>`, `row-{pilgrim,staff}-<id>`, `button-{edit-booking,view-proof,verify,reinstate,view-doc,mark-read,edit-staff,delete-staff}-<id>`, `filter-<status>`, `select-{edit-status,doc-type}`, `input-{edit-notes,verify-notes,company-name,agent-bio,profile-*,file-upload}`.
