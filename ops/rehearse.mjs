// This command can only apply SQL to its own disposable loopback cluster.
// --compare reads catalog metadata in a separate read-only transaction.
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  cp,
  writeFile,
  mkdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../", import.meta.url));
const api = createRequire(join(root, "artifacts/api-server/package.json"));
const db = createRequire(join(root, "lib/db/package.json"));
const { Client } = db("pg");
const { default: Postgres } = await import(
  pathToFileURL(api.resolve("embedded-postgres"))
);
const dir = await mkdtemp(join(tmpdir(), "flyraudah-rehearsal-"));
const port = await new Promise((resolve, reject) => {
  const server = createServer().on("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});
const password = randomUUID();
const local = {
  host: "127.0.0.1",
  port,
  user: "postgres",
  password,
  ssl: false,
};
const binaries = await import(
  new URL("./binary.js", pathToFileURL(api.resolve("embedded-postgres")))
);
const { postgres } = await binaries.default();
const pgctl = join(
  dirname(postgres),
  process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl",
);
let running;
function control(action, name) {
  const flags =
    action === "start"
      ? ["-l", join(dir, "pg.log"), "-o", `-p ${port} -h 127.0.0.1`]
      : ["-m", "fast"];
  execFileSync(
    pgctl,
    [action, "-D", join(dir, name), "-w", "-t", "30", ...flags],
    { timeout: 40000, stdio: "ignore" },
  );
  running = action === "start" ? name : null;
}
async function open(database, fn) {
  const c = new Client({ ...local, database });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}
const schema = async (c) => {
  const result = {};
  for (const [key, sql] of Object.entries({
    columns: `SELECT table_name||'.'||column_name AS k,udt_name AS v FROM information_schema.columns WHERE table_schema='public'`,
    indexes: `SELECT substring(indexdef FROM ' ON .*') AS k, CASE WHEN indexdef LIKE 'CREATE UNIQUE%' THEN 'unique' ELSE 'index' END AS v FROM pg_indexes WHERE schemaname='public'`,
    triggers: `SELECT tgname AS k,tgenabled::text || ':' || pg_get_triggerdef(t.oid) AS v FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace='public'::regnamespace AND NOT tgisinternal`,
    enums: `SELECT typname||'.'||enumlabel AS k, 'enum' AS v FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typnamespace='public'::regnamespace`,
  }))
    result[key] = Object.fromEntries(
      (await c.query(sql)).rows.map((r) => [r.k, r.v]),
    );
  return result;
};
const compare = (label, expected, actual) => {
  for (const k of Object.keys(expected)) {
    const missing = Object.keys(expected[k]).filter((x) => !(x in actual[k]));
    const differ = Object.keys(expected[k]).filter(
      (x) => x in actual[k] && actual[k][x] !== expected[k][x],
    );
    if (missing.length || differ.length) process.exitCode = 1;
    console.log(
      label,
      k,
      "missing",
      missing.length,
      missing.slice(0, 30).join(" "),
      "different",
      differ.length,
      differ.slice(0, 18).join(" "),
    );
  }
};
async function readCatalog() {
  const { DATABASE_URL } = api("dotenv").parse(
    await readFile(join(root, ".env")),
  );
  if (!DATABASE_URL) throw new Error("No configured database");
  const c = new Client({
    connectionString: DATABASE_URL,
    connectionTimeoutMillis: 12000,
  });
  await c.connect();
  try {
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await c.query("SET LOCAL statement_timeout = '10s'");
    return await schema(c);
  } finally {
    await c.end();
  }
}
try {
  const primary = new Postgres({
    databaseDir: join(dir, "primary"),
    port,
    user: "postgres",
    password,
    persistent: true,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    onLog: () => {},
    onError: () => {},
  });
  await primary.initialise();
  control("start", "primary");
  await open("postgres", async (c) => {
    await c.query("CREATE DATABASE clean");
    await c.query("CREATE DATABASE orm");
  });
  const orm = await open("orm", async (c) => {
    const ddl = execFileSync(
      process.execPath,
      [
        join(root, "lib/db/node_modules/drizzle-kit/bin.cjs"),
        "export",
        "--config=./drizzle.config.ts",
      ],
      {
        cwd: join(root, "lib/db"),
        encoding: "utf8",
        env: { ...process.env, DATABASE_URL: "postgresql://localhost/unused" },
      },
    );
    await c.query(ddl);
    return schema(c);
  });
  const clean = await open("clean", async (c) => {
    const sqlDir = join(root, "lib/db/drizzle");
    const files = (await readdir(sqlDir))
      .filter((f) => /^\d{4}_.+\.sql$/.test(f))
      .sort();
    assert.ok(files.length >= 36);
    for (const [i, file] of files.entries()) {
      assert.equal(Number(file.slice(0, 4)), i);
      try {
        if (i === 7)
          await c.query(
            await readFile(join(root, "ops/legacy-baseline.sql"), "utf8"),
          );
        await c.query(await readFile(join(sqlDir, file), "utf8"));
      } catch (e) {
        console.error(file, e.message);
        throw e;
      }
    }
    console.log(files.length, "ordered migrations loaded");
    return schema(c);
  });
  const reset = process.argv.includes("--accounts-only");
  if (reset) {
    await open("postgres", c => c.query("CREATE DATABASE candidate TEMPLATE clean"));
  }
  await open("clean", async c => c.query(
    await readFile(join(root, "ops/rehearsal-fixtures.sql"), "utf8"),
  ));
  if (reset) {
    const { rehearseAccounts } = await import("./launch-reset/rehearsal.mjs");
    await open("clean", source => open("candidate", target => rehearseAccounts(source, target)));
  }
  compare("ORM -> clean", orm, clean);
  if (process.argv.includes("--compare")) {
    const live = await readCatalog();
    compare("ORM -> configured", orm, live);
    compare("clean -> configured", clean, live);
    compare("configured -> clean", live, clean);
  }
  const verify = async (c) => {
    const result =
      await c.query(`SELECT p.clerk_user_id, w.balance, b.reference, y.amount, n.kind, g.permission
      FROM profiles p JOIN agents a ON a.user_id=p.id JOIN agent_wallets w ON w.agent_id=a.id
      JOIN bookings b ON b.agent_id=a.id JOIN payments y ON y.booking_id=b.id
      JOIN package_notices n ON n.booking_id=b.id AND n.kind='receipt'
      CROSS JOIN staff_permissions g WHERE g.user_id='staff' AND y.status='verified'`);
    assert.deepEqual(result.rows, [
      {
        clerk_user_id: "test-agent",
        balance: "75000.00",
        reference: "TEST-1",
        amount: "25000.00",
        kind: "receipt",
        permission: "bookings",
      },
    ]);
    assert.equal(
      (await c.query("SELECT count(*)::int AS n FROM profiles")).rows[0].n,
      3,
    );
    for (const name of ["payment", "booking", "visa"])
      assert.match(clean.triggers["package_notice_" + name], /^O:/);
  };
  await open("clean", verify);
  await open("clean", async (c) => {
    await c.query("BEGIN");
    await c.query("UPDATE agent_wallets SET balance=0");
    await c.query("ROLLBACK");
    await verify(c);
  });
  const sample = Buffer.from("synthetic private file " + randomUUID());
  const hash = (data) => createHash("sha256").update(data).digest("hex");
  await mkdir(join(dir, "files"));
  await writeFile(join(dir, "files", "sample"), sample);
  control("stop", "primary");
  const copy = async (from, to) =>
    cp(join(dir, from), join(dir, to), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
  await copy("primary", "backup");
  await copy("files", "archive");
  const start = Date.now();
  await copy("backup", "restored");
  await copy("archive", "recovered");
  assert.equal(
    hash(await readFile(join(dir, "recovered", "sample"))),
    hash(sample),
  );
  control("start", "restored");
  await open("clean", async (c) => {
    assert.equal(
      (await c.query("SHOW data_directory")).rows[0].data_directory
        .replaceAll("\\", "/")
        .endsWith("/restored"),
      true,
    );
    assert.deepEqual(await schema(c), clean);
    await verify(c);
  });
  console.log(
    "Restored synthetic PostgreSQL cluster and private local file, verified rollback and data in",
    Date.now() - start,
    "ms",
  );
} finally {
  if (running) control("stop", running);
  await rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 4,
    retryDelay: 500,
  });
}
