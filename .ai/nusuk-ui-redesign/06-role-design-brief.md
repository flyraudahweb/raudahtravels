# FlyRaudah redesign direction · UI only

## Purpose

A pilgrim should know what happens next. A staff member at a hotel should be able to verify the room from the first screen. An agent should be able to show a traveller their booking without exposing the agency balance. Use the same spacing, typography, surfaces and controls across roles. Let each role's daily decisions determine the order of information.

## What the references tell us

- [Nusuk public site](https://www.nusuk.sa/en) groups services by journey and audience. [Nusuk Umrah](https://umrah.nusuk.sa/) distinguishes package types and lets visitors start with a few choices. Borrow the prioritisation. On FlyRaudah, departure city, date, room type and actual amount due should remain visible when comparing offers.
- [Nusuk’s mobile listing](https://apps.apple.com/sa/app/nusuk-%D9%86%D8%B3%D9%83/id6469515422) describes a companion for planning and travel. The repository’s mobile references show a central card shortcut and a handful of actions. Keep the most useful destination within thumb reach. Use native browser zoom, reliable Back, focus return and safe-area padding.
- Visual evidence includes the local desktop package capture and mobile home capture in `docs/research/nusuk/`, plus `nusuk/images (52).jpg` and the four-phone Services concept. The web captures show ample space for filters but also inconsistent image proportions and a floating control over mobile copy. Keep actions in normal flow or reserve space for fixed ones. Concept images are design references. The authenticated Masar workspace and installed Nusuk app were not inspected.
- Preserve the official FlyRaudah logo, Lato, indigo and navy. Use orange for a deliberate action or highlight. Use text and icons alongside colour for warnings. No government emblems, copied screens, invented metrics, approvals or services.

## One system with role-specific priorities

| Audience and source in `src/pages` | Desktop | Phone | Check before release |
|---|---|---|---|
| Pilgrim · `dashboard/UserDashboardIndex`, `BookingWizard` | Trip status and next required action alongside documents and billing | Trip, next step, Card, payments, More. Keep the active booking and progress above service tiles | A rotation preserves typed data, crop position and the payment return route |
| Agent · `agent/AgentOverview`, `AgentWallet`, `AgentClients` | Client list next to approvals and a masked wallet. Keep amounts aligned and the active package visible | Home, Clients, Wallet, Bookings, More. Show approval details before the existing confirmation control | Mask all balance figures. Preserve approval expiry, discount precedence and the current wallet flow |
| Office staff · `admin/AdminConsole`, `AdminBookPilgrim`, `AdminAiRegistrations` | Group permitted links by task. Keep the working list visible beside a booking inspection panel | Start with assigned tasks and quick lookup. Show the current handoff and the next action above the keyboard | No additional permissions. Preserve duplicate checks, chat deep links and file preview |
| Ground staff · `admin/AdminGroundStaff`, `GroundPilgrim` | Sort the visual hierarchy around arrivals, missing documents, room checks and transport | Show package tier and confirmed room limit as distinct labels, then special requests and existing actions | A two-person upgrade must be visible without opening the full record. Never infer room entitlement from “Luxury” alone |
| Admin · `admin/AdminOverview`, `AdminPayments`, `AdminAgents` | Put the work needing attention first. Use compact figures, a date range and source labels above trends | Show actionable counts and short records with drill-down. Keep finance actions separate from navigation | Distinguish unavailable data from zero. Verify roles, receipts, PDF and print |
| Public and OTA · `public/Home`, `public/Packages`, `app/TravelApp`, `components/ota` | Keep the search task prominent, then consistent image crops, comparable totals and visible booking terms | Stack the same content with a single primary action clear of the on-screen keyboard and navigation | Same offer, price, terms, payment reference, focus and back navigation |

## Delivery and acceptance

The visual kit is staged separately from route adoption. These are design decisions for later phases, not permission to change data collection, approval policy, calculations, status transitions, provider APIs, routes or account access. Reuse existing data only. Omit a proposed widget if the permitted response lacks its inputs. Do not add polling, fabricated examples or fallback prices to production.

For each phase compare the same fixture before and after at 1440×900, 390×844 and 375×667. Check keyboard and touch, zoom, loading, empty, error, long names, long amounts, restricted staff, print and the affected payment callbacks. Confirm private data clears on account change. Validate mobile keyboard and safe areas on real iOS and Android before adopting a new shell. One phase per release. Stop on any regression and revert that phase or restore the previous Railway image. Keep the prior build available until verified.
