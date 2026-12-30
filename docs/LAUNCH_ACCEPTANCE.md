# FlyRaudah launch acceptance · 30 December 2026

**Decision — hold broader promotion.** Keep current package operations under staff oversight. The candidate based on `5ffe6d4` was exercised locally. Public probes reached the existing site. No release, live payment, booking, outbound message or production data change was part of this phase.

## Follow-up before deployment · 30 December 2026

The deployed Railway revision was `449f65b` during this check. Main and the deployed revision matched. The local acceptance changes are still pending release. No external data or permission changes were made.

- **Package dates.** All four active offers are genuine. Production returned the 5–19 January flight for both later windows on both the list and individual details. No bookings existed on those four offers at review. The release candidate rejects this stale flight and allows booking against the advertised package dates when no flight matches. Both dates appear in the web and messaging review. Check all four public details after release. Operations still needs to supply and verify the actual flights before promising a carrier or route.
- **Finance.** The operator identified the three small successful live-mode payments as test purchases. Two link to archived packages. The third predates surviving booking records. Keep all financial evidence and review settlement separately. Updated private working papers remain outside Git. No historical credits or payouts were changed.
- **Staffing.** The operator deferred Ground Staff assignments and backup monitoring contacts. Access remains unchanged. Avoid relying on an unstaffed handoff. Real phone sign-off is still pending.
- **Staging.** The connected Railway project contained production only. No sandbox was listed. Travelport returned 11 air offers and nine open hotels in pre-production. Duffel returned ten test flight offers and HTTP 403 for Stays. No Nuitee, Bilalsadasub or Paystack sandbox credentials were available. Keep OTA sales paused. An isolated test service needs separate secrets, database, callback URLs and disabled customer delivery.
- **WhatsApp.** The configured number matched the only sender, a sandbox number marked offline. All nine individual WhatsApp approval requests showed `received`. Confirm an online production sender, approved templates and delivery to an approved recipient before announcing production messaging.

## Original Phase 9 evidence

| Check | Result | Scope |
| --- | --- | --- |
| Workspace and mobile typechecks, API and frontend production builds | Passed | Existing Vite warnings remain |
| Standard Vitest run | 726 passed across 57 files | Includes the protected UI suites. Separate load check below |
| Desktop and mobile layouts | Chrome 60/60 and WebKit 60/60 | 20 journeys at 1440×900, 390×844 and 375×667 with synthetic identities. Chrome delayed each API fetch by 250 ms |
| Documents and playback | 18/18 print cases, 6/6 film recovery cases, four file hashes matched | Print cases overlap launch coverage. Chrome generated PDFs. WebKit exercised print styling |
| Rebuild and recovery | 37 migrations plus legacy baseline, synthetic restore and rollback passed in 3.222 s | No differences for checked columns, types, indexes, enums and triggers in read-only comparison. Production backup recovery time remains unknown |
| Monitoring | Five isolated tests passed | Real alert delivery and operator acknowledgement pending |
| Live snapshot | Health, readiness, sitemap and available packages returned HTTP 200. Four published packages. No overdue pending holds or queued channel jobs observed | Point-in-time reads only. Empty queues cannot establish delivery |

### Concurrent checkout

The separate GitHub registration step runs an embedded PostgreSQL cluster with simulated providers on loopback. Two bursts ran together with up to 36 concurrent requests. The remaining three ran sequentially. Both final runs measured 332 requests each with no server errors. The table gives the p95 range across the two runs. The second ran alongside the package checkout suite. These figures cannot predict Railway or provider capacity.

| Burst | Requests | p95 | Invariant |
| --- | ---: | ---: | --- |
| Public listing and details | 240 | 520–1,019 ms | Only published inventory returned |
| Forty people requesting eight places | 40 | 728–1,375 ms | Eight reservations and 32 expected conflicts |
| Retry one booking | 20 | 99–482 ms | One booking ID and one reserved seat |
| Start full payment | 16 | 145–189 ms | One gateway call at NGN 200,000 and 15 expected conflicts |
| Eight verifications and eight signed webhook deliveries | 16 | 144–157 ms | One settlement, one credited payment and one confirmed booking |

An additional retry during an ongoing checkout returned a conflict with no early settlement. The fixture holds the gateway in that state until the settlement burst. Run from the repository root with dependencies installed.

```powershell
$env:FLYRAUDAH_LAUNCH_LOAD = '1'
try {
  pnpm --filter @workspace/api-server exec vitest run tests/ota.test.ts -t "launch acceptance under concurrent package traffic" --silent=false
} finally {
  Remove-Item Env:FLYRAUDAH_LAUNCH_LOAD
}
```

See [browser checks](../qa/public-ui/README.md#launch-acceptance) for reproduction. Store private evidence outside Git.

## Release gates and their original evidence requirements

| Owner | Evidence needed before expanding the affected service |
| --- | --- |
| Travel operations | Confirm dates and inclusions for all four offers. The only shared flight was 5–19 January 2027. It matched neither 19 January–2 February nor 2–16 February. Resolve three hotel rating discrepancies and verify advertising claims. See [catalogue](PACKAGE_CATALOGUE.md). |
| Saudi operations | Zero active staff had the Ground Staff grant at review. Assign designated staff in Admin → Staff → Edit → Page Access → Ground Staff, then verify their access, denial for other staff, paid room entitlements, document handoffs and conflict escalation. |
| Finance | Reconcile the unmatched successful gateway charge, abandoned amount variance, repeated bank references, historical credit, wallets and commissions with a second reviewer. Record decisions against the private Phase 2 lists. Keep disputed payouts on hold. Verify checkout, webhook, return, receipt and retry with staging Paystack. |
| Support and privacy | Confirm phone, WhatsApp, email and staffed handoff. Review consent, retention, customer terms and approved marketing evidence. Verify real Clerk new-device access, cross-account R2 document isolation and EHajj totals with authorized test identities. |
| Messaging | Phase 3 saw a shared WhatsApp sandbox, an offline sender and no approved templates among nine received. Recheck sender and templates before enabling reminders. Confirm Telegram public configuration, opt-out handling, receipts, email and handoff with approved test recipients. See [notifications](PACKAGE_NOTIFICATIONS.md). |
| Flight and hotel operations | Public sales remained paused. Keep each supplier gated until [supplier certification](OTA_LAUNCH_READINESS.md) is signed. Staging Nuitee, Bilalsadasub and Paystack evidence, Travelport settlement and servicing, and Duffel Stays access remain open. |
| Engineering | Require both checks on the release revision, protect main, confirm Railway waits for CI, and record a compatible rollback release. Prove alert delivery, restore private files and a real database backup in isolation, and time a staging rollback. See [operations](OPERATIONS_READINESS.md). |

### Physical checks pending

Use a real Android phone with Chrome and an iPhone with Safari in staging. For each device record OS, browser, tester, time, revision and outcome. Check contact and messaging links, sign-in and account switch, camera upload and crop, manual fallback, interrupted registration, keyboard visibility, payment return and retry, receipt QR, file download and print. Confirm a single credit and no access from the other account. Keep personal details out of the report.

### Monitoring and rollback

One primary monitoring and Railway rollback decision contact was supplied privately. Confirm availability, permissions and acknowledgement of a test alert. Record an engineering backup and named finance, support and travel operations leads and alternates before launch.

These launch monitoring steps await approval.

1. Record the prior healthy deployment, schema, flags, errors and queue ages. Test both probes and the release journeys in staging first.
2. During rollout check every five minutes for the first hour and hourly for the rest of the first day. Track HTTP errors, booking completion, payment mismatches, document failures, overdue holds and oldest queued jobs. Assign a person to each incident.
3. Pause the affected rollout immediately for duplicate credit, overbooking, unauthorized document access or a successful payment without a matching record. Escalate two consecutive failed probes or sustained errors above baseline to engineering. Alert finance before any payment correction.
4. For a confirmed application regression the authorized operator restores the last compatible Railway deployment. Recheck both probes, login, a safe booking journey and queue recovery. Preserve pending jobs, opt-outs and financial evidence. Record the decision and elapsed time. Database recovery and historical cleanup require separate decisions.
