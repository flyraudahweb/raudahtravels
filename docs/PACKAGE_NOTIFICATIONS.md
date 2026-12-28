# Package notifications

## Release

Deploy the API before applying `lib/db/drizzle/0035_package_notices.sql` in a transaction. The earlier receipt path remains available until the table exists. Check that no older worker is running when enabling the migration. There is no historical payment backfill. New booking, payment and visa changes enqueue references in the same transaction. Check for database warnings containing “FlyRaudah package notice unavailable” if a queue write fails.

The maintenance worker checks every minute. It leases up to 20 notices per tick per process. Four attempts are allowed, five minutes apart. Recheck the underlying booking before manually handling a failed notice. The send operation uses a Resend idempotency key. A successful API response means provider acceptance. Check Resend for actual delivery and bounces.

```sql
SELECT kind, coalesce(outcome, 'waiting') AS state, count(*), min(created_at)
FROM package_notices GROUP BY 1,2 ORDER BY 1,2;
```

Use `PACKAGE_NOTICES=off` to pause the new worker in an emergency. This leaves the original immediate receipts and existing reminder worker active. Review queued items before resuming, particularly any payments already handled by the immediate sender. Use `PACKAGE_REMINDERS=off` separately for payment reminders.

## What customers receive

- A reservation with an active deadline gets a payment deadline email. A confirmed booking gets a confirmation. Fully paid confirmed departures get a reminder the day before travel during Lagos daytime hours.
- Verified package payments get a receipt with the booking slip PDF when rendering succeeds. If rendering fails the email still includes the summary. Cancelled, archived and overpaid bookings go through the existing review rules.
- The existing hold worker handles 12-hour, 3-hour and 30-minute reminders for standard 24-hour holds and sends expiry notices. Eligibility is checked again before sending.
- Visa processing, approval, rejection, ticket readiness, cancellations and completion use the customer dashboard for details. Emails contain no visa or ticket files.
- A usable booking email or an eligible account email is required. The new chat notifications require the original customer conversation or a linked customer account. A phone number alone is insufficient.

## WhatsApp

Nine English utility templates use the names `flyraudah_<event>_v1` for reserved, reminder, confirmed, receipt, expired, visa, ticket, departure and status. Check Twilio Content Template Builder for approval. The API accepts only matching approved utility text in the first 100 items returned by Twilio. Cache lifetime is five minutes.

Register a dedicated WhatsApp sender with Twilio, connect the existing signed webhook and update the sender in FlyRaudah channel settings. The shared sandbox cannot deliver these custom templates. Verify one active chat and one approved out-of-window notification with an opted-in test recipient before relying on WhatsApp. In active conversations the Paystack PDF is sent directly. Outside the window the receipt template directs customers to their account. An unavailable template never falls back to sending free-form media.
