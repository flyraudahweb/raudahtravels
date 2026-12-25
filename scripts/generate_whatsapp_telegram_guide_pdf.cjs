const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const { execFileSync } = require("child_process");

const rootDir = path.resolve(__dirname, "..");
const logoPath = path.join(rootDir, "artifacts", "raudah-travels", "public", "logo.png");
const outputDir = path.join(rootDir, "output", "pdf");
const outputPdf = path.join(outputDir, "FlyRaudah-WhatsApp-Telegram-Registration-Guide.pdf");
const tempHtml = path.join(outputDir, ".whatsapp-telegram-guide.tmp.html");

fs.mkdirSync(outputDir, { recursive: true });

const logoBase64 = fs.readFileSync(logoPath).toString("base64");
const logoSrc = `data:image/png;base64,${logoBase64}`;

function findBrowserBinary() {
  const envPath = process.env.CHROME_PATH && process.env.CHROME_PATH.trim();
  if (envPath) {
    if (fs.existsSync(envPath)) return envPath;
    throw new Error(`CHROME_PATH does not exist: ${envPath}`);
  }

  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/microsoft-edge",
            "/snap/bin/chromium",
          ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  const binNames =
    process.platform === "win32"
      ? ["chrome.exe", "msedge.exe"]
      : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"];
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const bin of binNames) {
      const full = path.join(dir, bin);
      if (fs.existsSync(full)) return full;
    }
  }

  return null;
}

const iconCheck = `<svg class="ico ico-ok" viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="9" fill="#ECFDF5" stroke="#A7F3D0" stroke-width="1.2"/><path d="M6.2 10.2l2.5 2.5 5.1-5.3" stroke="#059669" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const iconWarn = `<svg class="ico ico-warn" viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="9" fill="#FEF2F2" stroke="#FECACA" stroke-width="1.2"/><path d="M7.2 7.2l5.6 5.6M12.8 7.2l-5.6 5.6" stroke="#DC2626" stroke-width="1.8" stroke-linecap="round"/></svg>`;
const iconArrow = `<svg class="flow-arrow" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4 10h11M11 6l4 4-4 4" stroke="#94A3B8" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>FlyRaudah — WhatsApp &amp; Telegram Registration Guide</title>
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
    font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
    background: #FFFFFF;
    color: #1E293B;
    font-size: 12.2px;
    line-height: 1.5;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  /* Page shell: pure white, generous 17-18mm margins, zero overflow */
  .page {
    width: 210mm;
    height: 297mm;
    padding: 17mm 18mm 15mm 18mm;
    background: #FFFFFF;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    page-break-after: always;
    break-after: page;
    overflow: hidden;
  }
  .page:last-child {
    page-break-after: auto;
    break-after: auto;
  }

  /* Slim branded header */
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-bottom: 12px;
    border-bottom: 1px solid #E2E8F0;
    margin-bottom: 20px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 11px;
  }
  .brand img {
    height: 30px;
    width: auto;
    object-fit: contain;
  }
  .brand-divider {
    width: 1px;
    height: 18px;
    background: #CBD5E1;
  }
  .brand-sub {
    font-size: 11px;
    font-weight: 600;
    color: #64748B;
    letter-spacing: 0.02em;
  }
  .header-right {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .channel-tag {
    font-size: 10.5px;
    font-weight: 700;
    padding: 3px 9px;
    border-radius: 999px;
  }
  .tag-wa { background: #ECFDF5; color: #166534; }
  .tag-tg { background: #F0F9FF; color: #075985; }
  .page-num {
    font-size: 10.8px;
    font-weight: 600;
    color: #64748B;
    padding-left: 4px;
  }

  /* Editorial Page Title */
  .title-block {
    margin-bottom: 22px;
  }
  .eyebrow {
    display: inline-block;
    font-size: 10.2px;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    padding: 3px 10px;
    border-radius: 999px;
    margin-bottom: 9px;
  }
  .eyebrow-pilgrim { background: #ECFDF5; color: #047857; }
  .eyebrow-agent   { background: #FFFBEB; color: #B45309; }
  .eyebrow-staff   { background: #EEF2FF; color: #1C2172; }
  .eyebrow-ref     { background: #F1F5F9; color: #334155; }

  h1 {
    font-size: 23px;
    font-weight: 800;
    color: #0F172A;
    letter-spacing: -0.02em;
    line-height: 1.2;
    margin-bottom: 6px;
  }
  .lead {
    font-size: 12.5px;
    color: #475569;
    line-height: 1.52;
    max-width: 96%;
  }

  /* Section labels & spacing */
  .section {
    margin-bottom: 20px;
  }
  .section:last-child {
    margin-bottom: 0;
  }
  .section-label {
    font-size: 10.8px;
    font-weight: 800;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    color: #1C2172;
    margin-bottom: 10px;
  }
  .section-label-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    margin-bottom: 10px;
  }
  .section-label-row .section-label {
    margin-bottom: 0;
  }
  .section-hint {
    font-size: 11px;
    color: #64748B;
  }

  /* Inline monospace command chips: subtle borderless #EEF2FF */
  code {
    font-family: Consolas, "SFMono-Regular", Menlo, "Courier New", monospace;
    font-size: 11px;
    font-weight: 700;
    background: #EEF2FF;
    color: #1C2172;
    padding: 1px 5px;
    border-radius: 4px;
    white-space: nowrap;
  }

  /* Clean hairline panels (zero drop shadows) */
  .panel {
    background: #FFFFFF;
    border: 1px solid #E2E8F0;
    border-radius: 12px;
    padding: 16px 18px;
  }
  .panel-soft {
    background: #F8FAFC;
    border: 1px solid #E2E8F0;
    border-radius: 12px;
    padding: 15px 18px;
  }
  .panel-tint-indigo {
    background: #F8FAFF;
    border: 1px solid #DCE3F8;
    border-radius: 12px;
    padding: 15px 18px;
  }
  .panel-tint-amber {
    background: #FFFDF7;
    border: 1px solid #F3E4BE;
    border-radius: 12px;
    padding: 15px 18px;
  }
  .panel h2, .panel-soft h2, .panel-tint-indigo h2, .panel-tint-amber h2 {
    font-size: 13.8px;
    font-weight: 800;
    color: #0F172A;
    margin-bottom: 8px;
  }
  .panel h3, .panel-soft h3, .panel-tint-indigo h3, .panel-tint-amber h3 {
    font-size: 12.8px;
    font-weight: 700;
    color: #0F172A;
    margin-bottom: 5px;
  }
  .panel p, .panel-soft p, .panel-tint-indigo p, .panel-tint-amber p {
    font-size: 12.2px;
    color: #334155;
    line-height: 1.52;
  }

  /* Horizontal 4-step strip (Page 1) */
  .steps-4 {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 11px;
  }
  .step-box {
    border: 1px solid #E2E8F0;
    border-radius: 12px;
    padding: 14px 13px;
    background: #FFFFFF;
  }
  .step-index {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 999px;
    background: #1C2172;
    color: #FFFFFF;
    font-size: 11.5px;
    font-weight: 800;
    margin-bottom: 9px;
  }
  .step-box h3 {
    font-size: 12.6px;
    font-weight: 800;
    color: #0F172A;
    margin-bottom: 5px;
    line-height: 1.25;
  }
  .step-box p {
    font-size: 11.8px;
    line-height: 1.48;
    color: #475569;
  }

  /* Clean bullets */
  .bullets {
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .bullets li {
    font-size: 12.2px;
    line-height: 1.52;
    color: #334155;
    padding-left: 16px;
    position: relative;
  }
  .bullets li::before {
    content: "";
    position: absolute;
    left: 2px;
    top: 7.5px;
    width: 5px;
    height: 5px;
    border-radius: 999px;
    background: #1C2172;
  }
  .bullets-emerald li::before { background: #059669; }
  .bullets-amber li::before   { background: #D97706; }
  .bullets strong {
    color: #0F172A;
    font-weight: 700;
  }

  /* Grids */
  .grid-2 {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 14px;
  }
  .grid-3 {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 12px;
  }

  /* Passport Photo Do/Don't Bar (Page 1) */
  .photo-item {
    border: 1px solid #E2E8F0;
    border-radius: 11px;
    padding: 13px 14px;
    background: #F8FAFC;
  }
  .photo-head {
    display: flex;
    align-items: center;
    gap: 7px;
    margin-bottom: 5px;
  }
  .ico {
    width: 18px;
    height: 18px;
    flex-shrink: 0;
  }
  .photo-head span {
    font-size: 12px;
    font-weight: 800;
    color: #0F172A;
  }
  .photo-item p {
    font-size: 11.6px;
    line-height: 1.46;
    color: #475569;
  }

  /* Subtle divider between halves (Page 3) */
  .half-divider {
    height: 1px;
    background: #E2E8F0;
    margin: 18px 0 18px 0;
  }

  /* Visual 4-Stage + Live Website Flow (Page 3) */
  .flow-strip {
    display: flex;
    align-items: stretch;
    justify-content: space-between;
    gap: 4px;
    margin-bottom: 15px;
  }
  .flow-node {
    flex: 1;
    border: 1px solid #E2E8F0;
    border-radius: 10px;
    padding: 10px 9px;
    background: #FFFFFF;
    text-align: center;
  }
  .flow-node-live {
    background: #1C2172;
    border-color: #1C2172;
    color: #FFFFFF;
  }
  .flow-step {
    font-size: 9.5px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #64748B;
    margin-bottom: 3px;
  }
  .flow-node-live .flow-step {
    color: #C7D2FE;
  }
  .flow-title {
    font-size: 12px;
    font-weight: 800;
    color: #0F172A;
    margin-bottom: 2px;
  }
  .flow-node-live .flow-title {
    color: #FFFFFF;
  }
  .flow-desc {
    font-size: 10.4px;
    line-height: 1.32;
    color: #475569;
  }
  .flow-node-live .flow-desc {
    color: #E0E7FF;
  }
  .flow-arrow-wrap {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .flow-arrow {
    width: 15px;
    height: 15px;
  }

  /* Command Reference Table (Page 4) */
  .cmd-columns {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 18px;
    margin-bottom: 12px;
  }
  .cmd-group {
    margin-bottom: 13px;
  }
  .cmd-group:last-child {
    margin-bottom: 0;
  }
  .cmd-group-title {
    font-size: 10.4px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: #1C2172;
    padding-bottom: 4px;
    border-bottom: 1px solid #E2E8F0;
    margin-bottom: 6px;
  }
  .cmd-list {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .cmd-row {
    display: flex;
    align-items: baseline;
    gap: 8px;
    font-size: 11.3px;
    line-height: 1.38;
  }
  .cmd-key {
    flex-shrink: 0;
    width: 108px;
  }
  .cmd-key code {
    font-size: 10.2px;
    padding: 1px 4.5px;
  }
  .cmd-desc {
    color: #334155;
  }

  .inline-tip {
    margin-bottom: 16px;
    padding: 8px 13px;
    background: #F8FAFC;
    border: 1px solid #E2E8F0;
    border-radius: 9px;
    font-size: 11.2px;
    color: #475569;
    line-height: 1.44;
  }
  .inline-tip strong {
    color: #0F172A;
  }

  /* Admin Desk Overview Cards (Page 4 bottom) */
  .desk-card {
    border: 1px solid #E2E8F0;
    border-radius: 10px;
    padding: 12px 13px;
    background: #F8FAFC;
  }
  .desk-card h3 {
    font-size: 11.6px;
    font-weight: 800;
    color: #0F172A;
    margin-bottom: 4px;
  }
  .desk-card p {
    font-size: 11.2px;
    line-height: 1.44;
    color: #475569;
  }

  /* Clean Footer */
  .footer {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding-top: 10px;
    border-top: 1px solid #E2E8F0;
    font-size: 10.6px;
    color: #64748B;
    font-weight: 500;
  }
  .footer strong {
    color: #1C2172;
    font-weight: 700;
  }
</style>
</head>
<body>

  <!-- ====================================================================== -->
  <!-- PAGE 1 — PILGRIMS & FAMILIES (QUICK START)                             -->
  <!-- ====================================================================== -->
  <div class="page">
    <div>
      <div class="header">
        <div class="brand">
          <img src="${logoSrc}" alt="FlyRaudah Logo" />
          <span class="brand-divider"></span>
          <span class="brand-sub">WhatsApp &amp; Telegram Guide</span>
        </div>
        <div class="header-right">
          <span class="channel-tag tag-wa">WhatsApp</span>
          <span class="channel-tag tag-tg">Telegram</span>
          <span class="page-num">Page 1 of 4</span>
        </div>
      </div>

      <div class="title-block">
        <span class="eyebrow eyebrow-pilgrim">Pilgrims &amp; Families &middot; Quick Start</span>
        <h1>Register in Minutes on WhatsApp or Telegram</h1>
        <p class="lead">
          Register yourself or your entire family without filling long forms &mdash; snap a passport photo, confirm your package, and pay securely right inside chat.
        </p>
      </div>

      <div class="section">
        <div class="section-label">How It Works &mdash; 4 Simple Steps</div>
        <div class="steps-4">
          <div class="step-box">
            <div class="step-index">1</div>
            <h3>Say Hi or Send Passport</h3>
            <p>Tap <strong>Register via WhatsApp / Telegram</strong> on any package, or send <code>Hi</code> and snap a clear passport photo.</p>
          </div>
          <div class="step-box">
            <div class="step-index">2</div>
            <h3>Confirm Phone</h3>
            <p>On WhatsApp, reply <code>1</code> to use your own WhatsApp number, or type the pilgrim&rsquo;s phone number.</p>
          </div>
          <div class="step-box">
            <div class="step-index">3</div>
            <h3>Pick Package</h3>
            <p>Reply with a package number (<code>1</code>&ndash;<code>5</code>, or <code>N</code> for more), or reply <code>0</code> to let Staff assign one.</p>
          </div>
          <div class="step-box">
            <div class="step-index">4</div>
            <h3>Confirm &amp; Pay</h3>
            <p>Review your summary, reply <code>1</code> to confirm, and complete payment via the Paystack link sent in chat.</p>
          </div>
        </div>
      </div>

      <div class="section">
        <div class="section-label">What You Can Do in Chat</div>
        <div class="panel">
          <ul class="bullets bullets-emerald">
            <li>
              <strong>Single or Family Group (2&ndash;20 Pilgrims):</strong>
              Reply <code>1</code> for one pilgrim or <code>2</code> for a family/group. Your contact phone and chosen package carry over automatically as you send each person&rsquo;s passport photo.
            </li>
            <li>
              <strong>Full-Amount Paystack Link &amp; Automatic Official Receipt:</strong>
              Once confirmed, you receive your booking reference (<code>RDH-XXXX</code>) and a secure full-amount Paystack link. After checkout, your official FlyRaudah receipt arrives automatically in chat.
            </li>
            <li>
              <strong>Sync with Your FlyRaudah Account (Optional):</strong>
              Signed-in pilgrims can tap <strong>Link my account</strong> on the website Dashboard so approved bookings, visas, and receipts appear automatically in <strong>My Bookings</strong>.
            </li>
            <li>
              <strong>Live Staff Assistance Anytime:</strong>
              Need to speak with a team member? Send <code>/human</code> anytime to pause the automated assistant and chat directly with FlyRaudah staff. Send <code>/bot</code> whenever you want to resume.
            </li>
          </ul>
        </div>
      </div>

      <div class="section">
        <div class="section-label">Passport Photo Quick Check</div>
        <div class="grid-3">
          <div class="photo-item">
            <div class="photo-head">
              ${iconCheck}
              <span>Flat &amp; Even Light</span>
            </div>
            <p>Lay the passport data page flat in bright, even light with all four corners and bottom MRZ lines clearly visible.</p>
          </div>
          <div class="photo-item">
            <div class="photo-head">
              ${iconCheck}
              <span>Direct Camera Photo</span>
            </div>
            <p>Send a sharp JPEG, PNG, or WebP photo up to 8 MB so name, passport number, DOB, and expiry fill accurately.</p>
          </div>
          <div class="photo-item">
            <div class="photo-head">
              ${iconWarn}
              <span>Avoid Glare or PDFs</span>
            </div>
            <p>Do not send flash-glare photos, cropped screenshots, or PDF files. If a scan looks unclear, simply snap again.</p>
          </div>
        </div>
      </div>
    </div>

    <div class="footer">
      <span><strong>FlyRaudah</strong> &middot; Raudah Travels &amp; Tours</span>
      <span>flyraudah.com.ng &middot; Pilgrim Quick Start Handout</span>
    </div>
  </div>

  <!-- ====================================================================== -->
  <!-- PAGE 2 — TRAVEL AGENTS GUIDE                                           -->
  <!-- ====================================================================== -->
  <div class="page">
    <div>
      <div class="header">
        <div class="brand">
          <img src="${logoSrc}" alt="FlyRaudah Logo" />
          <span class="brand-divider"></span>
          <span class="brand-sub">Travel Agents Guide</span>
        </div>
        <div class="header-right">
          <span class="channel-tag tag-wa">WhatsApp</span>
          <span class="channel-tag tag-tg">Telegram</span>
          <span class="page-num">Page 2 of 4</span>
        </div>
      </div>

      <div class="title-block">
        <span class="eyebrow eyebrow-agent">Travel Agents &middot; Partner Desk</span>
        <h1>Register Clients, Earn Commission &amp; Pay in Chat</h1>
        <p class="lead">
          Connect your agency once to book single clients or groups of up to 20 with automatic agency net pricing, instant payment choices, and secure wallet approvals.
        </p>
      </div>

      <div class="section">
        <div class="section-label">1. Connect Your Agency in One Tap</div>
        <div class="grid-2">
          <div class="panel-soft">
            <h3>Portal Link Code (WhatsApp &amp; Telegram)</h3>
            <p>
              Sign in to <strong>Agent Portal &rarr; Overview</strong> (or <strong>My Clients</strong>), click <strong>Connect WhatsApp / Telegram</strong>, and tap Open to send your one-time <code>LINK-XXXXXX</code> code (valid 10 minutes).
            </p>
          </div>
          <div class="panel-soft">
            <h3>Quick WhatsApp Code</h3>
            <p>
              Messaging from your agency&rsquo;s registered WhatsApp number? Send <code>/agent YOUR_CODE</code> to connect instantly. Disconnect anytime with <code>/unlink</code>.
            </p>
          </div>
        </div>
      </div>

      <div class="section">
        <div class="section-label">2. Single &amp; Group Registration with Automatic Agency Pricing</div>
        <div class="panel">
          <ul class="bullets bullets-amber">
            <li>
              <strong>Book 1 Client or Groups of 2&ndash;20:</strong>
              Use <code>/new</code> for a single client or <code>/bulk 5</code> for a group. Send each passport photo back-to-back while keeping the shared package and contact details intact.
            </li>
            <li>
              <strong>Automatic Agency Net Price &amp; Commission:</strong>
              Every booking created from your linked chat is automatically attributed to your agency &mdash; applying your <strong>Agency Net Price &amp; Commission</strong> without manual follow-up.
            </li>
            <li>
              <strong>Track Recent Clients Anytime:</strong>
              Send <code>/my</code> to check your latest client registrations, booking references (<code>RDH-XXXX</code>), and live payment or approval statuses.
            </li>
          </ul>
        </div>
      </div>

      <div class="section">
        <div class="section-label">3. Instant Payment Choice (Per Booking)</div>
        <div class="grid-2">
          <div class="panel">
            <h3>Full-Amount Paystack Link</h3>
            <p>
              Send <code>/pay_link &lt;REF&gt;</code> (or tap the Paystack button) to generate a full-amount checkout link you can pay yourself or forward to your client. Official receipt arrives in chat automatically.
            </p>
          </div>
          <div class="panel-tint-amber">
            <h3>Pay Instantly from Agent Wallet</h3>
            <p>
              Send <code>/pay_my_wallet &lt;REF&gt;</code> to settle your agency booking immediately from your FlyRaudah Agent Wallet &mdash; receiving an <strong>automatic official receipt</strong> and your updated <strong>remaining wallet balance</strong>.
            </p>
          </div>
        </div>
      </div>

      <div class="section">
        <div class="section-label">4. Approving Staff Wallet Requests</div>
        <div class="panel">
          <ul class="bullets bullets-amber">
            <li>
              <strong>Explicit Agency Control:</strong>
              When FlyRaudah staff register a client on your behalf and request Agent Wallet payment, you receive an instant chat alert &mdash; your wallet is never debited without your approval.
            </li>
            <li>
              <strong>Approve or Decline in One Message:</strong>
              View pending and active requests with <code>/approvals</code>, then reply <code>/approve_wallet &lt;REF&gt;</code> (optional window: <code>1h</code>, <code>6h</code>, or <code>24h</code>) or <code>/decline_wallet &lt;REF&gt;</code>.
            </li>
            <li>
              <strong>Revoke Anytime Before Charge:</strong>
              Changed your mind before staff charges an approved booking? Send <code>/revoke_wallet &lt;REF&gt;</code> to cancel the unused approval immediately.
            </li>
          </ul>
        </div>
      </div>
    </div>

    <div class="footer">
      <span><strong>FlyRaudah</strong> &middot; Travel Agent Partner Desk</span>
      <span>Agent Portal &rarr; Overview &amp; My Clients</span>
    </div>
  </div>

  <!-- ====================================================================== -->
  <!-- PAGE 3 — FLYRAUDAH STAFF & CROSS-DEPARTMENT COLLABORATION              -->
  <!-- ====================================================================== -->
  <div class="page">
    <div>
      <div class="header">
        <div class="brand">
          <img src="${logoSrc}" alt="FlyRaudah Logo" />
          <span class="brand-divider"></span>
          <span class="brand-sub">Staff &amp; Cross-Department Operations</span>
        </div>
        <div class="header-right">
          <span class="channel-tag tag-wa">WhatsApp</span>
          <span class="channel-tag tag-tg">Telegram</span>
          <span class="page-num">Page 3 of 4</span>
        </div>
      </div>

      <div class="title-block" style="margin-bottom: 16px;">
        <span class="eyebrow eyebrow-staff">FlyRaudah Staff &amp; Departments</span>
        <h1>Staff Registration Desk &amp; Cross-Department Hub</h1>
        <p class="lead">
          Register pilgrims directly or on behalf of agencies, then coordinate Finance, Passport, and Visa updates from WhatsApp or Telegram &mdash; synced live to the website.
        </p>
      </div>

      <!-- TOP HALF: Registration Desk -->
      <div class="section" style="margin-bottom: 14px;">
        <div class="section-label-row">
          <span class="section-label">Part A &middot; Registration Desk in WhatsApp &amp; Telegram</span>
          <span class="section-hint">Link once via Admin &rarr; Book Pilgrim using <code>LINK-XXXXXX</code></span>
        </div>
        <div class="grid-2">
          <div class="panel">
            <h3>Direct Pilgrim vs. Agency Mode</h3>
            <ul class="bullets" style="gap: 7px; margin-top: 6px;">
              <li><strong>Direct Pilgrim:</strong> Start with <code>/new</code> or <code>/direct</code> for walk-in and individual bookings (single or <code>/bulk</code> groups of 2&ndash;20).</li>
              <li><strong>For Travel Agent:</strong> Send <code>/for_agent</code> (with code or agency name) to tag the booking with the partner&rsquo;s agency net pricing and commission.</li>
            </ul>
          </div>
          <div class="panel">
            <h3>Instant Booking &amp; Payment Options</h3>
            <ul class="bullets" style="gap: 7px; margin-top: 6px;">
              <li><strong>Instant Booking:</strong> Confirm to issue an official <code>RDH-XXXX</code> booking right away (incomplete or flagged scans route safely to review).</li>
              <li><strong>Paystack or Agent Wallet:</strong> Send <code>/pay_link &lt;REF&gt;</code> for Paystack, or use <code>/request_wallet &lt;REF&gt;</code> and <code>/pay_wallet &lt;REF&gt;</code> once the agency approves.</li>
            </ul>
          </div>
        </div>
      </div>

      <div class="half-divider"></div>

      <!-- BOTTOM HALF: Cross-Department Collaboration Hub -->
      <div class="section">
        <div class="section-label-row">
          <span class="section-label">Part B &middot; Cross-Department Hub (Live Website Sync)</span>
          <span class="section-hint">Mirrors your Admin Staff role permissions</span>
        </div>

        <!-- Visual 4-Stage Flow -> Live Website -->
        <div class="flow-strip">
          <div class="flow-node">
            <div class="flow-step">Stage 1</div>
            <div class="flow-title">Registration</div>
            <div class="flow-desc">Instant RDH booking</div>
          </div>
          <div class="flow-arrow-wrap">${iconArrow}</div>
          <div class="flow-node">
            <div class="flow-step">Stage 2</div>
            <div class="flow-title">Finance</div>
            <div class="flow-desc">Paystack or Wallet</div>
          </div>
          <div class="flow-arrow-wrap">${iconArrow}</div>
          <div class="flow-node">
            <div class="flow-step">Stage 3</div>
            <div class="flow-title">Passport</div>
            <div class="flow-desc">Verify &amp; track status</div>
          </div>
          <div class="flow-arrow-wrap">${iconArrow}</div>
          <div class="flow-node">
            <div class="flow-step">Stage 4</div>
            <div class="flow-title">Visa</div>
            <div class="flow-desc">Submit &amp; approve</div>
          </div>
          <div class="flow-arrow-wrap">${iconArrow}</div>
          <div class="flow-node flow-node-live">
            <div class="flow-step">Instant Sync</div>
            <div class="flow-title">Live Website</div>
            <div class="flow-desc">Admin, Agent &amp; Pilgrim</div>
          </div>
        </div>

        <div class="panel-tint-indigo">
          <ul class="bullets">
            <li>
              <strong>Pull Up Any Booking in Seconds:</strong>
              Authorized staff simply send <code>/booking &lt;REF&gt;</code> (or type <code>RDH-XXXX</code> directly) or search by name, phone, or passport with <code>/find &lt;name&gt;</code> to open the live Booking Operations Card.
            </li>
            <li>
              <strong>Update Visa, Passport &amp; Payment Directly in Chat:</strong>
              Use <code>/visa</code> (pending, submitted, approved, rejected), <code>/passport</code> (received, verified, submitted_embassy, issue_flagged, returned), or trigger payment actions &mdash; gated automatically by your department permissions.
            </li>
            <li>
              <strong>Log Notes &amp; Hand Off Across Teams:</strong>
              Record audit-ready notes with <code>/note &lt;REF&gt; &lt;text&gt;</code>, or alert the next team via <code>/handoff &lt;REF&gt; visa|passport|finance|operations</code> so linked staff receive an instant ping in chat and on the website.
            </li>
            <li>
              <strong>Reflected Immediately on the Live Website:</strong>
              Every chat update writes directly to FlyRaudah&rsquo;s live database &mdash; updating <strong>Admin Passports</strong>, <strong>Visa Management</strong>, <strong>WhatsApp &amp; Telegram Desk</strong>, <strong>Agent Portal</strong>, and <strong>Pilgrim My Bookings</strong> in real time.
            </li>
          </ul>
        </div>
      </div>
    </div>

    <div class="footer">
      <span><strong>FlyRaudah</strong> &middot; Internal Staff &amp; Cross-Department Operations</span>
      <span>Admin &rarr; WhatsApp &amp; Telegram Desk</span>
    </div>
  </div>

  <!-- ====================================================================== -->
  <!-- PAGE 4 — QUICK COMMAND REFERENCE & ADMIN DESK                          -->
  <!-- ====================================================================== -->
  <div class="page">
    <div>
      <div class="header">
        <div class="brand">
          <img src="${logoSrc}" alt="FlyRaudah Logo" />
          <span class="brand-divider"></span>
          <span class="brand-sub">Command Reference &amp; Admin Desk</span>
        </div>
        <div class="header-right">
          <span class="channel-tag tag-wa">WhatsApp</span>
          <span class="channel-tag tag-tg">Telegram</span>
          <span class="page-num">Page 4 of 4</span>
        </div>
      </div>

      <div class="title-block" style="margin-bottom: 14px;">
        <span class="eyebrow eyebrow-ref">Reference Sheet &amp; Admin Overview</span>
        <h1 style="font-size: 21px;">Quick Command Reference &amp; Admin Desk</h1>
        <p class="lead" style="font-size: 12px;">
          All commands work on both WhatsApp and Telegram. Numbered menu replies (<code>1</code>, <code>2</code>, <code>N</code>/<code>P</code>) also work at every step.
        </p>
      </div>

      <!-- Breathable 2-Column Command Cheat Sheet (balanced 14 left / 13 right) -->
      <div class="cmd-columns">
        <!-- LEFT COLUMN -->
        <div>
          <div class="cmd-group">
            <div class="cmd-group-title">General &amp; Registration</div>
            <div class="cmd-list">
              <div class="cmd-row"><span class="cmd-key"><code>/start</code> <code>/menu</code></span><span class="cmd-desc">Open your role-tailored main menu</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/new</code></span><span class="cmd-desc">Start a single pilgrim registration</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/bulk</code></span><span class="cmd-desc">Group registration (e.g. <code>/bulk 4</code>, 2&ndash;20)</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/status</code></span><span class="cmd-desc">View details in your current draft</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/back</code></span><span class="cmd-desc">Step back without losing progress</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/cancel</code></span><span class="cmd-desc">Cancel active draft and start fresh</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/ask</code></span><span class="cmd-desc">Ask about packages, prices, or visas</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/human</code> <code>/bot</code></span><span class="cmd-desc">Request live staff; <code>/bot</code> resumes bot</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/my</code></span><span class="cmd-desc">Recent submissions &amp; booking refs</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/unlink</code> <code>/help</code></span><span class="cmd-desc">Disconnect account, or view chat help</span></div>
            </div>
          </div>

          <div class="cmd-group">
            <div class="cmd-group-title">Staff Registration &amp; Wallet</div>
            <div class="cmd-list">
              <div class="cmd-row"><span class="cmd-key"><code>/for_agent</code></span><span class="cmd-desc">Register on behalf of a Travel Agent</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/direct</code></span><span class="cmd-desc">Switch back to Direct Pilgrim mode</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/request_wallet</code></span><span class="cmd-desc">Request Agent Wallet approval (<code>&lt;REF&gt;</code>)</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/pay_wallet</code></span><span class="cmd-desc">Charge an approved Agent Wallet booking</span></div>
            </div>
          </div>
        </div>

        <!-- RIGHT COLUMN -->
        <div>
          <div class="cmd-group">
            <div class="cmd-group-title">Travel Agents</div>
            <div class="cmd-list">
              <div class="cmd-row"><span class="cmd-key"><code>/agent</code></span><span class="cmd-desc">Link agency on WhatsApp (<code>/agent CODE</code>)</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/pay_link</code></span><span class="cmd-desc">Full-amount Paystack link (<code>&lt;REF&gt;</code>)</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/pay_my_wallet</code></span><span class="cmd-desc">Pay agency booking from Agent Wallet</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/approvals</code></span><span class="cmd-desc">View pending &amp; active wallet approvals</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/approve_wallet</code></span><span class="cmd-desc">Approve wallet request (<code>1h|6h|24h</code>)</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/decline_wallet</code></span><span class="cmd-desc">Decline a staff wallet debit request</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/revoke_wallet</code></span><span class="cmd-desc">Revoke an unused wallet approval</span></div>
            </div>
          </div>

          <div class="cmd-group">
            <div class="cmd-group-title">Cross-Department Booking Hub</div>
            <div class="cmd-list">
              <div class="cmd-row"><span class="cmd-key"><code>/booking</code></span><span class="cmd-desc">Open Booking Hub (or type <code>RDH-XXXX</code>)</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/find</code></span><span class="cmd-desc">Search by name, phone, or passport</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/visa</code></span><span class="cmd-desc">Set Visa status (<code>pending|submitted|approved|rejected</code>)</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/passport</code></span><span class="cmd-desc">Set Passport status (<code>received|verified|...</code>)</span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/handoff</code></span><span class="cmd-desc">Ping <code>visa|passport|finance|operations</code></span></div>
              <div class="cmd-row"><span class="cmd-key"><code>/note</code></span><span class="cmd-desc">Add a timestamped department note</span></div>
            </div>
          </div>
        </div>
      </div>

      <div class="inline-tip">
        <strong>Quick Inline Fixes:</strong> While reviewing a draft, type <code>name: ...</code>, <code>phone: ...</code>, <code>passport: ...</code>, or <code>edit package</code> to fix any detail without restarting.
      </div>

      <!-- Admin Desk Overview -->
      <div class="section">
        <div class="section-label-row">
          <span class="section-label">WhatsApp &amp; Telegram Desk &middot; Admin Console Overview</span>
          <span class="section-hint">Admin &rarr; WhatsApp &amp; Telegram</span>
        </div>
        <div class="grid-3">
          <div class="desk-card">
            <h3>Live Conversations Inbox</h3>
            <p>Monitor all WhatsApp and Telegram chats in one split-pane inbox, filter users needing help, and retry or skip failed deliveries in one click.</p>
          </div>
          <div class="desk-card">
            <h3>Human Takeover</h3>
            <p>Step into any live conversation, pause the automated assistant while staff replies from the dashboard, and resume the bot cleanly once resolved.</p>
          </div>
          <div class="desk-card">
            <h3>Hybrid Auto-Send &amp; Spot-Check</h3>
            <p>Toggle <strong>Hybrid Smart Auto-Send</strong> to auto-confirm clean scans and send Paystack links, while flagged scans route to <strong>Passport Spot-Check</strong>.</p>
          </div>
        </div>
      </div>
    </div>

    <div class="footer">
      <span><strong>FlyRaudah</strong> &middot; WhatsApp &amp; Telegram Desk</span>
      <span>Admin &rarr; WhatsApp &amp; Telegram &middot; Admin &rarr; Settings</span>
    </div>
  </div>

</body>
</html>`;

const browser = findBrowserBinary();
if (!browser) {
  throw new Error(
    "No headless Chrome/Chromium/Edge binary found to render PDF. Set CHROME_PATH to a Chromium-based browser executable.",
  );
}

fs.writeFileSync(tempHtml, html, "utf8");

try {
  const fileUrl = pathToFileURL(tempHtml).href;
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
} finally {
  if (fs.existsSync(tempHtml)) {
    fs.unlinkSync(tempHtml);
  }
}

console.log("Generated PDF:", outputPdf);
