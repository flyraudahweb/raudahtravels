import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

// Enable SSL for hosted PostgreSQL providers (Neon, Supabase, etc.)
const connectionString = process.env.DATABASE_URL;
const useSSL = connectionString.includes("neon.tech") || 
               connectionString.includes("supabase.co") ||
               connectionString.includes("sslmode=require");

const parsedPoolMax = Number.parseInt(process.env.PG_POOL_MAX ?? "", 10);
const poolMax = Number.isFinite(parsedPoolMax)
  ? Math.min(Math.max(parsedPoolMax, 5), 30)
  : 15;

export const pool = new Pool({ 
  connectionString,
  ssl: useSSL ? { rejectUnauthorized: false } : undefined,
  // Neon serverless: generous timeouts for cold starts, bounded configurable pool size
  connectionTimeoutMillis: 30000,  // 30s to allow Neon cold-start wake-up
  idleTimeoutMillis: 20000,        // Release idle connections after 20s
  max: poolMax,
  keepAlive: true,                 // Prevent OS from killing idle TCP sockets
});

pool.on("error", (err) => {
  console.error("Unexpected idle PostgreSQL client error:", err?.message ?? err);
});

export const db = drizzle(pool, { schema });

export * from "./schema";
