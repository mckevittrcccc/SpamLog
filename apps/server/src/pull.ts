import type { z } from "zod";
import type { SyncPull } from "@spamlog/api";
import type { Db } from "./db.js";

type ChangeRow = { seq: string | number; record_type: string; record_id: string; op: "upsert" | "delete"; device_id: string | null };

const NUMBER_REFS = ["phone_number_id", "subject_phone_number_id"];

const json = (row: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]));

/** One page of the change log after `after`, without the device's own changes. */
export async function pullChanges(db: Db, deviceId: string, after: number, limit: number): Promise<z.infer<typeof SyncPull>> {
  const log = (
    await db.query<ChangeRow>("SELECT seq, record_type, record_id, op, device_id FROM changes WHERE seq > $1 ORDER BY seq LIMIT $2", [
      after,
      limit,
    ])
  ).rows;
  const theirs = log.filter((c) => c.device_id !== deviceId);

  // Current rows for the upserts, one query per table.
  const wanted = new Map<string, Set<string>>();
  for (const c of theirs) if (c.op === "upsert") (wanted.get(c.record_type) ?? wanted.set(c.record_type, new Set()).get(c.record_type)!).add(c.record_id);
  const rows = new Map<string, Record<string, unknown>>();
  for (const [table, ids] of wanted) {
    const r = await db.query<Record<string, unknown> & { id: string }>(`SELECT * FROM ${table} WHERE id = ANY($1)`, [[...ids]]);
    for (const row of r.rows) rows.set(`${table}:${row.id}`, json(row));
  }

  // Rows that point at a phone number also carry the number itself, so a device
  // that knows it under another ID can match it.
  const numberIds = new Set<string>();
  for (const row of rows.values()) for (const ref of NUMBER_REFS) if (typeof row[ref] === "string") numberIds.add(row[ref] as string);
  if (numberIds.size > 0) {
    const e164 = new Map(
      (await db.query<{ id: string; e164: string }>("SELECT id, e164 FROM phone_numbers WHERE id = ANY($1)", [[...numberIds]])).rows.map((r) => [r.id, r.e164]),
    );
    for (const row of rows.values()) {
      for (const ref of NUMBER_REFS) if (typeof row[ref] === "string") row[ref.replace(/_id$/, "_e164")] = e164.get(row[ref] as string) ?? null;
    }
  }

  return {
    changes: theirs.map((c) => ({
      seq: Number(c.seq),
      op: c.op,
      record_type: c.record_type as never,
      record_id: c.record_id,
      row: c.op === "upsert" ? (rows.get(`${c.record_type}:${c.record_id}`) ?? null) : null,
    })),
    cursor: log.length > 0 ? Number(log[log.length - 1]!.seq) : after,
    more: log.length === limit,
  };
}
