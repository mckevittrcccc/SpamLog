import type { Db } from "../db";

// Applies changes pulled from the server (made on the web, over the API, or by
// another device). They're written directly, never queued back. A record with
// local changes still waiting to be sent keeps the phone's version; the server
// decides when those arrive.

export type PulledChange = {
  seq: number;
  op: "upsert" | "delete";
  record_type: string;
  record_id: string;
  row: Record<string, unknown> | null;
};

const TABLES = new Set([
  "calls",
  "phone_numbers",
  "call_numbers",
  "entities",
  "entity_aliases",
  "observations",
  "assertions",
  "assertion_support",
  "evidence",
  "evidence_links",
  "custody_events",
  "dnc_registrations",
]);
const NUMBER_REFS = ["phone_number_id", "subject_phone_number_id"];
const CHAINED = new Set(["observations", "assertions"]);

const columnCache = new Map<string, Set<string>>();
async function localColumns(t: Db, table: string): Promise<Set<string>> {
  let cols = columnCache.get(table);
  if (!cols) {
    cols = new Set((await t.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`)).map((c) => c.name));
    columnCache.set(table, cols);
  }
  return cols;
}

function sqlValue(v: unknown): string | number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "object") return JSON.stringify(v);
  return v as string | number;
}

async function hasLocalChanges(t: Db, change: PulledChange): Promise<boolean> {
  const r = await t.getFirstAsync<{ n: number }>(
    "SELECT count(*) AS n FROM outbox WHERE record_type = ? AND record_id = ? AND state <> 'sent'",
    change.record_type,
    change.record_id,
  );
  return (r?.n ?? 0) > 0;
}

/** The phone's ID for a number the server calls `id`, matching by the number itself if needed. */
async function mapNumber(t: Db, id: unknown, e164: unknown): Promise<unknown> {
  if (typeof id !== "string") return id;
  const alias = await t.getFirstAsync<{ local_id: string }>("SELECT local_id FROM local_number_aliases WHERE server_id = ?", id);
  if (alias) return alias.local_id;
  if (await t.getFirstAsync("SELECT 1 FROM phone_numbers WHERE id = ?", id)) return id;
  if (typeof e164 !== "string") return id;
  const same = await t.getFirstAsync<{ id: string }>("SELECT id FROM phone_numbers WHERE e164 = ?", e164);
  if (same) {
    await t.runAsync("INSERT OR REPLACE INTO local_number_aliases (server_id, local_id) VALUES (?, ?)", id, same.id);
    return same.id;
  }
  await t.runAsync("INSERT INTO phone_numbers (id, e164, created_at) VALUES (?, ?, ?)", id, e164, new Date().toISOString());
  return id;
}

async function upsert(t: Db, table: string, row: Record<string, unknown>) {
  if (table === "phone_numbers") {
    const same = await t.getFirstAsync<{ id: string }>("SELECT id FROM phone_numbers WHERE e164 = ? AND id <> ?", row.e164 as string, row.id as string);
    if (same) {
      await t.runAsync("INSERT OR REPLACE INTO local_number_aliases (server_id, local_id) VALUES (?, ?)", row.id as string, same.id);
      return;
    }
  }
  for (const ref of NUMBER_REFS) if (ref in row) row[ref] = await mapNumber(t, row[ref], row[ref.replace(/_id$/, "_e164")]);
  if (CHAINED.has(table) && row.supersedes_id) {
    // The server may relink a correction before deleting the row it skipped.
    await t.runAsync(`UPDATE ${table} SET supersedes_id = NULL WHERE supersedes_id = ? AND id <> ?`, row.supersedes_id as string, row.id as string);
  }
  const cols = await localColumns(t, table);
  const keys = Object.keys(row).filter((k) => cols.has(k));
  const exists = await t.getFirstAsync(`SELECT 1 FROM ${table} WHERE id = ?`, row.id as string);
  if (exists) {
    const set = keys.filter((k) => k !== "id");
    if (set.length === 0) return;
    await t.runAsync(`UPDATE ${table} SET ${set.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...set.map((k) => sqlValue(row[k])), row.id as string);
  } else {
    // A file recorded elsewhere has no copy on this phone; its bytes live on the server.
    const local = table === "evidence" ? { local_state: "uploaded", local_path: null } : {};
    const all = [...keys, ...Object.keys(local)];
    const values = [...keys.map((k) => sqlValue(row[k])), ...Object.values(local)];
    await t.runAsync(`INSERT INTO ${table} (${all.join(", ")}) VALUES (${all.map(() => "?").join(", ")})`, ...values);
  }
}

/**
 * Applies one page of changes in a transaction. Returns how many were applied
 * and skipped, and the first skipped change's seq so it can be offered again.
 */
export async function applyPulled(
  db: Db,
  changes: PulledChange[],
): Promise<{ applied: number; skipped: number; firstSkipped: number | null }> {
  let applied = 0;
  let skipped = 0;
  let firstSkipped: number | null = null;
  await db.withExclusiveTransactionAsync(async (txn) => {
    const t = txn as unknown as Db;
    await t.runAsync("INSERT OR IGNORE INTO purge_guard (id) VALUES (1)");
    for (const change of changes) {
      if (!TABLES.has(change.record_type) || (change.op === "upsert" && change.row === null)) continue;
      if (await hasLocalChanges(t, change)) {
        skipped += 1;
        firstSkipped ??= change.seq;
        continue;
      }
      try {
        await t.execAsync("SAVEPOINT pulled");
        if (change.op === "delete") {
          await t.runAsync(`DELETE FROM ${change.record_type} WHERE id = ?`, change.record_id);
          await t.runAsync("DELETE FROM mock_records WHERE record_type = ? AND record_id = ?", change.record_type, change.record_id);
        } else {
          await upsert(t, change.record_type, { ...change.row! });
        }
        await t.execAsync("RELEASE pulled");
        applied += 1;
      } catch {
        // Usually a record that local-only rows still refer to. Keep the phone's version.
        await t.execAsync("ROLLBACK TO pulled; RELEASE pulled");
        skipped += 1;
        firstSkipped ??= change.seq;
      }
    }
    await t.runAsync("DELETE FROM purge_guard");
  });
  return { applied, skipped, firstSkipped };
}
