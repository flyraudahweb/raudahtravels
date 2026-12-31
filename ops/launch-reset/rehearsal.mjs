import assert from "node:assert/strict";
import { snapshot, lookup, display } from "./snapshot.mjs";

// Private harness for ops/rehearse.mjs. Both databases are generated locally from migrations.
// No credentials, database names or table names are accepted from the command line.
export async function rehearseAccounts(source, target) {
  for (const [c, name] of [
    [source, "clean"],
    [target, "candidate"],
  ]) {
    const {
      rows: [r],
    } = await c.query(
      "SELECT current_database() AS db, host(inet_server_addr()) AS host, current_setting('data_directory') AS dir",
    );
    assert.equal(r.host, "127.0.0.1");
    assert.equal(r.db, name);
    assert.match(
      r.dir.replaceAll("\\", "/"),
      /\/flyraudah-rehearsal-[^/]+\/primary$/,
    );
  }
  const before = await snapshot(source);
  const initial = await snapshot(target);
  assert.equal(before.counts.profiles, 3);
  assert.equal(before.finance.wallets.ngn, "75000.00");
  assert.equal(initial.counts.profiles, 0);
  const old = lookup(before, "test-1");
  assert.equal(old.length, 2);
  assert.deepEqual(old.map((x) => x.kind).sort(), ["booking", "payment"]);
  assert.equal(lookup(before, "package Umrah").length, 3);
  assert.equal(
    lookup(before, "date 2027-01-01").some((x) => x.kind === "package"),
    true,
  );
  assert.equal(lookup(before, "test-").length, 0);
  assert.throws(() => lookup(before, "date 2027-02-31"));
  assert.doesNotMatch(
    JSON.stringify(old.map(display)),
    /TEST-1|tags|test-user|example.invalid/,
  );

  // Copy account rows exclusively between our synthetic DBs. No live reset command exists.
  await target.query("BEGIN");
  try {
    for (const table of [
      "profiles",
      "agents",
      "staff_permissions",
      "staff_support_specialties",
      "ai_channel_links",
      "ehajj_grants",
      "document_department_members",
    ]) {
      const {
        rows: [{ data }],
      } = await source.query(
        "SELECT coalesce(json_agg(t),'[]')::text AS data FROM " + table + " t",
      );
      await target.query(
        "INSERT INTO " +
          table +
          " SELECT * FROM json_populate_recordset(NULL::" +
          table +
          ",$1::json)",
        [data],
      );
    }
    await target.query(
      "INSERT INTO agent_wallets(id,agent_id,balance) SELECT gen_random_uuid(),id,0 FROM agents",
    );
    await target.query("COMMIT");
  } catch (e) {
    await target.query("ROLLBACK");
    throw e;
  }
  const after = await snapshot(target);
  assert.deepEqual(before.fingerprints, after.fingerprints);
  assert.equal(after.finance.wallets.nonzero, 0);
  assert.equal(after.counts.agent_wallets, after.counts.agents);
  assert.equal(after.rows.length, 0);
  for (const [table, n] of Object.entries(after.counts)) {
    if (!(table in before.fingerprints) && table !== "agent_wallets")
      assert.equal(n, initial.counts[table], table);
  }
  assert.deepEqual((await snapshot(source)).counts, before.counts);
  console.log(
    "Accounts-only rehearsal passed. Source preserved, account fingerprints matched, candidate business history empty.",
  );
}
