# FlyRaudah (Raudah Travels & Tours) — Universal AI Agent Instructions

> **READ FIRST:** This repository powers the **live production platform** at `https://flyraudah.com.ng` (serving active pilgrims, travel agents, and staff daily). Every AI coding agent (Antigravity, Codex, Claude Code, Cursor, Swarm workers) MUST check the shared project memory before making changes.

## Shared AI Memory & Context Locations

1. **Project Memory Root:** [`.ai/memory.md`](.ai/memory.md) — Stack overview, architecture, workflows, and historical checkpoints.
2. **Active Initiative — Nusuk-Inspired Cross-Portal UI Redesign:** [`.ai/nusuk-ui-redesign/README.md`](.ai/nusuk-ui-redesign/README.md)
   - Design System & Brand Rules: [`.ai/nusuk-ui-redesign/01-nusuk-design-system.md`](.ai/nusuk-ui-redesign/01-nusuk-design-system.md)
   - Frontend Inventory & 22 Protected Vitest UI Contracts: [`.ai/nusuk-ui-redesign/02-flyraudah-ui-inventory.md`](.ai/nusuk-ui-redesign/02-flyraudah-ui-inventory.md)
   - Portal-by-Portal Blueprint (`Phase 0 → Phase 6`): [`.ai/nusuk-ui-redesign/03-portal-redesign-blueprint.md`](.ai/nusuk-ui-redesign/03-portal-redesign-blueprint.md)
   - Live Production Risk & Regression Review: [`.ai/nusuk-ui-redesign/04-risk-and-regression-review.md`](.ai/nusuk-ui-redesign/04-risk-and-regression-review.md)
   - **Live Progress Tracker (MUST READ & UPDATE):** [`.ai/nusuk-ui-redesign/05-progress-tracker.md`](.ai/nusuk-ui-redesign/05-progress-tracker.md)
3. **Codebase Index:** [`docs/PROJECT_INDEX.md`](docs/PROJECT_INDEX.md)

## Non-Negotiable Ground Rules

- **Preserve Official Brand:** Royal Indigo `#2D3199`, Deep Navy `#1C1F66`, Warm Orange `#FF3B00`/`#F46421`, and official `/logo.png` — NEVER replace with Nusuk green/gold or third-party/government emblems.
- **Zero Production Regressions:** Never break Clerk auth/session isolation, Paystack checkout & return routes, Agent Wallet approvals, Special Requests pricing, 5× `ReactCrop` face croppers, `AdminIdTags` `html2canvas` PDF export (NO `oklch()` in base tokens or ID tags!), `@media print` receipts/itineraries, WhatsApp/Telegram Channel Desk, or any of the 22 Vitest UI test contracts.
- **One Atomic Phase Per PR:** Keep UI redesign changes isolated from DB migrations and API breaking changes so every deploy can roll back in <2 minutes.
- **Always Update Progress:** Record status, commit SHA, test results, and QA notes in [`.ai/nusuk-ui-redesign/05-progress-tracker.md`](.ai/nusuk-ui-redesign/05-progress-tracker.md) before ending any session.
