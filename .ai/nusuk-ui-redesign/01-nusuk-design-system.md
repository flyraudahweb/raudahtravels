# 01 — Nusuk-Inspired Design System (FlyRaudah Brand Edition)

> **Purpose:** Translates the best desktop ("big screen" Web + Nusuk Masar B2B) and native mobile app patterns from Nusuk into a cohesive FlyRaudah design system that **strictly preserves FlyRaudah's Royal Indigo (`#2D3199`), Deep Navy (`#1C1F66`), Warm Orange (`#FF3B00`/`#F46421`), and Official Logo (`/logo.png`)** while improving on Nusuk's documented usability pain points.

---

## 1. Visual Audit of Reference Assets

### A. User-Provided `nusuk/` Folder (15 Files — 12 Distinct Visual Studies)
| Asset File(s) | Subject | Key UI / UX Pattern to Adopt for FlyRaudah | What NOT to Copy |
|---|---|---|---|
| `3e727ba5a529457d96941fe42b63e9c7.png` *(duplicates: `...c7jjjj.png`, `...gc7.png`)* | 3-phone mobile concept (Splash, Bento Home, Countdown) | Atmospheric header with contextual status + overlapping white `rounded-t-[28px]` sheet; full-width hero Bento card (`+` CTA square) over asymmetric 2-col Bento pair; elevated utility countdown widget; 5-tab bottom bar | Green/gold palette |
| `dadef5f13279c393b8da3b516e74703f.png` *(duplicate: `...ggg.png`)* | 4-phone concept (Explore, Discover, Services/Wallet, Care) | **Screen 3 (Services)** blueprint for Agent Wallet & Pilgrim Quick-Services: Dark Hero **Digital Wallet Card** with top-right crisp white pill CTA + **masked balance (`•••••`) + eye visibility toggle**; asymmetric 2-col Bento tiles (`+`/`↗`); segmented pill toggle (`Makkah \| Madinah`); rounded bordered help rows | Green/gold palette |
| `e44e0891f318cd4b1f1e56d53d0eb191gg.png` | Big-screen desktop studio hero | Generous full-bleed photography breathing room; calm minimal top bar (logo left, crisp pill CTA right); bold left/clean headline hierarchy | Government accreditation / "millions" claims |
| `images (46).jpg` | Digital Certificate Promo | Verifiable QR credential inside phone frame + 5-step horizontal diamond stepper | Saudi Ministry / Tawakkalna emblems |
| `images (47).jpg` | Metadata Info Strip | Horizontal 5-item circular-icon scannable highlight strip (`What / Who / Pricing / Start / End`) | Dense promotional poster layout |
| `images (48).jpg` | Mobile Umrah Hub | Dark branded mobile header + highlighted notice card + white rounded action list rows (`Icon + Label + Chevron`) | — |
| `images (50).jpg` | Official Nusuk App Home (2025/2026) | **Floating stacked Active Trip/Permit pill card** directly under top bar (avatar left; Wallet + Bell + Grid right); atmospheric gradient centerpiece with progress arc; 3 minimalist quick-action icons | — |
| `images (51).jpg` | Official Nusuk Dark-Mode 3-Phone Showcase | High-contrast dark Bento layering (`+` corner affordances), crisp rounded media cards, clean 5-tab chrome | Full dark-only default (keep light `#F6F8FE` primary canvas for daylight readability) |
| `images (52).jpg` | Official Nusuk Home + 5-Step Vertical Rail | Full-width hero Bento + 2-col Bento pair + countdown card + **5-tab bottom bar with centerpiece Digital Card tab** + clean 5-step vertical numbered stepper inside thin bordered rail | — |
| `images (53).jpg` | Official Digital Nusuk Card | **Exact blueprint for Digital FlyRaudah Pilgrim Card**: portrait smart-pass with soft radial halo around circular headshot, Full Name, Nationality/ID number, **large centered high-contrast QR code**, serial footer | Official Nusuk Card legal title / government marks |
| `nusuk-hajj-registration-booking-feature-image.png` | Desktop Stepper + Mobile Checklist | Desktop **horizontal circular-icon Journey Stepper** connected by chevrons + mobile 4-row quick checklist card (`Step →`) with full-width pill CTA | 8 overly bureaucratic steps (compress to FlyRaudah's crisp 5–6 stages) |
| `nusuk-umrah-packages-saudi-arabia.png` | Omnichannel Package Finder | 4-tab icon product switcher (`Packages \| Hotels \| Flights \| Transport`), origin/destination swapper, 3-col tier cards (`Economy \| Standard \| Premium`), 5 soft-tinted process cards | — |

### B. Live Nusuk Web Captures (`docs/research/nusuk/` — 6 Files)
- **`home-desktop.png` & `home-mobile.png`**: Calm editorial hero + overlapping floating white search card. **Defect to beat:** `home-mobile.png` has a floating chat FAB literally covering the hero headline and lacks native bottom nav. *(Note: Preserve FlyRaudah's user-approved full-bleed slideshow/aircraft hero + overlapping white booking card per `docs/NUSUK_UI_IMPLEMENTATION.md`.)*
- **`packages-desktop.png`**: Soft-tinted header band + search/filter bar + icon metadata rows. **3 live defects to beat:** broken image aspect-ratio gap on card 3, vendor promo text baked onto photos, and **zero prices shown on cards**.
- **`detail-desktop.png` & `detail-desktop-below.png`**: Soft-tinted title/price header, asymmetric photo gallery, circular-icon highlight strip. **Defect to beat:** dense prose policy wall + bottom bar duplicating desktop header where a sticky right-hand summary card converts better.
- **`signup-mobile.png`**: Crisp 48px inputs & separated Terms vs Marketing checkboxes. **Defect to beat:** pre-browse Cloudflare friction and redundant confirmation checkboxes.

---

## 2. Desktop ("Big Screen") vs. Mobile App — & How FlyRaudah Will Be BETTER

| Dimension | Nusuk Reference Pattern | How FlyRaudah Elevates & Beats It |
|---|---|---|
| **Desktop Public Web** (`nusuk.sa` / `umrah.nusuk.sa`) | Soft-tinted page header bands, overlapping white search card, sticky filter rail, asymmetric gallery, horizontal circular Journey Stepper | Upfront transparent NGN pricing + deposit split on every card; strict `aspect-[16/10]` `object-cover` photography; unified Packages + Flights + Hotels switcher; expandable policy summaries instead of walls of text; direct WhatsApp/Telegram quick-registration bridge |
| **Desktop B2B / Ops** (`masar.nusuk.sa` — Nusuk Masar) | RBAC modular collapsible sidebar grouped by workflow (Packages, Pilgrim Groups & Visas, Finance/Wallet, Field Logistics, Helpdesk), batch manifests, quota visibility | Real-time **Pilgrim ↔ Agent ↔ Staff ↔ WhatsApp/Telegram** sync (eliminating Masar's #1 complaint of agency-pilgrim black holes); clean white KPI Bento cards replacing noisy rainbow gradients; slide-over detail drawers + inline duplicate-passport sneak-peek + instant OCR face cropping |
| **Mobile App** (Nusuk iOS / Android) | Atmospheric frosted top header, overlapping `rounded-t-[28px]` sheets, 5-tab persistent bottom bar with centerpiece Digital Card/Wallet, Bento quick-action tiles, masked Wallet card | **Zero-occlusion mobile chrome** (WhatsApp FAB never overlaps headlines or bottom tabs); full `viewport-fit=cover` + `env(safe-area-inset-bottom)`; `16px` mobile input floor (no iOS Safari auto-zoom); `100dvh` chat/inbox composers; responsive table-to-card stacks across every portal; checkpoint-ready **Digital FlyRaudah Pilgrim Card** with real portrait + QR |

---

## 3. Strict Brand-Preserved Token System (ZERO `oklch()`)

> **CRITICAL TECHNICAL RULE:** Every token in `:root`, `body`, additive `--raudah-*` CSS variables, and `[data-pdf-card]` MUST use **`#hex`, `hsl()`, or `rgb()` ONLY — NEVER `oklch()` or `color-mix()`**. `html2canvas@1.4.1` (used by `AdminIdTags.tsx` for Bulk ID Tag PDF generation) crashes with `Attempting to parse an unsupported color function "oklch"` if `oklch()` is inherited or applied!

### A. Official Palette & WCAG 2.1 AA Contrast Matrix
| Token Name | Value (Hex / HSL) | Role / Usage | Contrast Verification (WCAG 2.1) |
|---|---|---|---|
| `--raudah-indigo` *(Primary)* | `#2D3199` (`238 55% 39%`) | Brand primary buttons, active tabs, selected pills, primary icons, links | **10.44:1** on `#FFFFFF` (AAA PASS) · **9.22:1** on `#EEF0FF` (AAA PASS) |
| `--raudah-indigo-hover` | `#25297F` (`238 55% 32%`) | Primary button hover state | **12.56:1** on `#FFFFFF` (AAA PASS) |
| `--raudah-navy` *(Deep Surface)* | `#1C1F66` (`238 57% 26%`) | Collapsible portal sidebars, dark mobile headers, Digital Wallet & Pilgrim Card base | **14.61:1** on `#FFFFFF` (AAA PASS) |
| `--raudah-navy-deep` | `#12145C` (`238 67% 22%`) | Deep gradient anchor (`linear-gradient(135deg, #12145C 0%, #1C1F66 55%, #2D3199 100%)`) | **16.0:1+** with `#FFFFFF` (AAA PASS) |
| `--raudah-indigo-tint` | `#EEF0FF` (`233 100% 97%`) | Soft Bento tiles, icon badges, selected row tint | Pairs with `#2D3199` (**9.22:1** AAA) |
| `--raudah-header-band` | `#F8F9FF` (`231 100% 99%`) | Soft-tinted Nusuk desktop page header bands | Pairs with `#0F172A` & `#2D3199` |
| `--raudah-canvas` | `#F6F8FE` (`225 80% 98%`) | **Unified neutral background canvas for ALL portals** (Pilgrim, Agent, Admin, `/app`) | Pairs with `#FFFFFF` cards + `#DCE3F0` borders |
| `--raudah-border` | `#DCE3F0` (`219 40% 90%`) | Quiet Nusuk card borders, dividers, input borders | Subtle, low visual noise |
| `--raudah-orange` *(Accent)* | `#FF3B00` (`14 100% 50%`) | **Large bold CTAs (`≥18.66px` bold / `≥24px`), borders, notification dots, active accents, gradient tiles (`#FF3B00 → #F46421`)** | **3.57:1** on `#FFFFFF` (**Large text / UI icons ONLY — DO NOT use for small `<18px` body text on white!**) |
| `--raudah-orange-text` *(AA Light)* | `#C42D00` (hover `#D63200`) | **Small orange text/badges on white/light surfaces** & white-text compact orange buttons (`text-xs`/`text-sm`) | `#C42D00` = **5.64:1** (AA PASS) · `#D63200` = **4.87:1** (AA PASS) |
| `--raudah-orange-dark-bg` *(AA Dark)* | `#FF8149` / `#FF865F` | **Orange text/icons on dark `#1C1F66` / `#12145C` surfaces** (sidebars, Digital Wallet, role badges) | `#FF8149` on `#1C1F66` = **5.91:1** (AA PASS) · `#FF865F` = **6.14:1** (AA PASS) |
| `--raudah-orange-tint` | `#FFF2ED` | Subtle warm highlight surface (e.g., pending action callouts) | Pairs with `#C42D00` (**5.1:1+** AA) |
| `--raudah-ink` / `--raudah-body` / `--raudah-muted` | `#0F172A` / `#334155` / `#64748B` | Headings, body copy, secondary labels & **inactive mobile bottom-nav icons/labels** | `#64748B` on `#FFFFFF` = **4.76:1** (AA PASS — replaces failing `#94A3B8` 2.56:1!) |
| Semantic Status ONLY | Emerald `#059669` · Amber `#D97706` · Red `#DC2626` | Verified/Approved, Pending/Warning, Rejected/Error badges ONLY | Never used as brand chrome or primary nav |

### B. Official Logo Governance (`artifacts/raudah-travels/public/logo.png`)
- **Light surfaces (`Navbar`, receipts, light headers):** `<img src="/logo.png" alt="Raudah Travels & Tours" />` with **NO inline `style` attribute** (protected by `tests/navbar.test.ts`).
- **Dark `#1C1F66` surfaces (`Footer`, portal sidebars, dark mobile headers, Digital Pilgrim Card):** `/logo.png` with Tailwind `brightness-0 invert`.
- **Mandatory Cleanup (Phase 2):** `artifacts/raudah-travels/src/pages/app/TravelApp.tsx` (lines 29–48) currently renders a custom orange rounded-square icon + lowercase `"raudah."` wordmark. Replace with official `/logo.png`.

### C. Typography, Spacing, Radii & Quiet Elevation
- **Typeface:** `Lato` (`300/400/700/900`) for all UI chrome and content; `Amiri` reserved strictly for optional Arabic calligraphy/receipt footers. Apply `tabular-nums` to EVERY price (`₦`), wallet balance, countdown, booking counter, and KPI figure.
- **Scale:**
  - Hero Headline: `32px–52px` (`font-black tracking-tight leading-[1.1]`)
  - Section Title: `20px–28px` (`font-bold tracking-tight`)
  - Card Title: `16px–18px` (`font-bold`)
  - Body: `14px–16px` (**MANDATORY: `16px` / `text-base` minimum on ALL mobile `<input>`, `<select>`, `<textarea>` to prevent iOS Safari auto-zoom on focus**)
  - Eyebrow / Micro-label: `11px` (`font-bold uppercase tracking-[0.14em]`)
- **Radii:**
  - Hero cards, Digital Wallet, Digital Pilgrim Card: `rounded-[24px]`
  - Mobile Bottom Sheets: `rounded-t-[28px]`
  - Standard Content & KPI Cards: `rounded-2xl` (`16px`)
  - Inputs, Selects, Buttons: `rounded-xl` (`12px`), `min-h-[44px]` (`h-11` to `h-13`)
  - Badges, Filter Chips, Status Pills: `rounded-full`
- **Quiet Nusuk Elevation:**
  - Default card: `bg-white border border-[#DCE3F0] shadow-[0_2px_16px_rgba(45,49,153,0.06)]`.
  - Hover elevation: `hover:border-[#2D3199]/30 hover:shadow-[0_8px_28px_rgba(45,49,153,0.10)] transition-all`.
  - **Declutter Rule:** Replace loud 4- and 6-color rainbow KPI gradients in `AdminOverview.tsx` and `AgentOverview.tsx` with calm white KPI Bento cards using `#EEF0FF` / `#FFF2ED` icon badges. Reserve full-bleed Royal Indigo / Deep Navy / Warm Orange fills strictly for the **Hero**, **Digital Wallet**, **Digital Pilgrim Card**, and **primary Bento CTA tiles**.

### D. Collision-Free Z-Index Stacking Budget (MANDATORY)
| Layer | Z-Index Token / Class | Components |
|---|---|---|
| Sticky sub-headers & filter bars | `z-20` | Package filter bar, table toolbars, section anchor pills |
| Portal desktop sidebars & frosted mobile headers | `z-30` | `PortalShell` desktop rail, `FrostedMobileHeader` |
| Public `Navbar`, Mobile 5-Tab Bottom Nav & Sticky Mobile CTA Bars | `z-40` | `Navbar` *(lowered from `z-50`)*, `NativeBottomNav`, `PackageDetail` sticky bar |
| Standalone Radix Popover / Select / DropdownMenu | `z-50` | `TravelSearchForm` popovers, header dropdowns, `<UserButton />` menu |
| Radix `Dialog` / `Sheet` / `Drawer` overlay & content | `z-[60]` | Modals, mobile "More" sheets, slide-over detail drawers, `ReactCrop` dialogs |
| Nested Radix `Select` / `Popover` **inside** a `Dialog`/`Sheet` | `z-[70]` | Dropdowns/pickers opened from inside modals |
| Toast notifications | `z-[100]` | `ToastViewport` / Sonner toasts |
| Security & Payment Overlays (Untouched) | `z-[9999]` | `OtpGate`, Clerk hosted modals, Paystack inline iframe |

> **Rule:** Never apply `transform`, `filter`, or `contain: layout/paint` to main layout containers or scroll shells — doing so creates stacking contexts that trap Clerk/Paystack overlays, break `SearchPopoverContent` clamping, skew `ReactCrop` coordinates, and clip `@media print` itineraries.

---

## 4. Reusable Cross-Portal Component Kit (Additive in Phase 0)

Build these primitives in `artifacts/raudah-travels/src/components/nusuk/` (purely additive — zero modifications to existing `components/ui/` primitives):

1. **`PortalShell`** — Shared responsive shell for Pilgrim, Agent, and Admin/Staff portals:
   - Desktop: Collapsible left rail (`248px <-> 72px`, persisted to `localStorage`, `#12145C → #1C1F66`, `/logo.png` white-inverted, grouped workflow sections) + optional Masar-style desktop sticky topbar (context breadcrumb, pending queue badges, quick actions) + `#F6F8FE` main canvas.
   - Mobile (`< lg`): Frosted top header (`h-14`, `pt-[env(safe-area-inset-top)]`, `bg-white/92 backdrop-blur-xl border-b border-[#DCE3F0]`) + `NativeBottomNav` (`5` tabs with optional elevated centerpiece `Card`/`Wallet` tab, `pb-[env(safe-area-inset-bottom)]`) + grouped `BottomSheet` ("More" menu).
   - Main scroll area enforces `min-h-[100dvh]` and `pb-[calc(5.5rem+env(safe-area-inset-bottom))] lg:pb-10` so sticky bottom CTAs and forms are NEVER covered by the mobile bottom bar.
2. **`BentoTile`** — 4 brand-preserved variants (`indigo-hero`, `orange-action`, `soft-indigo`, `crisp-white`), top-left rounded icon badge, top-right `+` or `↗` action cue, `rounded-[20px]`–`rounded-[24px]`, `min-h-[44px]` accessible link/button target.
3. **`DigitalWalletHero`** — Deep Navy-to-Royal-Indigo gradient card (`#12145C → #1C1F66 → #2D3199`) with subtle geometric arc watermark, **privacy balance mask toggle (`••••••` + Eye icon)** for client-facing meetings, top-right crisp white pill CTA, Received/Used/Available split in `tabular-nums`, and slot for inline `WalletApprovals` / recent transactions.
4. **`DigitalPilgrimCard`** — Nusuk-Card-inspired portrait smart-pass (`#1C1F66 → #2D3199` + subtle `#FF3B00` accent stripe) backed by real FlyRaudah profile + active booking + visa + cropped portrait data:
   - Circular portrait headshot with soft halo ring, Full Name, Pilgrim ID / Booking Ref, Package Tier & Departure Batch, Nationality badge, Visa status pill, centered high-contrast `QRCodeCanvas` (`qrcode.react`), and 1-tap Save / Print / Visa PDF actions.
5. **`JourneyStepper`** — Dual-mode visual progress component:
   - Desktop: Horizontal circular-icon milestone stepper connected by chevrons (`Completed` = `#2D3199` check, `Current` = `#FF3B00` ring pulse, `Upcoming` = `#DCE3F0`).
   - Mobile: Compact horizontal pill progress bar or thin-bordered vertical numbered rail.
   - Powers both the 5-step Booking Wizard AND the 6-stage Pilgrim Journey Tracker (`Booked → Deposit Paid → Passport Verified → Visa Approved → Ticket Issued → Ready to Fly`).
6. **`BottomSheet` & `SlideOverDrawer`** — Accessible Radix `Sheet` wrappers:
   - Mobile `BottomSheet`: `side="bottom"`, `rounded-t-[28px]`, subtle top grab-handle indicator, `max-h-[85dvh] overflow-y-auto overscroll-y-contain`, `pb-[calc(1.25rem+env(safe-area-inset-bottom))]`. (**NEVER used for `ReactCrop` face croppers!**)
   - Desktop `SlideOverDrawer`: `side="right"`, `max-w-xl`–`max-w-2xl`, preserves list scroll context for Masar-style Admin/Agent detail inspection.
7. **`StickySummaryPanel`** — Desktop right-rail `lg:sticky lg:top-24` live cost/booking/upgrade breakdown card paired with a safe-area-aware mobile bottom action bar (`lg:hidden`).
8. **`ResponsiveDataView`** — Standard pattern pairing desktop clean tables (`hidden md:block`) with scannable Nusuk-style mobile card stacks (`md:hidden`) and horizontal scroll-snap filter chips (`min-h-[44px]`).
