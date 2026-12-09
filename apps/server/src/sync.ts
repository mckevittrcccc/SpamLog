import type { z } from "zod";
import { SYNC_ROWS, type SyncOp, type SyncOpResult } from "@spamlog/api";
import type { Db, Queryable } from "./db.js";
import { problemBody } from "./errors.js";

// Applies one device op at a time, each in its own transaction, recording the
// op_id so a resend is recognized. Rows are validated with the same domain
// schemas the phone writes with.

type Op = z.infer<typeof SyncOp>;
type Result = z.infer<typeof SyncOpResult>;

type Rule = {
  schema: z.ZodType;
  /** Columns a normal update may change. */
  update?: readonly string[];
  /** Columns a device may relink while deleting history (needs purge). */
  relink?: readonly string[];
  /** Updates are checked against base_revision. */
  revisioned?: boolean;
};

const RULES: Record<Op["record_type"], Rule> = SYNC_ROWS;

class Reject extends Error {
  constructor(readonly result: Omit<Result, "op_id">) {
    super(result.problem?.detail ?? result.status);
  }
}

const rejected = (kind: "invalid_request" | "not_found" | "id_conflict" | "invalid_state", detail: string) =>
  new Reject({ status: "rejected", problem: problemBody(kind, detail) });

function toJsonRow(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]));
}

function dbValue(v: unknown) {
  return v !== null && typeof v === "object" ? JSON.stringify(v) : v;
}

function parse(rule: Rule, row: Record<string, unknown>): Record<string, unknown> {
  const r = rule.schema.safeParse(row);
  if (!r.success) {
    throw rejected("invalid_request", r.error.issues.map((i) => `${i.path.join(".") || "row"}: ${i.message}`).join("; "));
  }
  return r.data as Record<string, unknown>;
}

/** A device's phone number ID may stand for an existing number. */
async function canonicalNumber(tx: Queryable, id: string | null | undefined): Promise<string | null | undefined> {
  if (!id) return id;
  const alias = await tx.query<{ phone_number_id: string }>("SELECT phone_number_id FROM phone_number_aliases WHERE alias_id = $1", [id]);
  return alias.rows[0]?.phone_number_id ?? id;
}

async function currentRow(tx: Queryable, table: string, id: string) {
  return (await tx.query<Record<string, unknown>>(`SELECT * FROM ${table} WHERE id = $1`, [id])).rows[0];
}

async function insert(tx: Queryable, op: Op, rule: Rule) {
  const row = parse(rule, op.payload);
  if (row.id !== op.record_id) throw rejected("invalid_request", "payload.id must equal record_id");
  if (await currentRow(tx, op.record_type, op.record_id)) {
    throw rejected("id_conflict", `${op.record_type} ${op.record_id} already exists.`);
  }
  if (op.record_type === "phone_numbers") {
    const existing = (await tx.query<{ id: string }>("SELECT id FROM phone_numbers WHERE e164 = $1", [row.e164])).rows[0];
    if (existing) {
      await tx.query("INSERT INTO phone_number_aliases (alias_id, phone_number_id) VALUES ($1, $2)", [op.record_id, existing.id]);
      return;
    }
  }
  if ("phone_number_id" in row) row.phone_number_id = await canonicalNumber(tx, row.phone_number_id as string | null);
  if ("subject_phone_number_id" in row) row.subject_phone_number_id = await canonicalNumber(tx, row.subject_phone_number_id as string | null);
  const cols = Object.keys(row);
  await tx.query(
    `INSERT INTO ${op.record_type} (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
    cols.map((c) => dbValue(row[c])),
  );
}

async function update(tx: Queryable, op: Op, rule: Rule): Promise<Result["status"]> {
  const keys = Object.keys(op.payload);
  const relinking = keys.length > 0 && rule.relink !== undefined && keys.every((k) => rule.relink!.includes(k));
  if (!relinking && (keys.length === 0 || !keys.every((k) => rule.update?.includes(k)))) {
    throw rejected("invalid_request", `Updatable columns of ${op.record_type}: ${(rule.update ?? []).join(", ") || "none"}.`);
  }
  const id = op.record_type === "phone_numbers" ? ((await canonicalNumber(tx, op.record_id)) as string) : op.record_id;
  const current = await currentRow(tx, op.record_type, id);
  if (!current) throw rejected("not_found", `${op.record_type} ${op.record_id} does not exist.`);
  if (rule.revisioned && op.base_revision !== null && current.revision !== op.base_revision) {
    throw new Reject({
      status: "conflict",
      problem: problemBody("stale_revision", `Server is at revision ${current.revision}, change was made against ${op.base_revision}.`, {
        current: toJsonRow(current),
      }),
    });
  }
  const merged = parse(rule, { ...toJsonRow(current), ...op.payload });
  if (relinking) await tx.query("SET LOCAL spamlog.purge = 'on'");
  await tx.query(
    `UPDATE ${op.record_type} SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")} WHERE id = $1`,
    [id, ...keys.map((k) => dbValue(merged[k]))],
  );
  return "applied";
}

async function remove(tx: Queryable, op: Op) {
  await tx.query("SET LOCAL spamlog.purge = 'on'");
  if (op.record_type === "phone_numbers") {
    const alias = await tx.query("DELETE FROM phone_number_aliases WHERE alias_id = $1", [op.record_id]);
    if ((alias.affectedRows ?? 0) > 0) return;
  }
  await tx.query(`DELETE FROM ${op.record_type} WHERE id = $1`, [op.record_id]);
}

const PG_REJECTIONS: Record<string, string> = {
  "23503": "It refers to a record the server doesn't have, or other records still refer to it.",
  "23505": "It duplicates a unique value.",
  "23514": "It breaks a rule on the record.",
  "22P02": "A value has the wrong format.",
};

export async function applyOp(db: Db, deviceId: string, op: Op): Promise<Result> {
  const seen = await db.query("SELECT 1 FROM sync_ops WHERE op_id = $1", [op.op_id]);
  if (seen.rows.length > 0) return { op_id: op.op_id, status: "duplicate" };
  const rule = RULES[op.record_type];
  try {
    await db.transaction(async (tx) => {
      // Marks the change log rows as this device's, so pulls don't echo them back.
      await tx.query("SELECT set_config('spamlog.device', $1, true)", [deviceId]);
      if (op.op === "insert") await insert(tx, op, rule);
      else if (op.op === "update") await update(tx, op, rule);
      else await remove(tx, op);
      await tx.query(
        "INSERT INTO sync_ops (op_id, device_id, op, record_type, record_id) VALUES ($1, $2, $3, $4, $5)",
        [op.op_id, deviceId, op.op, op.record_type, op.record_id],
      );
    });
    return { op_id: op.op_id, status: "applied" };
  } catch (err) {
    if (err instanceof Reject) return { op_id: op.op_id, ...err.result };
    const code = (err as { code?: string }).code;
    if (code && PG_REJECTIONS[code]) {
      return { op_id: op.op_id, status: "rejected", problem: problemBody("invalid_state", `${PG_REJECTIONS[code]} (${(err as Error).message})`) };
    }
    throw err;
  }
}
