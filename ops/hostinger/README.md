# FlyRaudah operating costs

## Database workers

Job rows, transactions, de-duplication, retries and payment verification stay in PostgreSQL. The API process schedules work locally. A process checks for chat work at startup and after 15 quiet minutes. New inbound messages and queued replies enable the usual one-second ticks for 35 seconds. Each processed job renews that time, covering the retry interval. API writes and channel activity also resume minute-level maintenance. The existing half-hour registration cleanup stays in place.

The first maintenance run is one minute after boot. A database check keeps normal minute-level processing while there are pending payment or supplier jobs, booking holds, active reservations, notifications or prebook claims. An unavailable activity check keeps workers active. Each stage has its own concurrency guard. Empty periods have a 15-minute safety sweep. Jobs inserted outside the API or missed on a process crash may wait for that sweep. Recovery, payment and delivery timestamps remain authoritative.

For new job producers, call `workers.wakeChat()` or `workers.wakeMaintenance()` after the write commits. Keep transaction-scoped callbacks in `afterRegistrationCommit` when using registration transactions. New timed job types need a matching durable check in `pendingWorkerActivity`.

Set `FLYRAUDAH_IDLE_MODE=off` on Railway and restart to restore the previous polling cadence. If a queue ages unexpectedly, first check the activity warning, provider status and the oldest pending job. Never replay a purchase or payment to wake a worker.

Compare Neon CU-hours and active time over equivalent periods of traffic. Use `/api/healthz` for routine liveness checks and keep `/api/readyz` for deployment readiness. The latter queries the database. Uptime probes, user traffic, other clients or disabled scale-to-zero can keep compute active.

## Optional public video host

Only the four public files under `artifacts/raudah-travels/public/videos` listed in [media.caddy](media.caddy) belong in `/srv/flyraudah-media/videos`. Verify SHA-256 against the release and use a read-only static server. Keep private uploads, auth, database access and API secrets off this host.

1. Confirm control of `media.flyraudah.com.ng`, verify its DNS record resolves to the intended VPS and check the host's existing site configuration for conflicts. Keep the main domain unchanged.
2. Import the site block once, validate the complete Caddy configuration, and gracefully reload. Verify trusted HTTPS, correct MIME types, anonymous cross-origin access, byte ranges (206), and 404s on unlisted paths. Recheck existing sites.
3. The verified media origin is enabled on flyraudah.com.ng and www.flyraudah.com.ng. Use `VITE_FLYRAUDAH_MEDIA=on` for preview testing. Verify mobile and desktop playback, including failure of the first media source. Posters and fallback films remain local.
4. To revert, set `VITE_FLYRAUDAH_MEDIA=off`, rebuild and confirm the deployed player uses the local film before removing the site block. Do not repoint DNS while clients still use the old host.

The VPS runs `flyraudah-public-check.timer` every 15 minutes. The service checks the public health response and the four local files against /srv/flyraudah-media/media.sha256. Inspect results with `journalctl -u flyraudah-public-check.service`. Update the manifest and media together on replacement. To stop the checks use `systemctl disable --now flyraudah-public-check.timer`. Outbound alerts are opt-in. See the setup below.

An authorized staff conversation list or detail refresh requests a single chat check on the next worker tick. Multiple requests before that tick are coalesced. The normal inbound signal still starts the full active window.

Install the root-owned, read-only `public_check.py` under /srv/flyraudah-media before updating the service unit. Keep it outside the public /videos path. The check uses a fixed HTTPS host and rejects redirects. Run `python -B -m unittest discover -s ops/hostinger` before an update, then verify the service exits successfully and the timer remains enabled.

## Public incident alerts

The existing timer continues to work without a credential. To activate email, place a root-owned 0600 JSON file at `/etc/flyraudah/alerts.json` with three string fields, `from` (verified sender), `to` (approved duty mailbox) and `key` (separate, send-only Resend key). Do not store credentials or customer addresses in the repo. Keep all files outside the media route.

Install `alerts.conf` as a systemd drop-in for `flyraudah-public-check.service` in `/etc/systemd/system/flyraudah-public-check.service.d/`. Update the Python file, reload systemd and run the service once. Check the unit and timer. On a failed probe, inspect the service log. The monitor sends one alert per state change and records an anonymous delivery key in the private state directory until Resend acknowledges it. Check Resend and the receiving mailbox if the request times out. Acknowledgement alone does not confirm inbox delivery. To deactivate alerts remove the drop-in, reload systemd and verify that the original probe still runs.

For acceptance, use an isolated copy with a separate state directory and an approved test address. Simulate a bad checksum in that copy only. Run twice, correct the checksum, run again and confirm one incident and one recovery in the mailbox. Avoid changing the live assets. If delivery itself fails, the service exits nonzero. An external check is still needed if the VPS cannot run.

The separate GitHub workflow `Public uptime` runs manually or hourly when the repository variable `FLYRAUDAH_UPTIME` is `on`. Subscribe the on-call team to workflow failures and check the last run regularly. It checks public liveness without waking Neon and does not cover checkout, workers, media, database readiness or the VPS timer.
