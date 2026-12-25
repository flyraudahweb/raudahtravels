const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const rootDir = path.resolve(__dirname, "..");
const logoPath = path.join(rootDir, "artifacts", "raudah-travels", "public", "logo.png");
const outputDir = path.join(rootDir, "output", "pdf");
const outputPdf = path.join(outputDir, "FlyRaudah-WhatsApp-Telegram-Registration-Guide.pdf");
const tempHtml = path.join(outputDir, ".whatsapp-telegram-guide.tmp.html");

fs.mkdirSync(outputDir, { recursive: true });

const logoBase64 = fs.readFileSync(logoPath).toString("base64");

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
    background: #F5F7FF;
    color: #1E293B;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .page {
    width: 210mm;
    height: 297mm;
    padding: 11.5mm 13mm 10.5mm 13mm;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    page-break-after: always;
    break-after: page;
    background: #F5F7FF;
    overflow: hidden;
  }
  .page:last-child {
    page-break-after: auto;
    break-after: auto;
  }
  .top-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 10px;
  }
  .brand-left {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .top-bar img {
    height: 36px;
    width: auto;
    object-fit: contain;
  }
  .guide-label {
    font-size: 11.5px;
    font-weight: 800;
    letter-spacing: 0.06em;
    color: #1C2172;
    text-transform: uppercase;
  }
  .page-tag {
    font-size: 11px;
    font-weight: 700;
    color: #475569;
    background: #E2E8F0;
    padding: 4px 10px;
    border-radius: 999px;
  }
  .hero {
    background: linear-gradient(135deg, #161A63 0%, #1F257F 65%, #283099 100%);
    border-radius: 18px;
    padding: 20px 26px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 13px;
    box-shadow: 0 8px 22px rgba(28, 33, 114, 0.14);
  }
  .hero h1 {
    font-size: 24px;
    font-weight: 800;
    color: #FFFFFF;
    letter-spacing: -0.02em;
    line-height: 1.18;
    margin-bottom: 6px;
  }
  .hero .sub {
    font-size: 12px;
    font-weight: 500;
    color: rgba(255, 255, 255, 0.86);
    line-height: 1.45;
  }
  .hero-pills {
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex-shrink: 0;
  }
  .pill {
    font-size: 11.2px;
    font-weight: 800;
    padding: 7px 14px;
    border-radius: 10px;
    white-space: nowrap;
    text-align: center;
  }
  .pill-wa {
    background: #DCFCE7;
    color: #166534;
  }
  .pill-tg {
    background: #E0F2FE;
    color: #075985;
  }
  .section-title {
    font-size: 12px;
    font-weight: 800;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: #1C2172;
    margin-bottom: 8px;
  }
  .steps-strip {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 10px;
    margin-bottom: 13px;
  }
  .step-card {
    background: #FFFFFF;
    border: 1px solid #DDE5F4;
    border-radius: 13px;
    padding: 12px 13px;
  }
  .step-num {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border-radius: 7px;
    background: #1C2172;
    color: #FFFFFF;
    font-size: 11.5px;
    font-weight: 800;
    margin-bottom: 6px;
  }
  .step-card h3 {
    font-size: 12.5px;
    font-weight: 800;
    color: #0F172A;
    margin-bottom: 4px;
  }
  .step-card p {
    font-size: 11px;
    line-height: 1.42;
    color: #475569;
  }
  .roles-stack {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .role-card {
    background: #FFFFFF;
    border: 1px solid #E2E8F0;
    border-left-width: 5px;
    border-radius: 14px;
    padding: 13px 16px;
    box-shadow: 0 2px 6px rgba(15, 23, 42, 0.03);
  }
  .role-pilgrim { border-left-color: #059669; }
  .role-agent   { border-left-color: #D97706; }
  .role-staff   { border-left-color: #1C2172; }
  .role-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 7px;
  }
  .role-head h2 {
    font-size: 14.5px;
    font-weight: 800;
    color: #0F172A;
  }
  .badge {
    font-size: 10.5px;
    font-weight: 800;
    padding: 3px 9px;
    border-radius: 999px;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }
  .badge-green  { background: #ECFDF5; color: #047857; border: 1px solid #A7F3D0; }
  .badge-amber  { background: #FFFBEB; color: #B45309; border: 1px solid #FDE68A; }
  .badge-indigo { background: #EEF2FF; color: #3730A3; border: 1px solid #C7D2FE; }
  .bullet-list {
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 4.5px;
  }
  .bullet-list li {
    font-size: 11.4px;
    line-height: 1.44;
    color: #334155;
    padding-left: 14px;
    position: relative;
  }
  .bullet-list li::before {
    content: "•";
    position: absolute;
    left: 2px;
    top: 0;
    color: #1C2172;
    font-weight: 800;
  }
  code {
    font-family: Consolas, "Courier New", monospace;
    font-size: 10.6px;
    background: #F1F5F9;
    color: #0F172A;
    padding: 1px 5px;
    border-radius: 5px;
    border: 1px solid #E2E8F0;
    font-weight: 700;
    white-space: nowrap;
  }
  .grid-2 {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
    margin-bottom: 12px;
  }
  .card {
    background: #FFFFFF;
    border: 1px solid #E2E8F0;
    border-radius: 14px;
    padding: 14px 16px;
    box-shadow: 0 2px 6px rgba(15, 23, 42, 0.03);
  }
  .card h2 {
    font-size: 14px;
    font-weight: 800;
    color: #0F172A;
    margin-bottom: 8px;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 11.2px;
  }
  th {
    text-align: left;
    font-size: 10.5px;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #475569;
    background: #F8FAFC;
    padding: 6px 9px;
    border-bottom: 1px solid #E2E8F0;
  }
  td {
    padding: 6px 9px;
    border-bottom: 1px solid #F1F5F9;
    color: #334155;
    vertical-align: top;
    line-height: 1.38;
  }
  tr:last-child td {
    border-bottom: none;
  }
  .cmd-col {
    width: 34%;
    white-space: nowrap;
  }
  .callout {
    background: #EEF1FF;
    border: 1px solid #C7D2FE;
    border-radius: 14px;
    padding: 13px 16px;
  }
  .callout h3 {
    font-size: 12.8px;
    font-weight: 800;
    color: #1C2172;
    margin-bottom: 5px;
  }
  .callout p {
    font-size: 11.2px;
    line-height: 1.46;
    color: #334155;
    margin-bottom: 4px;
  }
  .callout p:last-child {
    margin-bottom: 0;
  }
  .footer {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 10.5px;
    font-weight: 600;
    color: #64748B;
    border-top: 1px solid #DDE5F4;
    padding-top: 8px;
    margin-top: 8px;
  }
</style>
</head>
<body>

  <!-- ==================== PAGE 1 ==================== -->
  <div class="page">
    <div>
      <div class="top-bar">
        <div class="brand-left">
          <img src="data:image/png;base64,${logoBase64}" alt="FlyRaudah Logo" />
          <span class="guide-label">Quick Start Guide &middot; Pilgrims, Agents &amp; Staff</span>
        </div>
        <span class="page-tag">Page 1 of 2</span>
      </div>

      <div class="hero">
        <div>
          <h1>WhatsApp &amp; Telegram<br />Pilgrim Registration Guide</h1>
          <p class="sub">Register 1 pilgrim or a family/group of up to 20 completely inside WhatsApp or Telegram &mdash; with instant AI passport reading, automatic Staff/Agent attribution, and in-chat Paystack payment.</p>
        </div>
        <div class="hero-pills">
          <span class="pill pill-wa">WhatsApp Ready</span>
          <span class="pill pill-tg">Telegram Ready</span>
        </div>
      </div>

      <div class="section-title">How Every Registration Works (4 Simple Steps)</div>
      <div class="steps-strip">
        <div class="step-card">
          <div class="step-num">1</div>
          <h3>Passport or Name</h3>
          <p>Snap a clear photo of the passport data page (AI auto-fills Name, Passport No., DOB &amp; Expiry) &mdash; or type the full name.</p>
        </div>
        <div class="step-card">
          <div class="step-num">2</div>
          <h3>Phone Number</h3>
          <p>On WhatsApp, reply <code>1</code> to use your WhatsApp number, or type the pilgrim&rsquo;s phone (e.g. <code>08031234567</code>).</p>
        </div>
        <div class="step-card">
          <div class="step-num">3</div>
          <h3>Pick Package</h3>
          <p>Reply with the package number (<code>1</code>&ndash;<code>5</code>, <code>N</code> for more) or <code>0</code> to let Staff assign one.</p>
        </div>
        <div class="step-card">
          <div class="step-num">4</div>
          <h3>Confirm &amp; Pay</h3>
          <p>Review the summary and reply <code>1</code> to confirm. Once approved, pay directly via the Paystack link sent in chat.</p>
        </div>
      </div>

      <div class="section-title">Role-by-Role Walkthrough</div>
      <div class="roles-stack">

        <!-- Pilgrims -->
        <div class="role-card role-pilgrim">
          <div class="role-head">
            <h2>1. For Normal Users (Pilgrims &amp; Families)</h2>
            <span class="badge badge-green">Self-Registration</span>
          </div>
          <ul class="bullet-list">
            <li><strong>Start in 1 tap:</strong> Click <strong>Register via WhatsApp</strong> or <strong>Telegram</strong> on any FlyRaudah package page (pre-selects that package!) or from your Dashboard, or simply message our WhatsApp/Telegram bot and say <code>Hi</code>.</li>
            <li><strong>Single or Family Group:</strong> Reply <code>1</code> for <strong>1 Pilgrim</strong> or <code>2</code> for a <strong>Group / Family (2&ndash;20 pilgrims)</strong>. Groups reuse the contact phone and package automatically &mdash; just send each person&rsquo;s passport photo one by one.</li>
            <li><strong>Sync with your portal account (optional):</strong> Signed-in pilgrims can tap <strong>Link my account</strong> on their Dashboard so approved bookings appear automatically in <strong>My Bookings</strong>.</li>
            <li><strong>Approval &amp; Payment:</strong> After quick staff verification, you&rsquo;ll receive your Booking Reference (<code>RDH-...</code>) and a secure <strong>Paystack checkout link</strong> right in chat, followed by an instant payment receipt.</li>
          </ul>
        </div>

        <!-- Agents -->
        <div class="role-card role-agent">
          <div class="role-head">
            <h2>2. For Travel Agents</h2>
            <span class="badge badge-amber">Auto Agency &amp; Commission Tagging</span>
          </div>
          <ul class="bullet-list">
            <li><strong>One-time setup (Portal Link Code):</strong> Sign in to <strong>Agent Portal &rarr; Overview</strong> (or <strong>My Clients</strong>), click <strong>Connect WhatsApp / Telegram</strong>, and tap <strong>Open in WhatsApp</strong> or <strong>Open in Telegram</strong> to send your 1-tap <code>LINK-XXXXXX</code> code (valid 10 minutes).</li>
            <li><strong>WhatsApp quick alternative:</strong> Send <code>/agent YOUR_CODE</code> directly from your agency&rsquo;s registered WhatsApp phone number to link immediately.</li>
            <li><strong>Register unlimited clients:</strong> Register 1 client or groups of 2&ndash;20 back-to-back. Every submission is automatically tagged with your <strong>Agency Name &amp; Commission</strong> for Admin review and approval.</li>
            <li><strong>Track progress anytime:</strong> Send <code>/my</code> in chat to see your last 5 client submissions and approval/booking statuses. Send <code>/logout</code> anytime to unlink.</li>
          </ul>
        </div>

        <!-- Staff -->
        <div class="role-card role-staff">
          <div class="role-head">
            <h2>3. For FlyRaudah Staff</h2>
            <span class="badge badge-indigo">Instant Booking or Review Queue</span>
          </div>
          <ul class="bullet-list">
            <li><strong>One-time setup:</strong> Open <strong>Admin &rarr; Book Pilgrim</strong> or <strong>Admin &rarr; AI Registrations</strong>, click <strong>Connect Staff WhatsApp / Telegram</strong>, and send your 1-tap <code>LINK-XXXXXX</code> code into WhatsApp or Telegram.</li>
            <li><strong>Two ways to finish at Step 4:</strong> Linked staff with booking permission see two confirm choices:
              <strong>(1) Instant Booking</strong> &mdash; creates the official booking (<code>RDH-...</code>) and Paystack payment link immediately; or
              <strong>(2) Submit to Review Queue</strong> &mdash; sends the draft to <strong>AI Registrations</strong> for later inspection.</li>
            <li><strong>Built-in safety:</strong> If a passport is incomplete, expired, unassigned, or flagged as a confirmed duplicate, the bot automatically routes it to the <strong>Review Queue</strong> so overrides are always audited.</li>
          </ul>
        </div>

      </div>
    </div>

    <div class="footer">
      <span>FlyRaudah &nbsp;&middot;&nbsp; Raudah Travels &amp; Tours</span>
      <span>flyraudah.com.ng &nbsp;&middot;&nbsp; WhatsApp &amp; Telegram Registration Guide</span>
    </div>
  </div>

  <!-- ==================== PAGE 2 ==================== -->
  <div class="page">
    <div>
      <div class="top-bar">
        <div class="brand-left">
          <img src="data:image/png;base64,${logoBase64}" alt="FlyRaudah Logo" />
          <span class="guide-label">Commands, Admin Review &amp; Best Practices</span>
        </div>
        <span class="page-tag">Page 2 of 2</span>
      </div>

      <div class="card" style="margin-bottom: 12px;">
        <h2>Quick Chat Commands (Works on Both WhatsApp &amp; Telegram)</h2>
        <table>
          <thead>
            <tr>
              <th class="cmd-col">Command / Reply</th>
              <th>What It Does</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td class="cmd-col"><code>1</code>, <code>2</code>, <code>3</code> &hellip; / <code>N</code> / <code>P</code></td>
              <td>Pick any menu option or package by number. Use <code>N</code> / <code>P</code> to browse more packages, or <code>0</code> to let Staff choose.</td>
            </tr>
            <tr>
              <td class="cmd-col"><code>/start</code> or <code>/menu</code></td>
              <td>Open your role-tailored main menu (Pilgrim, Agent, or Staff).</td>
            </tr>
            <tr>
              <td class="cmd-col"><code>/single</code> &nbsp;|&nbsp; <code>/bulk 4</code></td>
              <td>Start a 1-pilgrim registration or a group/family registration (2&ndash;20 pilgrims).</td>
            </tr>
            <tr>
              <td class="cmd-col"><code>/ask &lt;question&gt;</code></td>
              <td>Ask about live FlyRaudah packages, prices, office locations, or visa rules anytime without losing your draft.</td>
            </tr>
            <tr>
              <td class="cmd-col"><code>/back</code> &nbsp;|&nbsp; <code>edit package</code></td>
              <td>Go back one step or change your selected package before confirming.</td>
            </tr>
            <tr>
              <td class="cmd-col"><code>name: ...</code> &nbsp;|&nbsp; <code>phone: ...</code></td>
              <td>Fix a typo inline anytime (also works with <code>email: ...</code> and <code>passport: ...</code>).</td>
            </tr>
            <tr>
              <td class="cmd-col"><code>/status</code> &nbsp;|&nbsp; <code>/my</code></td>
              <td><code>/status</code> shows your current draft; <code>/my</code> shows your last 5 submissions and booking statuses.</td>
            </tr>
            <tr>
              <td class="cmd-col"><code>/whoami</code> &nbsp;|&nbsp; <code>/logout</code></td>
              <td>Check which Staff/Agent/Pilgrim account is linked to your chat, or unlink it cleanly.</td>
            </tr>
            <tr>
              <td class="cmd-col"><code>/cancel</code> &nbsp;|&nbsp; <code>/help</code></td>
              <td>Cancel the current draft to start over, or display the in-chat help guide.</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="grid-2">
        <div class="card">
          <h2>Reviewing Drafts (Admin Console)</h2>
          <ul class="bullet-list">
            <li>Open <strong>Admin &rarr; Pilgrims &amp; Travel &rarr; AI Registrations</strong>.</li>
            <li>Spot who submitted each draft instantly via the role badge: <strong>Pilgrim</strong>, <strong>Agent: &lt;Agency&gt;</strong>, or <strong>Staff: &lt;Name&gt;</strong>.</li>
            <li>Click <strong>Review</strong> to inspect the passport scan and confirm the auto-framed <strong>Face Crop</strong> (400&times;400 headshot).</li>
            <li>Edit any field or click <strong>Retry Extraction</strong> if OCR needs a second pass.</li>
            <li>Click <strong>Approve</strong>: creates the booking (<code>RDH-...</code>), applies linked Agent/Pilgrim records, messages the user in chat, and sends their <strong>Paystack link</strong> automatically.</li>
            <li>Failed messages appear in the top red alert bar with the exact error and one-click <strong>Retry</strong> or <strong>Skip</strong>.</li>
          </ul>
        </div>

        <div class="card">
          <h2>Passport Photo &amp; Payment Tips</h2>
          <ul class="bullet-list">
            <li><strong>Supported files:</strong> Clear <strong>JPEG, PNG, or WebP</strong> photo up to <strong>8 MB</strong> (do not send PDFs or blurry screenshots).</li>
            <li><strong>Best photo framing:</strong> Lay the passport flat in bright, even light with all 4 corners and the bottom MRZ lines clearly visible and glare-free.</li>
            <li><strong>If a photo is rejected:</strong> The bot explains why (blur, glare, cropped edge) so you can snap a clearer photo right away.</li>
            <li><strong>In-chat Paystack payment:</strong> Tap the Paystack link in chat, complete payment, and tap <strong>Return to WhatsApp / Telegram</strong> &mdash; your confirmation receipt arrives automatically in chat.</li>
            <li><strong>Expired drafts:</strong> Drafts stay open for 48 hours. If expired, simply tap <strong>Resume</strong> or <strong>Start again</strong>.</li>
          </ul>
        </div>
      </div>

      <div class="callout">
        <h3>Getting Started Today &amp; Admin Configuration Notes</h3>
        <p>
          <strong>Twilio WhatsApp Sandbox (Current Live Number):</strong> Before your first test message, join the sandbox once by sending <code>join total-lead</code> to <strong>+1 415 523 8886</strong> on WhatsApp, then reply <code>Hi</code> to begin registering.
        </p>
        <p>
          <strong>Switching to Direct Meta WhatsApp Later:</strong> Go to <strong>Admin &rarr; Settings &rarr; AI Registration Agent</strong>, switch <strong>WhatsApp Provider</strong> from <em>Twilio WhatsApp</em> to <em>Meta WhatsApp Cloud API</em>, save credentials, and run <strong>Test provider connections</strong> &mdash; all existing conversations and linked Staff/Agent accounts carry over seamlessly.
        </p>
        <p>
          <strong>Privacy &amp; Security:</strong> Link codes (<code>LINK-XXXXXX</code>) expire in 10 minutes and work only once. Staff and Agent access is checked live on every message, and rejected/expired passport photos are automatically purged after 30 days.
        </p>
      </div>
    </div>

    <div class="footer">
      <span>FlyRaudah &nbsp;&middot;&nbsp; WhatsApp &amp; Telegram Registration</span>
      <span>Admin &rarr; AI Registrations &nbsp;&middot;&nbsp; Admin &rarr; Settings</span>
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
