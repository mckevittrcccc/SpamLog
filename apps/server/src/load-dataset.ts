import type { SqlExecutor } from "./migrations.js";

/**
 * Inserts plain row objects table by table. Columns come from each row's keys,
 * so the domain record shapes are checked against the real schema.
 */
export async function insertRows(
  db: SqlExecutor,
  table: string,
  rows: readonly Record<string, unknown>[],
): Promise<void> {
  if (!/^[a-z_]+$/.test(table)) throw new Error(`bad table name ${table}`);
  for (const row of rows) {
    const cols = Object.keys(row);
    const values = cols.map((c) => {
      const v = row[c];
      return v !== null && typeof v === "object" ? JSON.stringify(v) : v;
    });
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(", ");
    await db.query(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders})`, values);
  }
}

export async function insertDataset(
  db: SqlExecutor,
  dataset: Record<string, readonly Record<string, unknown>[]>,
  order: readonly string[],
): Promise<void> {
  for (const table of order) await insertRows(db, table, dataset[table] ?? []);
}
