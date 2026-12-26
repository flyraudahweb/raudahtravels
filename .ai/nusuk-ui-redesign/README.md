# FlyRaudah — Nusuk-Inspired Cross-Portal UI Redesign (Shared AI Memory & Context)

> **MANDATORY INSTRUCTION FOR ALL AI AGENTS (Antigravity, Codex, Claude Code, Cursor, Swarm Workers):**
> This folder is the **single source of truth** for the FlyRaudah Nusuk-inspired UI redesign across Public Web, Pilgrim Dashboard, Travel Agent Portal, Admin & Staff Dashboards, OTA Flights/Hotels, `/app`, and Native-Feel Mobile views.
>
> **FlyRaudah (`https://flyraudah.com.ng`) is LIVE IN PRODUCTION serving active pilgrims, travel agents, and staff daily.**
> Before editing ANY frontend file, you MUST read the required context documents below and check [`05-progress-tracker.md`](05-progress-tracker.md) to see what is already complete, what is in progress, and which tests/QA gates are required.

---

## 1. Folder Index & Reading Order

Read these in order before starting any implementation or review task:

| Order | File | Purpose |
|---|---|---|
| 1 | [`README.md`](README.md) *(this file)* | Agent rules, brand preservation guardrails, top 12 zero-regression invariants, handoff protocol |
| 2 | [`01-nusuk-design-system.md`](01-nusuk-design-system.md) | Visual audit of `nusuk/` & `docs/research/nusuk/`, Nusuk Web/Masar/App patterns, FlyRaudah color/logo/WCAG/z-index tokens, reusable component kit |
| 3 | [`02-flyraudah-ui-inventory.md`](02-flyraudah-ui-inventory.md) | Exhaustive map of every route, portal page, mobile gap, print view, and **all 22 protected Vitest UI test contracts & selectors** |
| 4 | [`03-portal-redesign-blueprint.md`](03-portal-redesign-blueprint.md) | Concrete desktop big-screen + native-feel mobile specs for all 6 surfaces, broken into safe atomic phases (**Phase 0 → Phase 6**) |
| 5 | [`04-risk-and-regression-review.md`](04-risk-and-regression-review.md) | Full severity-rated production risk matrix (`CRITICAL` → `LOW`), blast-radius analysis, per-phase QA gates, and <2-minute rollback playbook |
| 6 | [`05-progress-tracker.md`](05-progress-tracker.md) | **Live status tracker** (updated after every phase/session), verification commands, commit log, and session handoff notes |

Related repository references:
- Root AI memory: [`../memory.md`](../memory.md)
- Prior public-site Nusuk implementation notes: [`../../docs/NUSUK_UI_IMPLEMENTATION.md`](../../docs/NUSUK_UI_IMPLEMENTATION.md)
- Prior public-site Nusuk research: [`../../docs/research/NUSUK_UI_UX_RESEARCH_2026-11-05.md`](../../docs/research/NUSUK_UI_UX_RESEARCH_2026-11-05.md)
- Design reference images: `nusuk/` (15 concept/app images) and `docs/research/nusuk/` (6 live desktop/mobile captures)

---

## 2. Non-Negotiable Brand Identity Rules

1. **Preserve FlyRaudah Brand Colors — ZERO Nusuk Green/Gold:**
   - Primary Royal Indigo: `#2D3199` (hover `#25297F`, soft tint `#EEF0FF`, header band `#F8F9FF`, border `#DCE3F0`)
   - Deep Navy Indigo (dark rails, Digital Wallet, Digital Pilgrim Card): `#1C1F66` (deep anchor `#12145C`)
   - Warm Orange Accent (high-priority CTA, active indicators, spotlights): `#FF3B00` / `#F46421` (accessible small text on white: `#D63200` or `#C42D00`; orange text on dark `#1C1F66`: `#FF8149` / `#FF865F`)
   - Unified Neutral Portal Canvas: `#F6F8FE` with pure `#FFFFFF` elevated cards.
   - Emerald (`#059669`), Amber (`#D97706`), and Red (`#DC2626`) are **strictly semantic status badges only** — never brand chrome.
2. **Preserve Official FlyRaudah Logo (`/logo.png`) Everywhere:**
   - Full-color `/logo.png` on light surfaces (`Navbar`, receipts, light card headers) with **no inline `style` attribute** (asserted by `tests/navbar.test.ts`).
   - White-inverted (`brightness-0 invert`) `/logo.png` on dark `#1C1F66` surfaces (`Footer`, portal sidebars, dark mobile headers).
   - **Fix required in Phase 2:** Replace the non-official orange-square `"raudah."` wordmark in `artifacts/raudah-travels/src/pages/app/TravelApp.tsx` with official `/logo.png`.
3. **ZERO Government / Unverified Claims:**
   - Never copy Saudi Ministry of Hajj & Umrah emblems, Tawakkalna marks, official Nusuk accreditation badges, or unsubstantiated scale claims ("millions of pilgrims"). Only show verified FlyRaudah credentials and live database metrics.

---

## 3. Top 12 Zero-Regression Invariants (READ BEFORE TOUCHING CODE)

Breaking any of these will cause live revenue loss, broken prints/PDFs, security leaks, or CI failures:

1. **NO `oklch()` or `color-mix()` in base tokens or ID tags:** `AdminIdTags.tsx` uses `html2canvas@1.4.1` -> `jsPDF`, which **crashes** on Tailwind v4 `oklch()` / `color-mix()`! Keep `:root`, `body`, additive `--raudah-*` tokens, and `[data-pdf-card]` strictly in `#hex` / `hsl()` / `rgb()`.
2. **NEVER put `ReactCrop` inside Vaul `<Drawer>` or CSS-transformed containers:** All 5 face croppers (`PassportScanner`, `AdminBookPilgrim`, `AgentClients`, `AdminPilgrims`, `AdminAiRegistrations`) break on mobile swipe-to-dismiss gestures and CSS `scale()`/`transform` coordinate drift. Always use a non-draggable `Dialog` with `max-h-[90dvh]`.
3. **NEVER conditionally remount `BookingWizard` or `AgentClients` across breakpoints:** Switching `{isMobile ? <A/> : <B/>}` unmounts `PackageBookingForm`, wiping passport/personal state and killing in-flight Paystack `checkPayment()` callbacks mid-popup! Always use CSS responsive classes.
4. **ALWAYS close Radix `Dialog`/`Sheet` BEFORE launching Paystack inline popup:** Radix sets `pointer-events: none` on `<body>` while open, making the Paystack payment iframe unclickable.
5. **NEVER lift `QueryClientProvider` above `AccountSession`:** `<SessionRoutes key={user?.id ?? "guest"}>` prevents PII/wallet cache leaks on shared agency/staff computers. Keep `AccountGate` role routing (`portalFor`) and `/*?` Clerk wildcards untouched.
6. **FREEZE all 5 Paystack & payment return URL contracts:** `/dashboard/bookings/:id/pay?reference=&trxref=`, `/agent/bookings?reference=&paidBookingId=`, `/admin/book-pilgrim?paidBookingId=&reference=`, `/travel/bookings/:id?reference=`, `/api/payments/paystack/channel-return`.
7. **NEVER hide `<WalletApprovals owner />` or break `SpecialRequestSelector` pricing math:** Agent Wallet approval cards MUST remain prominent in `AgentWallet`, and `SpecialRequestSelector` must preserve `roomPreference()`, `expectedTotal`, `useFormFieldConfig()`, and all `data-testid="special-request-*"` attributes.
8. **PRESERVE all 8 Print / PDF workflows & `@media print` isolation:** Keep `data-ota-print`, `print:hidden` on all navbars/sidebars/bottom-navs, `preparePrintedPortraits()`, and never apply `transform` or `contain: layout/paint` to portal main layout wrappers.
9. **NEVER clip `TravelSearchForm` popovers or break Wouter scroll/focus restoration:** Keep `TravelSearchForm` ancestors free of `overflow: hidden` / `transform`, preserve `[data-booking-*]` attributes, and keep `TravelShell` `scrollTo(0, 0)` + `resultsSection` `tabIndex={-1}` focus reveal.
10. **PRESERVE Admin/Staff RBAC, Standalone `/admin/ehajj`, Duplicate Passport Sneak-Peek & Channel Desk deep-links:** Never bypass `ALL_NAV_GROUPS` permission gating, keep `AdminEhajj` early-return full-bleed shell, keep non-blocking duplicate passport history lookup (`applyPreviousPilgrimRecord`), keep `?tab=conversations&session=` deep-links, and keep `whatsappStartMessage` sync.
11. **ENFORCE Safe-Area, `100dvh`, `16px` Mobile Inputs & Z-Index Hierarchy:** Never let bottom nav overlap sticky `Book Now`/`Pay` CTAs or the WhatsApp FAB; never let `Navbar` (`z-40`) tie with Radix `Dialog`/`Sheet` (`z-[60]`) or nested `Select`/`Popover` (`z-[70]`).
12. **ZERO DB/API Mutations in UI Redesign PRs & Preserve All 22 Vitest UI Contracts:** Keep redesign PRs strictly visual/layout/responsive (one atomic phase per PR) so any phase can roll back cleanly in <2 minutes. Preserve every `data-testid`, `aria-label`, heading, and class listed in [`02-flyraudah-ui-inventory.md`](02-flyraudah-ui-inventory.md).

---

## 4. Multi-Agent Workflow & Handoff Protocol

Every AI agent working on this initiative MUST follow this 6-step loop:

1. **Read State First:** Open [`05-progress-tracker.md`](05-progress-tracker.md) to verify the exact current phase, completed commits, and any open blockers or deferred items.
2. **Claim One Atomic Phase Only:** Never combine two phases in one PR. Update the phase status in `05-progress-tracker.md` to `IN_PROGRESS` before coding.
3. **Check Contracts Before Editing:** Review the target phase's file list in [`03-portal-redesign-blueprint.md`](03-portal-redesign-blueprint.md), protected selectors in [`02-flyraudah-ui-inventory.md`](02-flyraudah-ui-inventory.md), and hazards in [`04-risk-and-regression-review.md`](04-risk-and-regression-review.md).
4. **Run Mandatory Automated Gates (Windows PowerShell 5.1 — use `;`, never `&&`):**
   - `pnpm run typecheck`
   - `pnpm --filter @workspace/raudah-travels run build`
   - Fast UI regression gate (all 22 Vitest UI test suites — exact command in `05-progress-tracker.md`)
   - Full `pnpm --filter @workspace/api-server run test` before pushing to `main`
5. **Run Browser Visual & Mobile QA Gate:** Verify both **Desktop (`1440×900`)** and **Mobile (`390×844` & `375×667`)** for zero horizontal overflow, zero bottom-bar/CTA collisions, proper safe-area clearance, crisp contrast, and zero console errors. (Do NOT submit real live bookings/payments on production.)
6. **Update Shared Memory Before Finishing:** Record the commit SHA, files changed, exact test counts, browser QA notes, and any newly discovered gotchas in [`05-progress-tracker.md`](05-progress-tracker.md) before handing off or reporting done.
