const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const rootDir = path.resolve(__dirname, "..");
const logoPath = path.join(rootDir, "artifacts", "raudah-travels", "public", "logo.png");
const outputDir = path.join(rootDir, "output", "pdf");
const outputPdf = path.join(outputDir, "FlyRaudah-Commission-Payments-Cheat-Sheet.pdf");
const tempHtml = path.join(outputDir, ".commission-cheat-sheet.tmp.html");

fs.mkdirSync(outputDir, { recursive: true });

const logoBase64 = fs.readFileSync(logoPath).toString("base64");

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>FlyRaudah — Commission Payments Staff Quick Guide</title>
<style>
  @page {
    size: A4 portrait;
    margin: 0;
  }
  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }
  html, body {
    width: 210mm;
    height: 297mm;
    font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
    background: #F5F7FF;
    color: #1E293B;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .page {
    width: 210mm;
    height: 297mm;
    padding: 13mm 14mm 12mm 14mm;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .top-bar {
    display: flex;
    align-items: center;
    gap: 14px;
    margin-bottom: 14px;
  }
  .top-bar img {
    height: 44px;
    width: auto;
    object-fit: contain;
  }
  .top-bar .guide-label {
    font-size: 13px;
    font-weight: 800;
    letter-spacing: 0.05em;
    color: #1C2172;
    text-transform: uppercase;
  }
  .hero {
    background: linear-gradient(135deg, #161A63 0%, #1F257F 100%);
    border-radius: 20px;
    padding: 26px 32px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 18px;
    box-shadow: 0 8px 24px rgba(28, 33, 114, 0.14);
  }
  .hero h1 {
    font-size: 31px;
    font-weight: 800;
    color: #FFFFFF;
    letter-spacing: -0.02em;
    line-height: 1.15;
    margin-bottom: 9px;
  }
  .hero .breadcrumb {
    font-size: 13px;
    font-weight: 500;
    color: rgba(255, 255, 255, 0.82);
    letter-spacing: 0.01em;
  }
  .hero .pill {
    background: #FFFFFF;
    color: #1C2172;
    font-size: 12.5px;
    font-weight: 800;
    padding: 11px 20px;
    border-radius: 12px;
    white-space: nowrap;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12);
  }
  .grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 15px;
    margin-bottom: 16px;
  }
  .card {
    background: #FFFFFF;
    border: 1px solid #E2E8F0;
    border-radius: 16px;
    padding: 20px 22px;
    box-shadow: 0 2px 8px rgba(15, 23, 42, 0.03);
  }
  .card-header {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 11px;
  }
  .icon-box {
    width: 30px;
    height: 30px;
    border-radius: 9px;
    background: #FEF3C7;
    border: 1px solid #FDE68A;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .icon-box svg {
    width: 17px;
    height: 17px;
    stroke: #D97706;
    fill: none;
    stroke-width: 2.1;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .card h2 {
    font-size: 15.5px;
    font-weight: 800;
    color: #0F172A;
    letter-spacing: -0.01em;
  }
  .card p {
    font-size: 12.6px;
    line-height: 1.56;
    color: #334155;
  }
  .card strong {
    color: #0F172A;
    font-weight: 700;
  }
  .callout {
    background: #EEF1FF;
    border: 1px solid #D3DCFA;
    border-radius: 16px;
    padding: 18px 22px;
    margin-bottom: 14px;
  }
  .callout h3 {
    font-size: 14.5px;
    font-weight: 800;
    color: #1C2172;
    margin-bottom: 8px;
  }
  .callout p {
    font-size: 12.2px;
    line-height: 1.55;
    color: #1E293B;
    margin-bottom: 6px;
  }
  .callout p:last-child {
    margin-bottom: 0;
  }
  .callout strong {
    color: #1C2172;
    font-weight: 700;
  }
  .footer {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 11px;
    color: #64748B;
    padding-top: 2px;
  }
</style>
</head>
<body>
  <div class="page">
    <div>
      <!-- Top logo + guide badge -->
      <div class="top-bar">
        <img src="data:image/png;base64,${logoBase64}" alt="Raudah Travels" />
        <span class="guide-label">Staff Quick Guide</span>
      </div>

      <!-- Dark navy hero banner -->
      <div class="hero">
        <div>
          <h1>Commission Payments</h1>
          <div class="breadcrumb">Admin &nbsp;/&nbsp; Agents &amp; Finance &nbsp;/&nbsp; Commission Payments</div>
        </div>
        <div class="pill">Open commission payments</div>
      </div>

      <!-- 2x3 Feature Cards -->
      <div class="grid">
        <div class="card">
          <div class="card-header">
            <div class="icon-box">
              <svg viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>
            </div>
            <h2>Monitor commission balances</h2>
          </div>
          <p>
            Open <strong>Agents &amp; Finance &rarr; Commission Payments</strong>. Online booking commissions sync automatically from existing bookings. Use the top cards to check total earned, paid, awaiting payment, and today's or monthly payouts.
          </p>
        </div>

        <div class="card">
          <div class="card-header">
            <div class="icon-box">
              <svg viewBox="0 0 24 24"><rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2"/><path d="M6 12h.01M18 12h.01"/></svg>
            </div>
            <h2>Record full or partial payouts</h2>
          </div>
          <p>
            Click <strong>Pay</strong> on a record—or tick multiple records for the same agent for a batch payout. Enter the amount, choose <strong>Bank Transfer</strong>, <strong>Cash Payment</strong>, or a custom method, attach a receipt, and submit.
          </p>
        </div>

        <div class="card">
          <div class="card-header">
            <div class="icon-box">
              <svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/></svg>
            </div>
            <h2>Register offline bookings</h2>
          </div>
          <p>
            For bookings handled outside the portal, click <strong>Register Offline Commission</strong>. Choose the agent, enter the booking reference, passenger name, booking value, and commission earned—then pay it through the exact same workflow.
          </p>
        </div>

        <div class="card">
          <div class="card-header">
            <div class="icon-box">
              <svg viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>
            </div>
            <h2>Approve, cancel, or reverse</h2>
          </div>
          <p>
            Open <strong>Payment History</strong> to review payouts. When approvals are active, a Finance Manager clicks <strong>Approve</strong> (dual approval prevents self-approval). To correct an error, use <strong>Cancel</strong> or <strong>Reverse</strong> with a reason—history is never deleted.
          </p>
        </div>

        <div class="card">
          <div class="card-header">
            <div class="icon-box">
              <svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
            </div>
            <h2>Agent statements &amp; PDFs</h2>
          </div>
          <p>
            Open <strong>Agent Statements</strong> and choose an agent to view online and offline earnings, payment history, and balance. Filter by period and click <strong>Download PDF Statement</strong> or <strong>Excel</strong>. Agents also see their own read-only statement in the Agent Portal.
          </p>
        </div>

        <div class="card">
          <div class="card-header">
            <div class="icon-box">
              <svg viewBox="0 0 24 24"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
            </div>
            <h2>Reports, reconciliation &amp; settings</h2>
          </div>
          <p>
            Open <strong>Reports &amp; Reconciliation</strong> for daily, weekly, or monthly trends, staff totals, and to mark bank or cash payouts as <strong>Reconciled</strong>. Use <strong>Workflow Settings</strong> to configure approvals, thresholds, and custom payment methods.
          </p>
        </div>
      </div>

      <!-- Bottom Callout Box -->
      <div class="callout">
        <h3>Staff permissions &amp; financial safeguards</h3>
        <p>
          Assign access in <strong>Admin &rarr; System &rarr; Staff</strong>: grant <strong>Commission Payments (View)</strong> to Booking Staff, <strong>Commission Payments (Process)</strong> to Accounts Staff, and <strong>Commission Payments (Approve)</strong> to Finance Managers.
        </p>
        <p>
          <strong>Built-in controls:</strong> Bank transfers require a unique transaction reference; overpayments and duplicate references are blocked automatically, and every action is logged permanently in the <strong>Audit Trail</strong>. Evidence uploads support JPG, PNG, WebP, and PDF (max 2 MB).
        </p>
      </div>
    </div>

    <div class="footer">
      <span>FlyRaudah &nbsp;/&nbsp; Commission Payments</span>
      <span>Admin &rarr; Agents &amp; Finance &rarr; Commission Payments</span>
    </div>
  </div>
</body>
</html>`;

fs.writeFileSync(tempHtml, html, "utf8");

const chromeCandidates = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];
const browser = chromeCandidates.find((p) => fs.existsSync(p));
if (!browser) {
  throw new Error("No headless Chromium/Edge binary found to render PDF.");
}

const fileUrl = "file:///" + tempHtml.replace(/\\/g, "/");
execFileSync(
  browser,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--no-pdf-header-footer",
    `--print-to-pdf=${outputPdf}`,
    fileUrl,
  ],
  { stdio: "inherit" },
);

fs.unlinkSync(tempHtml);
console.log("Generated PDF:", outputPdf);
