const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");
const { Pool } = require("pg");

const rootDir = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(rootDir, ".env") });

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}

const sqlPath = path.join(
  rootDir,
  "lib",
  "db",
  "drizzle",
  "0025_commission_payments.sql",
);
const sql = fs.readFileSync(sqlPath, "utf8");

(async () => {
  const conn = process.env.DATABASE_URL;
  const useSSL =
    conn.includes("neon.tech") ||
    conn.includes("supabase.co") ||
    conn.includes("sslmode=require");
  const pool = new Pool({
    connectionString: conn,
    ssl: useSSL ? { rejectUnauthorized: false } : undefined,
    connectionTimeoutMillis: 30000,
  });

  try {
    console.log("Applying 0025_commission_payments.sql...");
    await pool.query(sql);

    const tables = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'commission%' ORDER BY table_name",
    );
    console.log(
      "Verified commission tables:",
      tables.rows.map((r) => r.table_name).join(", "),
    );

    const counts = await pool.query(`
      SELECT
        (SELECT count(*)::int FROM commissions) AS legacy_commissions,
        (SELECT count(*)::int FROM commission_records) AS commission_records,
        (SELECT count(*)::int FROM commission_payments) AS commission_payments,
        (SELECT count(*)::int FROM commission_payment_allocations) AS allocations,
        (SELECT count(*)::int FROM commission_payment_audit_logs) AS audit_logs
    `);
    console.log("Row counts:", counts.rows[0]);
  } finally {
    await pool.end();
  }
})().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
