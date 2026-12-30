# Saudi ground staff handoffs

## Before a shift

1. Sign in with your own account. Open **Ground Staff** and tap **Refresh**.
2. Choose the package and departure date. Search by booking reference or ID tag. Check the traveller's name, trip dates, tier and group lead before opening **View full pilgrim info**. If the portrait is missing, check identity against the traveller's documents.
3. Check **Room conflicts** first. Clear filters to see conflicts outside your current search.

## At the hotel

- A paid two-person upgrade caps occupancy at two even if the original room choice says Quad. Count everyone, including the arriving pilgrim. A stricter limit still applies.
- Keep Luxury bookings separate from other bookings. A Luxury package alone does not establish a two-person upgrade.
- For a payment hold, keep the requested room limit and contact the booking team. Staff cannot clear a payment hold with a checkbox. Refresh after the underlying record is corrected.
- If placement conflicts with the booking, use **Flag room conflict**. This puts the record on the shared Ground Staff review list. Contact the booking team directly with the reference. The flag does not send an external message.
- After the team resolves the issue, enter the corrected occupancy and sharing arrangement. Confirm the review if prompted, then select **Mark as done**. The check records the handoff. The hotel still manages room assignments and availability.

## Visas and tickets

Open the correct file in each tab and compare the traveller, dates and route. A visa needs an approved application and a file. A ticket needs a file. If something is wrong, leave the task pending and request a replacement from the issuing team. Refresh before rechecking. A replacement can reopen the relevant task without cancelling other checks. Never share a staff download link with a traveller.

## Release checklist for administrators

- Apply `lib/db/drizzle/0036_ground_room_review.sql` before deploying the API and web bundle together. It adds one nullable column. No historic record backfill is needed.
- In **Admin → Staff**, give each authorized field worker **Ground Staff** on their own staff account. This permission covers the whole confirmed, unarchived roster and its private details. It does not isolate individual flight groups. Admin and super-admin roles already have access.
- Verify access with a named staff account and a separate account without the grant. Use synthetic bookings on staging. Verify a replacement file, a payment hold, a stale check and a flagged room through resolution.
- For rollback, pause room checks, roll the API and UI back together and retain the column. The old build cannot display the review queue. Reconcile outstanding flags before resuming checks.
