# Public UI regression checks

Run from the repository root after the normal frozen pnpm install. Use Python 3.12 and Node 24.

```powershell
python -m pip install -r qa/public-ui/requirements.txt
python -m playwright install chromium
python qa/public-ui/check.py
```

To use an installed Chrome instead, set `$env:QA_BROWSER_CHANNEL = "chrome"` before the check. The script builds a test-only copy in `tmp/public-ui/build`. Run one copy per checkout. It substitutes an isolated guest or test account at build time. Playwright intercepts browser requests, serves static assets and synthetic responses, blocks service workers, and fails on unexpected writes. It does not submit bookings or payments. Never publish the test build.

## Launch acceptance

Run these commands one at a time because both rebuild the same temporary fixture.

```powershell
python -m playwright install webkit
python -B qa/public-ui/check.py --launch-only --engine chromium --api-delay-ms 250
python -B qa/public-ui/check.py --launch-only --engine webkit
```

Each run checks 20 journeys at 1440×900, 390×844 and 375×667. The delay affects fixture API fetches only. Browser engine and viewport simulation cannot certify real keyboards, camera uploads, installed app links or printer dialogs. Chrome checks PDF bytes. WebKit checks print layout and downloads where supported. An omitted browser performance metric means the engine did not report it. Keep the full regression run as a separate gate.

## Finding a regression

Open `tmp/public-ui/reports/<UTC timestamp>-<revision>/index.html` or download the **public-ui** artifact from **Actions → Public UI regression checks** and open the report after extraction. The workflow covers relevant PRs, pushes to main and manual runs. Reports are retained for 14 days in Actions. A dirty suffix identifies local changes. Each failure lists a case, viewport, message and screenshot where available. Build failures appear in the job log. The job reports results independently of the existing Registration checks workflow. Deployment policy is unchanged.

To compare an update with a known good run, keep the earlier report directory intact and pass its path.

```powershell
python qa/public-ui/check.py --compare "tmp/public-ui/reports/<earlier-run>"
```

Use the same browser, operating system and display settings. For matching screenshots the HTML shows before and after with the percentage of pixels whose luminance difference exceeds 15/255. Changes in dates or font rendering can move pixels. Review the images before deciding a visual change is a defect. A missing control, unexpected link, horizontal overflow, JavaScript error or failed interaction exits nonzero. The JSON report includes timings for the synthetic initial home render. They cannot predict customer loading times.

Each full run checks the public site and portals at 1440×900, 390×844 and 375×667. The 36 public checks cover search popovers, package filters and detail, channel visibility, guest and simulated member destinations, and closed registration. Use `--travel-only` to run just the 27 app and OTA checks. These cover app navigation, sign-in destinations, search, cancellation, filters, room rates, checkout, preserving entries on resize, the return from payment and printable confirmations. The test harness intercepts even the quote and payment-return POST requests locally. Check the six synthetic A4 PDFs in the report folder when reviewing print layout.

Use `python -B qa/public-ui/check.py --portals-only` for the production readiness checks across pilgrim, agent, staff and admin pages. The saved checkout case uses an expired record and a record from a different account before resuming the current customer's reservation. It checks that opening the payment review creates no booking or payment. The documents case checks the issued ticket link, long file names, pagination, upload categories and a new vaccination certificate. For real sign-in and provider evidence, repeat these journeys with designated test accounts on a staging deployment. Browser fixtures do not exercise Clerk verification or actual object storage.

Use `--pilgrim-only` for pilgrim checks. They use fake accounts and synthetic bookings for authentication handoff, dashboard navigation, card downloads, visa links, the five-step registration form, passport cropping, a simulated Paystack popup and payment returns. All simulated writes are restricted to the local fixture. The three card PDFs and the six trip PDFs contain fixture data only. Run the live-service and device checks separately in test mode.

Use `--agent-only` for agent checks. The harness simulates registration shortcuts, discount precedence, masked balances, approval review and submission, commission receipts, navigation and access gates. It never sends requests to a real wallet.

Use `--baseline-only` only for capturing pre-redesign references with the older four-tab app navigation. It skips new UI assertions and does not qualify as release verification.

## Recovery

1. Compare the first failing case with the same case in a passing report. Check the commit diff for its route and shared components.
2. Reproduce with the standard command. Add an assertion for any missed issue and rerun the full checks after fixing it.
3. Before release, also run the workspace typecheck, frontend production build, 22 protected suites and full API test suite described in the redesign tracker. Check real mobile browsers and test-mode auth/payment journeys separately.
4. If an issue reaches production, restore the previous known-good Railway image and verify the affected route. For the code fix, revert just the UI phase commit on a clean branch or fix the affected component. Preserve unrelated work. No data migration is required by this UI phase.

## Admin and staff

Use `python qa/public-ui/check.py --admin-only` for focused checks. The full run includes the same scenarios. These synthetic roles cover overview shortcuts, mobile navigation, direct-link denial, the registration entry screen, ground staff tasks, standalone EHajj exit, visa selection and two-page ID card download. The fixtures cannot verify real staff permission grants or live data.

## Channel desk

Run `python qa/public-ui/check.py --channels-only` to check settings navigation, unsaved edits, deep links, draft separation, and simulated keyboard resizing. The inbox and team chat scenarios intercept synthetic POSTs to localhost, check recipient and content, then return success after the next draft is typed. No replies are delivered. The simulated visual viewport is a layout check. Before release, also open the keyboard on a physical phone and check the composer and pause switch.
