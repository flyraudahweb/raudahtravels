// Offline operator utility. Search and verification never load database configuration.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readFile,
  mkdir,
  writeFile,
  readdir,
  appendFile,
} from "node:fs/promises";
import { parseEnv } from "node:util";
import { createInterface } from "node:readline/promises";
import { gzipSync, gunzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { snapshot, lookup, display } from "./snapshot.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const prefix = "FlyRaudah-index-";
const valid = /^FlyRaudah-index-\d{17}-[a-f0-9-]{36}\.dpapi$/;
const help =
  "node ops/launch-reset/history.mjs capture | list | verify [file] | search [file] | compare file file";

function protect(input, decrypt = false) {
  if (process.platform !== "win32") throw new Error("Windows profile required");
  const code = `$ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.Security
    $data=[Convert]::FromBase64String([Console]::In.ReadToEnd())
    $result=[Security.Cryptography.ProtectedData]::${decrypt ? "Unprotect" : "Protect"}($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Console]::Out.Write([Convert]::ToBase64String($result))`;
  const exe = join(
    process.env.SystemRoot,
    "System32/WindowsPowerShell/v1.0/powershell.exe",
  );
  return Buffer.from(
    execFileSync(exe, ["-NoProfile", "-NonInteractive", "-Command", code], {
      input: input.toString("base64"),
      encoding: "ascii",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }),
    "base64",
  );
}

export function seal(value) {
  return protect(gzipSync(JSON.stringify(value)));
}
export function open(bytes) {
  const value = JSON.parse(
    gunzipSync(protect(bytes, true), {
      maxOutputLength: 128 * 1024 * 1024,
    }).toString(),
  );
  if (value.format !== 1 || !Array.isArray(value.rows))
    throw new Error("Unknown index");
  return value;
}

async function capture() {
  const { Client } = createRequire(join(root, "lib/db/package.json"))("pg");
  const url = new URL(
    parseEnv(await readFile(join(root, ".env"), "utf8")).DATABASE_URL,
  );
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.hostname.endsWith(".neon.tech")
  )
    throw new Error("Expected Neon");
  url.searchParams.set("sslmode", "verify-full");
  const client = new Client({
    connectionString: url.href,
    connectionTimeoutMillis: 12000,
    application_name: "flyraudah-archive-preview",
    options: "-c default_transaction_read_only=on",
  });
  await client.connect();
  try {
    return await snapshot(client);
  } finally {
    await client.end();
  }
}

async function main([cmd, file, other, ...rest]) {
  if (
    !["capture", "list", "verify", "compare", "search"].includes(cmd) ||
    rest.length ||
    (cmd === "compare" ? !other : !!other) ||
    (file && ["capture", "list"].includes(cmd))
  ) {
    console.error(help);
    process.exitCode = 2;
    return;
  }
  if (process.platform !== "win32")
    throw new Error("Requires Windows user protection");
  const dir = join(process.env.LOCALAPPDATA, "FlyRaudah", "PrivateHistory");
  const pathFor = (name) => {
    if (!valid.test(name)) throw new Error("Invalid snapshot name");
    return join(dir, name);
  };
  if (cmd === "capture") {
    const data = await capture();
    const name =
      prefix + data.stamp.replace(/\D/g, "") + "-" + randomUUID() + ".dpapi";
    await mkdir(dir, { recursive: true });
    const path = pathFor(name);
    await writeFile(path, seal(data), { flag: "wx" });
    if (JSON.stringify(open(await readFile(path))) !== JSON.stringify(data))
      throw new Error("Readback failed");
    console.log(
      "Encrypted historical lookup verified",
      path,
      data.rows.length,
      "rows",
    );
    return;
  }
  const names = (await readdir(dir))
    .filter((n) => valid.test(n))
    .sort()
    .reverse();
  if (cmd === "list") {
    console.log(names.join("\n"));
    return;
  }
  const name = file ?? names[0];
  const audit = async (event) =>
    appendFile(
      join(dir, "access.jsonl"),
      JSON.stringify({
        time: new Date().toISOString(),
        name,
        cmd,
        ...event,
      }) + "\n",
    );
  const data = open(await readFile(pathFor(name)));
  await audit({ event: "open" });
  console.log(
    "Private historical preview only. No live verification. Snapshot",
    data.stamp,
  );
  if (cmd === "verify") {
    console.log(
      JSON.stringify(
        {
          accounts: data.accounts,
          counts: data.counts,
          finance: data.finance,
          indexed: data.rows.length,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (cmd === "compare") {
    const next = open(await readFile(pathFor(other)));
    const changed = Object.keys(data.fingerprints).filter(
      (k) => data.fingerprints[k] !== next.fingerprints[k],
    );
    await audit({ event: "comparison", other });
    console.log("Changed account tables", changed);
    if (changed.length) process.exitCode = 1;
    return;
  }
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    historySize: 0,
  });
  try {
    console.log(
      "Use an exact booking/payment reference, package NAME, or date YYYY-MM-DD [YYYY-MM-DD]. Blank exits.",
    );
    for (;;) {
      const input = (await rl.question("Search > ")).trim();
      if (!input) break;
      let hits;
      try {
        hits = lookup(data, input);
      } catch {
        console.log("Check the search format.");
        continue;
      }
      await audit({ event: "lookup", matches: hits.length });
      console.log(
        hits.length,
        "matches. Showing up to 50. Dates are in Lagos time.",
      );
      for (const r of hits.slice(0, 50))
        console.log(JSON.stringify(display(r)));
    }
  } finally {
    rl.close();
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(
      "Archive preview failed. Check the Windows account, scope, file and connection.",
      e.code ?? e.name,
    );
    process.exitCode = 1;
  });
}
