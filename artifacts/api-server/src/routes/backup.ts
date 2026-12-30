import { Router, type Request, type Response, type NextFunction } from "express";
import { getAuth } from "@clerk/express";
import { db, pool } from "@workspace/db";
import { profilesTable, backupHistoryTable } from "@workspace/db";
import { eq, desc } from "drizzle-orm";
import { createHash } from "crypto";
import { randomUUID } from "crypto";
import multer from "multer";

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const BACKUP_FORMAT_VERSION = "1.0";
const APP_ID = "raudah-travels-tours";

/* ── Tables to export (FK-safe order) ─────────────────────────────────────── */

const EXPORTABLE_TABLES: { key: string; label: string; group: string }[] = [
  { key: "profiles",                    label: "User Profiles",           group: "Core" },
  { key: "packages",                    label: "Packages",                group: "Core" },
  { key: "package_dates",               label: "Package Dates",           group: "Core" },
  { key: "package_accommodations",      label: "Package Accommodations",  group: "Core" },
  { key: "bank_accounts",               label: "Bank Accounts",           group: "Finance" },
  { key: "site_settings",               label: "Site Settings",           group: "System" },
  { key: "booking_form_fields",         label: "Booking Form Fields",     group: "System" },
  { key: "visa_providers",              label: "Visa Providers",          group: "Visa" },
  { key: "contact_messages",            label: "Contact Messages",        group: "Enquiries" },
  { key: "agents",                      label: "Agents",                  group: "Agents" },
  { key: "agent_applications",          label: "Agent Applications",      group: "Agents" },
  { key: "agent_clients",               label: "Agent Clients",           group: "Agents" },
  { key: "agent_wallets",               label: "Agent Wallets",           group: "Finance" },
  { key: "agent_package_discounts",     label: "Agent Package Discounts", group: "Agents" },
  { key: "chat_channels",               label: "Chat Channels",           group: "System" },
  { key: "staff_permissions",           label: "Staff Permissions",       group: "System" },
  { key: "staff_support_specialties",   label: "Staff Specialties",       group: "System" },
  { key: "bookings",                    label: "Bookings",                group: "Operations" },
  { key: "payments",                    label: "Payments",                group: "Finance" },
  { key: "commissions",                 label: "Commissions",             group: "Finance" },
  { key: "wallet_transactions",         label: "Wallet Transactions",     group: "Finance" },
  { key: "documents",                   label: "Documents",               group: "Operations" },
  { key: "notifications",               label: "Notifications",           group: "System" },
  { key: "support_tickets",             label: "Support Tickets",         group: "Support" },
  { key: "support_messages",            label: "Support Messages",        group: "Support" },
  { key: "visa_applications",           label: "Visa Applications",       group: "Visa" },
  { key: "booking_amendment_requests",  label: "Amendment Requests",      group: "Operations" },
  { key: "user_activity",               label: "User Activity",           group: "Audit" },
  { key: "staff_messages",              label: "Staff Messages",          group: "System" },
];

/* ── Auth guard (admin/super_admin only) ───────────────────────────────────── */

async function requireAdminOnly(req: Request, res: Response, next: NextFunction) {
  const { userId: clerkUserId } = getAuth(req);
  if (!clerkUserId) return res.status(401).json({ error: "Unauthorized" });
  const profile = await db.query.profilesTable.findFirst({ where: eq(profilesTable.clerkUserId, clerkUserId) });
  if (!profile || profile.accountStatus !== "active" || !["admin", "super_admin"].includes(profile.role)) {
    return res.status(403).json({ error: "Admin access required for backup operations" });
  }
  (req as any)._backupUser = profile;
  return next();
}

router.use("/admin/backup", requireAdminOnly as any, (_req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  next();
});

function requireSuperAdmin(req: Request, res: Response, next: NextFunction) {
  if ((req as any)._backupUser?.role !== "super_admin") {
    return res.status(403).json({ error: "Only Super Admins can perform this backup operation" });
  }
  return next();
}

const SENSITIVE_SITE_SETTING_KEYS = new Set([
  "paystack_secret_key",
  "gemini_api_key",
  "mistral_api_key",
  "resend_api_key",
  "smtp_pass",
  "ai_registration_config",
  "ota_config",
  "ota_wallet_funding",
  "ehajj_config",
]);
const SENSITIVE_SETTING_PATTERN = /(secret|token|password|pass|api_key|private_key)/i;

function isSensitiveSiteSettingKey(key: unknown): boolean {
  if (typeof key !== "string") return false;
  return SENSITIVE_SITE_SETTING_KEYS.has(key) || SENSITIVE_SETTING_PATTERN.test(key);
}

/* ── Helpers ────────────────────────────────────────────────────────────────── */

function computeChecksum(data: Record<string, unknown[]>): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(data));
  return `sha256:${hash.digest("hex")}`;
}

function verifyChecksum(data: Record<string, unknown[]>, checksum: string): boolean {
  return computeChecksum(data) === checksum;
}

/* ── GET /api/admin/backup/tables ─────────────────────────────────────────── */

router.get("/admin/backup/tables", (_req, res) => {
  return res.json({ tables: EXPORTABLE_TABLES });
});

/* ── GET /api/admin/backup/history ───────────────────────────────────────── */

router.get("/admin/backup/history", async (_req, res) => {
  const history = await db.query.backupHistoryTable.findMany({
    orderBy: [desc(backupHistoryTable.createdAt)],
    limit: 50,
  });
  return res.json({ history });
});

/* ── POST /api/admin/backup/export ───────────────────────────────────────── */

router.post("/admin/backup/export", requireSuperAdmin as any, async (req, res) => {
  const user = (req as any)._backupUser;
  const { tables: requestedTables, label } = (req.body ?? {}) as {
    tables?: string[];
    label?: string;
  };

  if ((requestedTables !== undefined && (!Array.isArray(requestedTables) || !requestedTables.length ||
      requestedTables.some(key => !EXPORTABLE_TABLES.some(t => t.key === key)))) ||
      (label !== undefined && typeof label !== "string")) {
    return res.status(400).json({ error: "Select valid backup tables and a text label." });
  }
  const tablesToExport = EXPORTABLE_TABLES.filter(t => !requestedTables || requestedTables.includes(t.key));
  const exportedAt = new Date().toISOString();
  const data: Record<string, unknown[]> = {};
  const tableStats: Record<string, number> = {};
  let totalRecords = 0;
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    for (const {key} of tablesToExport) {
      const result = await client.query(`SELECT * FROM public."${key}"`);
      const rows = key === "site_settings"
        ? result.rows.filter(row => !isSensitiveSiteSettingKey(row.key)) : result.rows;
      data[key] = rows;
      tableStats[key] = rows.length;
      totalRecords += rows.length;
    }
    await client.query("COMMIT");
  } catch {
    await client.query("ROLLBACK").catch(() => {});
    return res.status(503).json({ error: "Could not read every selected table. No partial export was created." });
  } finally {
    client.release();
  }

  const checksum = computeChecksum(data);

  const backup = {
    meta: {
      version: BACKUP_FORMAT_VERSION,
      app: APP_ID,
      exportedAt,
      exportedBy: user.email || user.id,
      exportedByName: user.fullName || user.email || "Admin",
      label: label || `Backup ${new Date(exportedAt).toLocaleDateString()}`,
      schemaVersion: 1,
      totalTables: tablesToExport.length,
      totalRecords,
      tableStats,
      checksum,
      scope: "selected_tables",
    },
    data,
  };

  const json = JSON.stringify(backup, null, 2);
  const sizeBytes = Buffer.byteLength(json, "utf8");

  const safeLabel = (label || "full").replace(/[^a-zA-Z0-9-_]/g, "-").slice(0, 40);
  const datePart = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const filename = `raudah-backup-${datePart}-${safeLabel}.json`;

  await db.insert(backupHistoryTable).values({
    id: randomUUID(),
    filename,
    label: label || "Table export",
    type: "export",
    status: "completed",
    sizeBytes,
    tablesIncluded: tablesToExport.map(t => t.key),
    totalRecords,
    tableStats,
    checksum,
    notes: "Selected database tables only. File contents are stored separately.",
    createdBy: user.id,
    createdByName: user.fullName || user.email,
  });

  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Content-Length", sizeBytes);
  return res.send(json);
});

/* ── POST /api/admin/backup/import ───────────────────────────────────────── */

router.post(
  "/admin/backup/import",
  requireSuperAdmin as any,
  upload.single("file"),
  async (req, res) => {
    const user = (req as any)._backupUser;
    const dryRun = req.body.dryRun !== "false";
    if (!dryRun && !["upsert", "skip"].includes(req.body.mode))
      return res.status(400).json({error: "Choose a restore mode."});
    const mode: "upsert" | "skip" = req.body.mode === "skip" ? "skip" : "upsert";

    if (!req.file) {
      return res.status(400).json({ error: "No backup file provided" });
    }

    /* ── Parse ── */
    let backup: any;
    try {
      backup = JSON.parse(req.file.buffer.toString("utf8"));
    } catch {
      return res.status(400).json({ error: "Invalid file: not valid JSON" });
    }

    /* ── Validate structure ── */
    if (!backup?.meta || !backup.data || backup.meta.version !== BACKUP_FORMAT_VERSION || backup.meta.errors?.length) {
      return res.status(400).json({ error: "Incomplete or unsupported backup file" });
    }
    if (backup.meta.app !== APP_ID) {
      return res.status(400).json({
        error: `Invalid backup: this file is for app '${backup.meta.app}', expected '${APP_ID}'`,
      });
    }
    if (!Object.keys(backup.data).length)
      return res.status(400).json({error: "No tables selected."});
    const allowedTables = new Set(EXPORTABLE_TABLES.map(table => table.key));
    if (typeof backup.data !== "object" || Array.isArray(backup.data) || Object.entries(backup.data).some(([table, rows]) =>
      !allowedTables.has(table) || !Array.isArray(rows) || rows.some(row =>
        !row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).some(column => !/^[a-z_][a-z0-9_]*$/.test(column)),
      ),
    )) {
      return res.status(400).json({ error: "Backup contains unsupported tables or fields" });
    }

    /* ── Verify checksum ── */
    const checksumValid = backup.meta.checksum ? verifyChecksum(backup.data, backup.meta.checksum) : false;
    if (!checksumValid) {
      return res.status(400).json({
        error: "Backup integrity check failed: checksum mismatch. The file may be corrupted or tampered.",
      });
    }

    /* ── Dry run: return preview only ── */
    const tableSummary = Object.entries(backup.data as Record<string, unknown[]>).map(([name, rows]) => ({
      table: name,
      records: rows.length,
    }));
    const totalRecords = tableSummary.reduce((s, t) => s + t.records, 0);

    const columns = await pool.query<{table_name: string; column_name: string; data_type: string}>(
      "SELECT table_name,column_name,data_type FROM information_schema.columns WHERE table_schema='public' AND table_name=ANY($1::text[])",
      [Object.keys(backup.data)],
    );
    const types = new Map(columns.rows.map(col => [col.table_name + "." + col.column_name, col.data_type]));
    for (const {table} of tableSummary) {
      const rows: Record<string, unknown>[] = backup.data[table];
      const fields = Object.keys(rows[0] ?? {});
      const ids = new Set();
      if (!types.has(table+".id") || fields.some(key => !types.has(table+"."+key)) ||
          rows.some(row => {
            if (typeof row.id !== "string" || !row.id || ids.has(row.id) ||
                Object.keys(row).length !== fields.length || fields.some(key => !Object.hasOwn(row,key)) ||
                (table === "site_settings" && (typeof row.key !== "string" || isSensitiveSiteSettingKey(row.key)))) return true;
            ids.add(row.id);
            return false;
          })) return res.status(400).json({error: `Invalid or inconsistent records in ${table}.`});
    }
    if (dryRun) {
      return res.json({
        dryRun: true,
        valid: true,
        checksumValid,
        meta: backup.meta,
        tableSummary,
        totalRecords,
        message: "Dry run successful — no changes made",
      });
    }

    /* ── Full restore ── */
    const importedTables: string[] = [];
    const tableStats: Record<string, number> = {};

    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '3s'");
      // Keep all foreign keys and unique constraints active. Pause only the three
      // outbound notification triggers inside this transaction, never on a pooled session.
      const disabled: string[] = [];
      for (const [table, name] of [["bookings","package_notice_booking"], ["payments","package_notice_payment"], ["visa_applications","package_notice_visa"]]) {
        if (!backup.data[table]?.length) continue;
        const trigger = await client.query("SELECT tgenabled FROM pg_trigger WHERE tgrelid=$1::regclass AND tgname=$2", ["public."+table,name]);
        if (!trigger.rows.length || trigger.rows[0].tgenabled === "D") continue;
        if (trigger.rows[0].tgenabled !== "O") throw new Error("Unexpected trigger state");
        await client.query(`ALTER TABLE public."${table}" DISABLE TRIGGER "${name}"`);
        disabled.push(`ALTER TABLE public."${table}" ENABLE TRIGGER "${name}"`);
      }
      for (const {key: table} of EXPORTABLE_TABLES) {
          const rows = (backup.data[table] as Record<string, unknown>[]) || [];
          if (!rows.length) continue;
          if (table === "site_settings") {
            const existing = await client.query("SELECT id,key FROM site_settings WHERE id=ANY($1::text[]) FOR UPDATE", [rows.map(row=>row.id)]);
            const names = new Map(rows.map(row => [row.id, row.key]));
            if (existing.rows.some(row => row.key !== names.get(row.id))) throw new Error("Setting identity changed");
          }
          const cols = Object.keys(rows[0]);
          const BATCH_SIZE = Math.min(500, Math.floor(60000 / cols.length));
          const colsSql = cols.map(c => `"${c}"`).join(", ");
          const conflictCols = cols.filter(c => c !== "id");

          let totalInserted = 0;
          for (let i = 0; i < rows.length; i += BATCH_SIZE) {
            const batch = rows.slice(i, i + BATCH_SIZE);
            const valuesPlaceholders = batch
              .map((_, ri) => `(${cols.map((_, ci) => `$${ri * cols.length + ci + 1}`).join(", ")})`)
              .join(", ");
            const flatValues = batch.flatMap(row => cols.map(col => {
              const v = row[col];
              if (v === null || v === undefined) return null;
              const dataType = types.get(table+"."+col);
              if (dataType === "json" || dataType === "jsonb") {
                return JSON.stringify(v);
              }
              if (dataType === "ARRAY") {
                return Array.isArray(v) ? v : null;
              }
              if (typeof v === "object") {
                return JSON.stringify(v);
              }
              return v;
            }));

            let sql: string;
            if (mode === "upsert" && conflictCols.length > 0) {
              const updateSql = conflictCols.map(c => `"${c}" = EXCLUDED."${c}"`).join(", ");
              sql = `INSERT INTO public."${table}" (${colsSql}) VALUES ${valuesPlaceholders} ON CONFLICT (id) DO UPDATE SET ${updateSql}`;
            } else {
              sql = `INSERT INTO public."${table}" (${colsSql}) VALUES ${valuesPlaceholders} ON CONFLICT (id) DO NOTHING`;
            }

            const result = await client.query(sql, flatValues);
            totalInserted += result.rowCount ?? 0;
          }

          importedTables.push(table);
          tableStats[table] = totalInserted;
      }
      for (const enable of disabled) await client.query(enable);
      const count = Object.values(tableStats).reduce((s, n) => s + n, 0);
      await client.query(`INSERT INTO backup_history
        (id,filename,label,type,status,size_bytes,tables_included,total_records,table_stats,checksum,created_by,created_by_name)
        VALUES ($1,$2,$3,'import','completed',$4,$5,$6,$7,$8,$9,$10)`,
        [randomUUID(), req.file.originalname, backup.meta.label || "Restore", req.file.size,
          JSON.stringify(importedTables), count, JSON.stringify(tableStats), backup.meta.checksum, user.id, user.fullName || user.email]);
      await client.query("COMMIT");
    } catch {
      await client.query("ROLLBACK").catch(() => {});
      await client.query(`INSERT INTO backup_history (id,filename,type,status,created_by,notes)
        VALUES ($1,$2,'import','failed',$3,'Restore did not return success. Check the latest import before retrying.')`,
        [randomUUID(),req.file.originalname,user.id]).catch(() => {});
      return res.status(409).json({error:"Restore could not be confirmed. Check backup history and record dependencies before retrying."});
    } finally {
      client.release();
    }
    const totalRestored = Object.values(tableStats).reduce((s, c) => s + c, 0);
    return res.json({
      success: true,
      mode,
      tablesRestored: importedTables.length,
      totalRecords: totalRestored,
      tableStats,
      warnings: [],
      meta: backup.meta,
    });
  },
);

/* ── DELETE /api/admin/backup/history/:id ─────────────────────────────────── */

router.delete("/admin/backup/history/:id", requireSuperAdmin as any, async (req, res) => {
  await db.delete(backupHistoryTable).where(eq(backupHistoryTable.id, req.params.id));
  return res.json({ success: true });
});

export default router;
