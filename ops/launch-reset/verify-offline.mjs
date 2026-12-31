// Offline. Release no customer records or file names to the console.
import { open } from "./history.mjs";
import { createDecipheriv, createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";

function verify() {
  const dir = join(
    process.env.LOCALAPPDATA,
    "FlyRaudah",
    "PrivateHistory",
    "Launch-v1",
  );

  const keyfile = join(
    process.env.LOCALAPPDATA,
    "FlyRaudah",
    "Recovery",
    "launch-v1.dpapi",
  );
  const key = Buffer.from(open(fs.readFileSync(keyfile)).rows[0], "base64");
  const hash = (d) => createHash("sha256").update(d).digest("hex");
  function read(name) {
    const src = fs.readFileSync(join(dir, name));
    const cipher = createDecipheriv("aes-256-gcm", key, src.subarray(0, 12));
    cipher.setAAD(Buffer.from(name));
    cipher.setAuthTag(src.subarray(12, 28));
    return Buffer.concat([cipher.update(src.subarray(28)), cipher.final()]);
  }

  const unpack = (name) =>
    JSON.parse(
      gunzipSync(read(name), { maxOutputLength: 256 * 1024 * 1024 }).toString(),
    );
  const dbName = fs.readFileSync(join(dir, "latest.txt"), "utf8").trim();
  assert(/^database-\d{17}\.enc$/.test(dbName));
  const names = fs
    .readdirSync(dir)
    .filter((f) => /^objects-[a-f0-9]{16}\.enc$/.test(f));
  assert.equal(names.length, 1);
  const db = unpack(dbName),
    files = unpack(names[0]);
  assert.equal(Object.keys(db.data).length, 70);
  assert.equal(Object.keys(db.size).length, 70);
  for (const [t, rows] of Object.entries(db.data)) {
    assert.equal(JSON.parse(rows).length, db.size[t]);
    assert(/^[a-f0-9]{64}$/.test(db.sums[t]));
  }
  const seen = new Set();
  for (const f of files.rows) {
    assert(/^[a-f0-9]{64}\.file$/.test(f.name));
    assert(!seen.has(f.Key));
    seen.add(f.Key);
    const raw = read(f.name);
    const sep = raw.indexOf(10);
    assert(sep > 0);
    JSON.parse(raw.subarray(0, sep).toString());
    const body = raw.subarray(sep + 1);
    assert(body.length === f.Size && hash(body) === f.sha256);
  }
  assert(seen.size > 0);
  console.log(
    "Offline archive verified",
    db.stamp,
    Object.keys(db.data).length,
    "tables",
    seen.size,
    "files",
  );
}
try {
  verify();
} catch {
  console.error(
    "Archive check failed. Verify the Windows identity, protected key, manifest and archive files.",
  );
  process.exitCode = 1;
}
