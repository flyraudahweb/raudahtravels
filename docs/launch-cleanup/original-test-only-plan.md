> Superseded on 31 December by the [accounts-only plan](README.md). Historical proposal only.

# FlyRaudah | Pre-launch data cleanup and recovery

**Decision document · 29 December 2026 · application baseline `22c4600` · planning only**

**Recommendation** — Keep the original production database intact. During a controlled write pause, create an isolated Neon branch, remove only approved test records there, pair it with private storage containing only retained files, and validate it before directing Railway to it. Keep the current Clerk application and identifiers. If a check fails, stay on the original system. [Neon documents how branches isolate database changes](https://neon.com/docs/introduction/branching).

This document proposes future work. No cleanup tool, archive, preview service or restored environment exists as a result of writing it. No production counts have been collected. A database change carries risk. The target is **zero lost accounts, zero lost real money, zero surprise messages and zero unreviewed removals**.

## 1 · What the business will see

| Area | Expected result |
|---|---|
| Sign-in and account management | Same Clerk accounts, profile IDs, roles, status, permissions, agent codes, clients, commission settings and channel links. No reinvites, password resets or privilege changes. |
| Bookings and operations | Approved test reservations disappear from active and archived lists, family groups, ground operations, visa queues, ticket views, document links, dashboards, search, exports and reminders. Retained real work stays visible. |
| Payments and reports | Approved test payments leave normal reports. Real money, liabilities, audit evidence and anti-replay controls are protected. Totals match the retained records, even if that means they are nonzero. |
| Packages | Include archived test packages in the proposed removal list. Keep active and draft packages, shared flights, pricing and discounts unless specifically approved as test-only. Recompute availability for retained inventory. |
| Historical lookup | A restricted offline preview supports lookup without importing old data into FlyRaudah. No public archive page, admin restore button, or archive credentials in Railway. |

**Important distinction.** The [admin pilgrim list](../../artifacts/api-server/src/routes/admin.ts) reads bookings. A registered pilgrim may disappear from that roster while still being able to sign in. A walk-in, child or agent client might never have had a separate account. The preview must list these cases separately. Keep any uncertain traveller with their connected records until the operations owner resolves the case. Do not silently create or delete identities.

## 2 · Scope and decision rules

The [table inventory](original-test-only-scope.csv) maps the 68 [Drizzle tables](../../lib/db/src/schema) and two additional relations declared in [SQL migrations](../../lib/db/drizzle). These are **source names**, not a claim about the live schema. Check the actual catalog, schemas, columns, constraints, triggers, sequences, views, partitions, migration history, background jobs and external stores before execution. Stop on unexplained differences, including missing expected objects or unknown dependencies.

| Default | Meaning |
|---|---|
| PROTECT | Keep unchanged. A proposed cascade, nulling of a link or other mutation halts that group. |
| REVIEW | Keep unless the exact records and their dependencies have separate evidence and approval. |
| CANDIDATE | Include in the dry run. Only a signed list of exact, proven test keys may leave the candidate environment. No whole-table actions. |

**Apply the strongest protection across each connected group.** Start from explicit test references supplied by operations and corroborate with fixture provenance, channel records, finance evidence and supplier mode. Follow parent/child IDs, batch membership, payment and previous OTA references, approvals, jobs, receipts, commissions, documents, object keys and embedded JSON references. Inspect both directions. Account ownership alone never classifies the owner's other records. Never infer test status from age, archive flag, email, payment amount, name, or a date cutoff alone.

- **Money.** [Payment mode can be missing](../../lib/db/src/schema/payments.ts). Compare Paystack test/live evidence with the provider, bank and cash records, wallet ledger and supplier statements. Hold all real, mixed, ambiguous, in-flight, disputed, refunded or unsettled groups for finance. Include offline commissions and split payouts. No wallet credit, debit, reversal, auto-refund, supplier cancellation or wallet zeroing. Simulated wallet balances that could fund real bookings are a **launch blocker** until separately reconciled and approved. Keep settlement uniqueness and prior references reserved. If a settlement protects a removed parent, retain the group until a tested minimal replay record can safely replace the link.
- **Accounts.** Protect every Clerk identity, all profile roles including suspended or incomplete accounts, agent applications, client lists, permission and department memberships, avatars and profile data. Preserve standalone EHajj and the document library. Do not run orphan-user cleanup, seeds or Clerk sync deletions. A linked login or shared file is never evidence of ownership by a test booking alone.
- **Dependencies.** [Channel audits](../../lib/db/src/schema/ai-registration.ts) may cascade from sessions. [Payout audit links](../../lib/db/src/schema/commission-payments.ts) can restrict deletion. Preserve those groups until an approved audit-preserving separation exists. [Package notices](../../lib/db/drizzle/0035_package_notices.sql) have triggers and cascades. Inspect `legacy_upload_grants`, package-specific discounts, wallet references and shared Umrah dates with no package ID. Enforce constraints throughout. No blanket cascade, constraint bypass, sequence reset or app-level cancellation.
- **Files.** Resolve the effective [R2 configuration](../../artifacts/api-server/src/lib/r2.ts), including any database overrides and legacy storage. Inventory absolute URLs, signed links, inline media, versions, library shares, profile photos, package images and chat attachments. Keep every shared object needed by retained records. Block ambiguous or public links until access is understood. Never delete by folder prefix alone.

## 3 · Delivery plan and stop conditions

### Phase A — Read-only preview

1. Record the exact Railway service, commit, Neon project, branch, database, schema version, Clerk instance and storage targets using non-secret identifiers. Check that read-only credentials cannot write. Use a consistent snapshot for the report. No external messages or provider mutations.
2. Produce two outputs. The first is an aggregate report for decision makers. The second is a restricted, encrypted manifest with run ID, snapshot time in UTC, source identifiers, schema fingerprint, row keys and hashes, inclusion reason, relationship edges, object hashes, retained counts and exceptions. Keep it outside the repo and app. Never log raw credentials, photo URLs or personal data.
3. Show this preview before anyone approves a change. Empty cells stay marked **unmeasured** until counted.

| Report section | Compare before / proposed removal / kept / blocked / after |
|---|---|
| Accounts | Each role and status, agent identities, permissions, Clerk mappings, channel links. Proposed account removals must be zero. |
| Pilgrims | Distinct owners, travellers without logins, agent clients, children, walk-ins and families. Avoid double counting. |
| Inventory | Inventory by active, draft and archived status, departures, booked places, holds, remaining seats. |
| Money | Counts and exact minor-unit totals by currency, payment method, mode and status, live settlements, outstanding amounts, wallets, payouts and commission balances. |
| Operations | Package and OTA reservations, visas, documents, staff tasks, queues, messages, old links, objects and bytes. |

4. Operations confirms the package list and traveller exceptions. Finance confirms financial evidence. The owner approves the specific manifest digest and maintenance window. Any changed row, file, balance, schema or dependency invalidates affected approvals. A stale preview cannot authorize execution.

### Phase B — Archive and prove recovery

- Take a consistent database export with schema, data, migration state and sequences. Record grants, roles, extensions and restore prerequisites separately. The [admin backup route](../../artifacts/api-server/src/routes/backup.ts) lists only 29 tables, filters sensitive settings and uses upserts. It cannot provide full recovery. [PostgreSQL documents the scope of pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html).
- Capture a matching private object inventory and independent verified copy of every required file. Include original key, checksum, bytes, content type and access policy. Include the application version and configuration references. Keep recovery secrets and existing encryption keys in separate restricted escrow. Do not export Clerk passwords or copy live credentials into a viewer.
- Encrypt backups before storage. Use two independently controlled copies, with one protected against overwrite, outside any bucket or database accessible to the running app. Document the archive custodian, access log, retention deadline and deletion review. Keep a short-lived complete recovery copy separate from any longer-lived minimized history. Agree retention before enabling [R2 bucket locks](https://developers.cloudflare.com/r2/buckets/bucket-locks/). Passport images and payment evidence need explicit retention decisions.
- Restore to an isolated environment with external network access blocked and no live workers, API keys, Clerk synchronization or email. Verify decryption, constraints, counts, hashes, actual file reads, account joins, monetary totals, sequences, archived lookup and time to recover. Record the result. A backup that has not passed this drill is a stop condition.

### Phase C — Build and rehearse away from production

1. Build a one-time operator tool outside the web application. Default to read-only reporting. Require the approved digest and independently verified target IDs for any change. Reject the production source, wrong branch, shared writable bucket, unexpected counts, stale snapshots, missing backup proof or simultaneous execution. Limit the writer to the candidate and explicitly approved rows and columns. Exercise these failures with synthetic data first.
2. Rehearse in a restricted clone with outbound effects disabled. Branching the database does not isolate external Clerk, R2, Paystack, WhatsApp, Telegram, mail or travel providers. Treat cloned database settings as sensitive. Create a separate candidate bucket containing verified retained objects only. Prove the candidate can access that bucket and cannot access archive objects. If file links cannot survive the switch, stop.
3. For the approved manifest, generate the order from actual constraints and logical links. In a bounded candidate-only transaction, lock the run, recheck hashes and counts, settle no funds, handle approved dependent records before parents, then remove approved booking groups and finally approved unused inventory. Recalculate only affected package counters using the application's family, cancellation, hold and archive semantics. Compare every affected key, including trigger and cascade effects. Abort on a mismatch. A second run must propose zero additional changes.
4. Check that reseeding, commission sync, automated agent activity, delayed callbacks and notification jobs cannot recreate test records. Keep de-duplication evidence and disable retired checkout, QR, download and draft references. A legitimate late financial event goes to reconciliation. No old link may attach to a new booking. Do not reuse reservation or ID-tag numbers.
5. Run the acceptance checks below, then rehearse switching forward and back with fake endpoints. Record measured downtime, recovery time and on-call contacts. Rehearsal data must never become the final live branch.

### Phase D — Controlled production switch, only after separate approval

- Arrange a quiet window. Block new booking, account synchronization, registration, payment, file upload, staff, chat and API writes. Drain existing requests and stop all replicas, timers, scheduled jobs and old connections. [The API starts channel and OTA workers on boot](../../artifacts/api-server/src/index.ts). A maintenance banner alone is insufficient. Prevent rolling deployments from writing to both databases.
- Resolve open payment links, agent approvals, supplier orders and outstanding uploads. Arrange durable authenticated webhook intake and deduplication for Clerk, payment, messaging and supplier events. Acknowledge only after durable capture. [Paystack retries failed webhook deliveries](https://paystack.com/docs/payments/webhooks/). If events cannot be conserved and reconciled, postpone. Pause outbound reminders and avoid test emails. Account creations at Clerk during the pause must be accounted for.
- Record the last accepted write and incoming event watermark. Verify no source or storage writes remain. Take the final synchronized recovery copy, repeat validation and regenerate the report. Reapprove differences. Build a fresh candidate from this frozen point, repeat the proven cleanup and compare the final manifest. Keep the original database and files unchanged and inaccessible to the candidate.
- While the write gate stays closed, point the same verified application release at the candidate database and retained file store together. Verify effective runtime targets, pooling, privileges, background worker controls, health, and the private and public read paths. Keep a single writer. If any check fails, switch back before reopening.
- Once approved, declare the new authoritative system. Treat the **first new write or external action** as the rollback boundary. Drain buffered events in order per account or booking, applying deduplication, and reconcile Clerk changes and provider totals. Reopen gradually. Enable outbound jobs last. Monitor at opening, one hour, 24 hours and 72 hours. Review access failures, failed bookings, settlements, jobs, account deltas and stale links. Remove temporary clone access and retire the old operational copy only at the approved deadline after recovery is proven.

## 4 · Private history and rollback

**Preview without restoring.** Generate an encrypted, read-only index when sealing each archive. Open it on an authorized offline workstation with no web route, telemetry or external links. Search by exact original booking/payment reference, package or date range. Show masked traveller, date, package, channel, status, currency, amount and file availability. Treat the result as historical. Do not present it as live payment verification. Leave passport scans, raw messages, proof files, account secrets and payment credentials out of the index. Require separate audited access for full records, if retained. Clear temporary files on close.

| When | Recovery action |
|---|---|
| Cleanup or rehearsal fails | Abort the candidate transaction. Quarantine the failed clone. The source remains authoritative. |
| Configuration switched, no new writes or external effects | Keep maintenance enabled. Verify the write watermark. Restore the original database, file configuration and release together. Confirm readiness and account equality, then reconcile buffered events once. |
| New writes or external effects have begun, or watermark uncertain | Freeze affected operations and back up the new state. Restore the archive into an isolated environment. Compare old and new records, reconcile Clerk, R2, wallet, gateway and supplier events. Restore only approved missing groups after a conflict report and rehearsal. Never replace current accounts or replay old charges, refunds, approvals, jobs or messages. If full recovery is necessary, reconcile all post-switch changes first. |
| Someone only needs an old receipt or report | Use the private preview or controlled document retrieval. No change to the live system. |

## 5 · Acceptance checklist

- [ ] **Identity** — Before reopening, exact matches of protected IDs, complete profile row fingerprints, Clerk mappings, role/status, agent data, permission sets, client links and wallet balances. No missing or additional protected records. Compare sets as well as counts. Verify representative authorized logins for pilgrim, agent, ground staff, admin and super admin. Suspended users stay blocked.
- [ ] **Finance** — No unexplained amount differences. All genuine provider and wallet obligations accounted for. No unresolved test credits, duplicated settlements, stale payable links or mismatched commission allocations. Delayed and duplicate events tested with simulated providers. No live charge, refund or notification in the rehearsal.
- [ ] **Operations** — Zero approved test references on active or archived screens, reports, exports, QR lookup, file downloads and cached views. Check old browser drafts, links, CDN caches and open sessions. Confirm retained package prices, slots, flight schedules and agent discounts. Check both empty and mixed-data dashboards. No new orphan records, changed protected links or missing retained files.
- [ ] **Regression** — In isolation run workspace typecheck, full API tests including the 22 protected UI contracts, API and frontend production builds, desktop/mobile QA and simulated web, WhatsApp and Telegram journeys. Cover passport upload, child and staff registration, wallet approval, concurrent payment retries, receipts, ID tags, visas, tickets, OTA and archive lookup. Run production read-only smoke checks separately.
- [ ] **Recovery** — Independent restore succeeds, previews open without network access, live app cannot reach archived files, rollback timings are measured, and recovery preserves a simulated new account and payment. Finance, operations and the release owner sign the comparison report.

**First implementation milestone** — Deliver the read-only inventory, masked preview, blockers and account comparison report. No cleanup permission is needed for that component. Keep the destructive component out of production until the report, archive and rehearsal have been accepted.
