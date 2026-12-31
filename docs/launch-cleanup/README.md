# FlyRaudah | Accounts-only relaunch

31 December 2026 · Completed on the production database using the application at `396902e`. The [former test-only proposal](original-test-only-plan.md) is superseded. No deployment, migration or login runs a purge.

## Cutover record

The owner identified the outstanding wallet and commission balances as test data and requested zero opening balances. The operation retained account, authorization and configuration records including account restrictions. All operational history was retired from the site. Two settlement bindings were kept for replay prevention. Independent provider records remain with their providers. New activity is expected after the reset.

A protected copy of all 70 public tables was restored to a separate Neon database with public connect revoked and read-only defaults. All row fingerprints, counts, indexes, constraints, triggers and sequence high-water marks matched. A reset rehearsal in that database rolled back successfully. A separate encrypted copy of every R2 object was authenticated and read back. No retained profile or configuration referenced a historical object. The original storage bucket was left intact.

The final operation used the existing production database with a single transaction and exclusive table locks. It rechecked the full archived state, preserved sequence values, switched the storage setting to a newly tested empty bucket and verified the account hashes and empty tables before committing. Ordinary reads could continue. Production workers stayed online. The preflight found no unprocessed chat jobs, open payment links or competing transactions. The confirmation checks covered the public site, sign-in route, readiness, package inventory, database, history search and file isolation. No real purchase, payout, login or refund was made as a check.

## What remains after cutover

The [scope inventory](table-scope.csv) describes the original plan. IDENTITY and STRUCTURE were retained. All ARCHIVE and EXPIRE rows were removed from the application. RECONFIGURE retained the existing site and integration settings, booking form definitions and empty default channels, with a fresh private storage bucket. FINANCE was emptied except for zero-balance wallet shells and the retained Paystack replay safeguards. External references can still appear when querying Paystack directly.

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

## Recovery and rollback

Run `node ops/launch-reset/verify-offline.mjs` in the original Windows account to authenticate the encrypted table and file backups without contacting any service. Preserve the protected Windows profile, the separate Recovery directory and PrivateHistory directory. Neither encrypted files nor private recovery notes belong in the repository. A replacement machine requires another authorized restore source or recovery of the original Windows profile.

For a single historical lookup use the pre-cutover index explicitly. For a whole record use the restricted recovery database and original private file store. Keep jobs, webhooks, outgoing messages and payment processing disconnected from historical data. The historical schema required matching the live commission precision, nullable schedule ownership and parent booking constraints. Restore identity values explicitly and suppress notification triggers in an isolated target only. Compare every row and attachment to its original hash. The private operator notes hold the details.

For an incident after reopening, freeze affected writers and preserve the current database and files before any recovery. Compare new bookings, identity changes, provider transactions and uploads with the archive. Restore only reviewed missing records into a staged copy and reconcile new writes before any switch. Never route the live service straight to the historical database or replay jobs, expired tokens or payment callbacks.
