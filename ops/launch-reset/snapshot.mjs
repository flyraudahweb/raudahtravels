// No write path. Both the synthetic rehearsal and the operator tool use this snapshot.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

const inventory = new URL(
  "../../docs/launch-cleanup/table-scope.csv",
  import.meta.url,
);
const normalize = (value) => value.trim().toUpperCase();
const tag = (key, ref) =>
  createHmac("sha256", key).update(normalize(ref)).digest("hex");

export function lookup(snapshot, input) {
  const query = input.trim();
  if (!query) throw new Error("Missing query");
  if (query.startsWith("package ")) {
    const term = normalize(query.slice(8));
    if (term.length < 3)
      throw new Error("Enter at least three package characters");
    return snapshot.rows.filter(
      (r) => r.package && normalize(r.package).includes(term),
    );
  }
  if (query.startsWith("date ")) {
    const [from, to = from, extra] = query.slice(5).trim().split(/\s+/);
    if (
      extra ||
      from > to ||
      ![from, to].every(
        (d) =>
          /^\d{4}-\d{2}-\d{2}$/.test(d) &&
          Number.isFinite(Date.parse(d)) &&
          new Date(d).toISOString().slice(0, 10) === d,
      )
    )
      throw new Error("Invalid date range");
    return snapshot.rows.filter((r) => r.date >= from && r.date <= to);
  }
  const id = tag(snapshot.key, query);
  return snapshot.rows.filter((r) => r.tags.includes(id));
}

export function display({ tags, ...safe }) {
  return safe;
}

export async function snapshot(client) {
  const query = async (sql) => (await client.query(sql)).rows;
  const tables = (await readFile(inventory, "utf8"))
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.split(",")[0])
    .sort();
  if (
    tables.length !== 70 ||
    new Set(tables).size !== tables.length ||
    tables.some((n) => !/^[a-z_][a-z0-9_]*$/.test(n))
  )
    throw new Error("Invalid inventory");
  await query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await query("SET LOCAL search_path=pg_catalog,public");
    await query("SET LOCAL statement_timeout='15s'");
    await query("SET LOCAL idle_in_transaction_session_timeout='30s'");
    await query("SET LOCAL row_security=off");
    await query("SET LOCAL TIME ZONE 'Africa/Lagos'");
    const [{ stamp, readonly }] = await query(
      "SELECT now() as stamp, current_setting('transaction_read_only') as readonly",
    );
    if (readonly !== "on") throw new Error("Requires read-only snapshot");
    const catalog = await query(
      "SELECT tablename FROM pg_tables WHERE schemaname='public'",
    );
    if (
      catalog
        .map((t) => t.tablename)
        .sort()
        .join() !== tables.join()
    )
      throw new Error("Unexpected table inventory");
    const counts = Object.fromEntries(
      (
        await query(
          tables
            .map(
              (n) =>
                "SELECT '" +
                n +
                "' AS name, count(*)::int AS n FROM public." +
                n,
            )
            .join(" UNION ALL "),
        )
      ).map((r) => [r.name, r.n]),
    );
    const accounts = await query(
      "SELECT role,account_status,count(*)::int AS n FROM profiles GROUP BY 1,2 ORDER BY 1,2",
    );
    const fingerprints = {};
    for (const table of [
      "profiles",
      "agents",
      "staff_permissions",
      "staff_support_specialties",
      "ai_channel_links",
      "ehajj_grants",
      "document_department_members",
    ]) {
      const hashes = await query(
        "SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS h FROM public." +
          table +
          " t ORDER BY 1",
      );
      fingerprints[table] = createHash("sha256")
        .update(hashes.map((r) => r.h).join(""))
        .digest("hex");
    }
    const finance = {
      wallets: (
        await query(
          "SELECT count(*)::int AS nonzero,coalesce(sum(balance),0)::text AS ngn FROM agent_wallets WHERE balance<>0",
        )
      )[0],
      commissions: await query(
        "SELECT booking_type,status,count(*)::int AS n, sum(commission_amount-amount_paid)::text AS raw_difference FROM commission_records GROUP BY 1,2",
      ),
      payments: await query(
        "SELECT method,status,checkout_mode,count(*)::int AS n,sum(amount)::text AS ngn FROM payments GROUP BY 1,2,3",
      ),
      settlements: await query(
        "SELECT mode,kind,count(*)::int AS n,sum(amount_kobo)::text AS kobo FROM paystack_settlements GROUP BY 1,2",
      ),
      ota: await query(
        "SELECT mode,kind,status,count(*)::int AS n FROM ota_bookings GROUP BY 1,2,3",
      ),
      approvals: (
        await query(
          "SELECT count(*)::int AS n FROM wallet_approvals WHERE spent_at IS NULL AND revoked_at IS NULL AND expires_at>now()",
        )
      )[0].n,
    };
    const key = randomBytes(32).toString("hex");
    // Project minimal historical data in SQL. Never select document URLs, contacts, gateway keys or passport numbers.
    const records = await query(`
      SELECT 'booking' AS kind, array[b.reference] AS refs, b.created_at::date::text AS date,
        p.name AS package, b.status::text, b.total_price::text AS amount, p.currency,
        left(trim(b.full_name),1) AS initial, b.is_archived AS archived,
        EXISTS(SELECT 1 FROM documents d WHERE d.booking_id=b.id) AS has_document_record
      FROM bookings b JOIN packages p ON p.id=b.package_id
      UNION ALL
      SELECT 'payment',array[y.reference,y.paystack_reference,b.reference], y.created_at::date::text,
        p.name,y.status::text,y.amount::text,'NGN',left(trim(b.full_name),1),y.is_archived,NULL
      FROM payments y JOIN bookings b ON b.id=y.booking_id JOIN packages p ON p.id=b.package_id
      UNION ALL
      SELECT kind,array[reference,payment_reference,paid_payment_reference] ||
        ARRAY(SELECT jsonb_array_elements_text(previous_payment_references)),
        created_at::date::text,NULL,status,(amount_kobo::numeric/100)::numeric(20,2)::text,'NGN',NULL,false,NULL
      FROM ota_bookings
      UNION ALL
      SELECT 'legacy flight',array[paystack_reference],created_at::date::text,NULL,booking_status,total_amount_ngn,
        'NGN',left(trim(passenger_name),1),false,NULL FROM flight_bookings
      UNION ALL
      SELECT 'legacy hotel',array[paystack_reference],created_at::date::text,NULL,booking_status,total_amount_ngn,
        'NGN',left(trim(guest_name),1),false,NULL FROM hotel_bookings
      UNION ALL
      SELECT 'package',ARRAY[]::text[],departure_date,name,status::text,price::text,currency,NULL,status='archived',NULL FROM packages
    `);
    const expected = [
      "bookings",
      "payments",
      "ota_bookings",
      "flight_bookings",
      "hotel_bookings",
      "packages",
    ].reduce((n, t) => n + counts[t], 0);
    if (records.length !== expected) throw new Error("Index count mismatch");
    const rows = records.map(({ refs, initial, ...rest }) => {
      const ids = refs.filter((v) => v?.trim());
      return {
        ...rest,
        traveller: initial ? initial + "***" : null,
        reference: ids[0]?.length > 7 ? "***" + ids[0].slice(-4) : null,
        tags: [...new Set(ids.map((v) => tag(key, v)))],
      };
    });
    return {
      format: 1,
      stamp: stamp.toISOString(),
      counts,
      accounts,
      fingerprints,
      finance,
      key,
      rows,
    };
  } finally {
    await query("ROLLBACK");
  }
}
