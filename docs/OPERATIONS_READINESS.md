# FlyRaudah operational release checks

## Release and rollback

1. Use a pull request. Require the GitHub jobs `verify` and `public-ui` on main, including an up-to-date branch. Confirm both checks ran against the intended revision. The first job builds the services, tests the API and exercises recovery. The UI job also checks film playback and fallback. Monitor checks run separately from live messaging.
2. For a GitHub-linked Railway service enable [Wait for CI](https://docs.railway.com/deployments/github-autodeploys) in service settings. Confirm a failed check blocks promotion in staging. Manual CLI deployments need independent release verification. Record the last healthy deployment and its commit, configuration revision and schema version.
3. Check `/api/healthz` and `/api/readyz` after deployment. Check sign-in, the public package list, upload preview and the payment return page using a test environment. Compare errors, payment mismatches, overdue queue age, upload failures and supplier jobs with the pre-release baseline. Hold new releases if checks fail.
4. For an application regression, stop promotion and restore the last healthy Railway deployment. Confirm that version supports the current schema. Preserve opt-outs, financial records and pending payment jobs. Verify the probes and journeys again and record elapsed time. Database restores require a separate recovery decision. Do not restore an older database just to undo an application release.

## Rehearsal

Run `node ops/rehearse.mjs` from the repository root with workspace dependencies installed. It creates private temporary PostgreSQL databases on loopback, without running any app workers. The clean build runs the numbered SQL files in order with `ops/legacy-baseline.sql` between 0006 and 0007. This supplemental SQL reconstructs historical manual changes for empty installations only. Do not run it, the fixture script, the whole directory or an ORM push on a populated database. The old Drizzle journal is incomplete. Review individual pending SQL changes against the actual target, prepare a rollback plan and test on an isolated copy first.

The rehearsal compares ORM columns and underlying types, enum labels and index definitions. It checks notification triggers, rolls back a synthetic balance change, takes a stopped local cluster copy and starts a separate restored copy. It checks test identities, permissions, payments, receipt events and a separate local file hash. The printed duration starts at recovery and includes verification. It excludes backup creation. This measures a small local fixture only.

For a trusted operator only, `node ops/rehearse.mjs --compare` also reads public schema metadata from the root .env database in a read-only transaction. Review differences in both directions. A difference fails the check. The check does not compare all defaults, constraints, role grants, function bodies or table contents. Two partial booking lookup indexes from 0005 were absent on the configured database on 30 December 2026. Review usage and existing definitions before scheduling the two concurrent builds below, separately outside a transaction. Verify validity and run the comparison again. Do not execute the other statements in 0005 for this repair.

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bookings_batch_id
  ON bookings(batch_id) WHERE batch_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bookings_parent_booking_id
  ON bookings(parent_booking_id) WHERE parent_booking_id IS NOT NULL;
```

## Real recovery sign-off

- The super-admin JSON export contains selected tables and sensitive personal records. Store it encrypted with restricted access. The checksum detects file changes and cannot establish who produced a file. A preview checks format only. Use trusted exports and review dependencies. Duplicate IDs are skipped by default. Merge overwrites existing records. Any failed table rolls back the whole import. During a maintenance window allow for table locks and check the history before retrying after a network interruption.
- Obtain the Neon backup timestamp and [history window](https://neon.com/docs/postgres/backup-restore/branch-restore). Restore to a separate restricted branch with no live workers or external integrations. Preserve Clerk mappings and staff permissions. Compare schema and aggregate balances against the chosen recovery point. Reconcile all later successful charges with finance before switching traffic.
- Verify a separate private object backup and retention window. Restore sample objects to an isolated prefix. Check hashes, owner access and denied anonymous access. Verify that approved operators can retrieve configuration keys separately. A database copy alone cannot recover R2 objects, external identities or provider state.
- Record the recovery point, last verified backup, time to restore, time to validate and acceptable data loss per system. No production cleanup until the owner signs off on these measurements and a tested fallback.
- Assign an engineering responder to deployment failures and monitoring, a finance owner to settlement issues, a support owner to overdue chats, and a travel operations owner to supplier failures. Confirm a named backup for each. Test alert receipt using [the monitor checklist](../ops/hostinger/README.md).

## Privacy review

Confirm the public privacy contact is monitored. Confirm the 30-day temporary media cleanup runs, record exceptions and distinguish it from retention of completed bookings and documents. Obtain approved retention and disposal periods for identity documents, special requests, messages, payments, logs and backup copies. Review international processing and provider agreements with the privacy lead and counsel. Test identity verification, restricted fulfilment of an access request and deletion handling on a synthetic account, including what happens after a recovery.
