# FlyRaudah | Accounts-only relaunch

31 December 2026 · Baseline `396902e` · Preflight only. Production has not been reset.

The owner wants an empty operational site with existing logins. The [former test-only proposal](original-test-only-plan.md) is superseded. There is no live purge command. No deployment, migration or login should run this process.

## What remains after cutover

Retain profile and Clerk IDs, account details, roles, suspended or blocked states, agent business accounts, codes, commission rules, page grants and channel identity bindings. Preserve account permissions and only the empty department structure they reference. Keep authentication in the same Clerk instance. Review account file references and copy only approved profile assets to the new private store. People recorded only as travellers or agent clients have no independent login to transfer. Do not convert them to accounts.

Everything else starts empty. This includes all current, draft and archived packages, flight dates, guest lists, bookings, transactions, receipts, commissions, package discounts, pending agent applications, client lists, visas, tickets, EHajj submissions, tasks, messages, notifications, support history, follow-ups, uploads and staff library content. External provider records remain untouched. Configure required integrations separately. Do not carry over legacy checkout links, OTPs, queued deliveries, file grants or stale caches. Standard empty chat channels and booking field definitions are created on startup.

The [scope inventory](table-scope.csv) covers 70 public tables. IDENTITY and STRUCTURE support account access. ARCHIVE and EXPIRE stay out of the new application. RECONFIGURE starts from approved clean settings. FINANCE requires reconciliation and sign-off before opening new zero-balance wallets or empty commission ledgers. Never issue payouts, credits, refunds or cancellations as a side effect of migration.

## Private historical lookup

Use Node 24 on the authorized Windows workstation with dependencies installed. From the repository root run:

```powershell
node ops/launch-reset/history.mjs list
node ops/launch-reset/history.mjs search
```

At the prompt enter an exact booking or payment reference, `package January` or `date 2026-12-01 2026-12-31`. Dates use Lagos time, by record creation or package departure. Blank exits. Search shows at most 50 results at once. It displays masked identifiers, historical status, amounts and package labels. A document flag means a record existed. It does not establish that a file is recoverable. Use the original reference for exact lookup. Never treat a result as a live payment check.

- `capture` reads the local `.env` Neon connection using a repeatable-read, read-only transaction. It creates a new encrypted lookup under `%LOCALAPPDATA%/FlyRaudah/PrivateHistory` and checks readback. No live mutation or provider request. Use a dedicated read-only database login for subsequent captures.
- `verify` displays sensitive aggregate finance data. `search` and `verify` select the newest snapshot unless given its basename. Neither connects to the network. `compare FILE1 FILE2` checks account table fingerprints. A matching count alone is insufficient.
- Windows DPAPI binds lookup access to the current Windows user. Protect that account. The local access log records opening and search counts without queries. It is not independently tamper-proof. No web, Railway or customer API can search the index. Exclude the folder from public sync and Git.
- The index covers package reservations, payment records, packages, OTA and legacy hotel and flight bookings. It omits raw passport numbers, contact details, document links, messages, credentials, raw references and file bodies. The index cannot restore the database or files. Rebuild it from the final archive on a replacement workstation.

## Required work before switching

1. **Finance.** Review the private report, settle or document outstanding liabilities and resolve pending links with providers. Match wallet transactions, commissions, bank or cash obligations, settlements, refunds and OTA orders. Obtain explicit finance approval of the final snapshot and zero opening balances. A ledger entry alone does not prove money is owed or simulated.
2. **Preserve originals.** Keep the original Neon branch and private R2 store isolated from the new site. Create independent encrypted database and object backups, manifest with object versions and hashes, and a separate recovery key under approved custody. Record retention and access owners. Test restoration on isolated infrastructure with external traffic and workers disabled. Verify every table, key, object, account fingerprint and financial total. No production switch until the full archive is proven recoverable.
3. **Rehearse.** `node ops/rehearse.mjs --accounts-only` uses a disposable loopback database and synthetic fixtures only. It tests a fresh migrated target with account rows, empty wallets and no operational history, plus restoration of the source and a sample private file. Follow with a restricted real rehearsal on separate infrastructure. Compare identical profile IDs, permissions, all account roles and staff access. Test login, mobile and desktop empty states, online-only checkout and replay handling. This rehearsal does not disable office payment routes.
4. **Cut over under a write freeze.** Stop all writers, webhooks, timers and workers. Buffer incoming provider events durably. Refresh the protected backup and preview, repeat verification and sign-off if data changed. Configure a separate, clean Neon database and private storage bucket together. Reinstall necessary secrets with fresh access boundaries. Retire historical links, preserve anti-replay safeguards outside normal reporting and quarantine old callbacks. Prevent ID reuse, commission resync, old drafts and scheduled jobs from recreating prior data. Freeze outgoing notifications until reconciled. Check status, login, document isolation and the empty dashboards before allowing new work.
5. **Rollback.** Before the first new write or external effect, return to the old release, database and file configuration together while writes stay paused. After that boundary, freeze affected work, preserve both states and reconcile new transactions and identities before selective recovery. Never replace new transactions with the old snapshot. Restore historical information into a private isolated environment only. Do not replay payment events, messages, or jobs.

A production switch is still pending finance approval, verified backup storage, a successful real restore drill, tested write isolation and a scheduled cutover.
