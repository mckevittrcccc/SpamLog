import type { Queryable } from "./db.js";
import { ApiError } from "./errors.js";

// Deleting records the API otherwise never changes. Runs inside the caller's
// transaction with spamlog.purge on, which lets the immutability triggers allow
// it. History rows that correct a deleted row are relinked to the row before
// it, so a correction chain is shortened, never broken.

async function purging(tx: Queryable) {
  await tx.query("SET LOCAL spamlog.purge = 'on'");
}

const ids = async (tx: Queryable, sql: string, params: unknown[]) =>
  (await tx.query<{ id: string }>(sql, params)).rows.map((r) => r.id);

/** Deletes rows of a supersedes chain table, relinking survivors past them. */
async function purgeChain(tx: Queryable, table: "observations" | "assertions", doomed: string[]) {
  if (doomed.length === 0) return;
  const gone = new Set(doomed);
  const pred = new Map(
    (await tx.query<{ id: string; supersedes_id: string | null }>(`SELECT id, supersedes_id FROM ${table} WHERE id = ANY($1)`, [doomed])).rows.map(
      (r) => [r.id, r.supersedes_id],
    ),
  );
  const survivors = (
    await tx.query<{ id: string; supersedes_id: string }>(
      `SELECT id, supersedes_id FROM ${table} WHERE supersedes_id = ANY($1) AND NOT (id = ANY($1))`,
      [doomed],
    )
  ).rows;
  await tx.query(`UPDATE ${table} SET supersedes_id = NULL WHERE id = ANY($1)`, [doomed]);
  for (const s of survivors) {
    let target: string | null = s.supersedes_id;
    while (target !== null && gone.has(target)) target = pred.get(target) ?? null;
    await tx.query(`UPDATE ${table} SET supersedes_id = $2 WHERE id = $1`, [s.id, target]);
  }
  const column = table === "observations" ? "observation_id" : "assertion_id";
  await tx.query(`DELETE FROM assertion_support WHERE ${column} = ANY($1)`, [doomed]);
  await tx.query(`DELETE FROM ${table} WHERE id = ANY($1)`, [doomed]);
  await tx.query("DELETE FROM create_receipts WHERE record_type = $1 AND record_id = ANY($2)", [table, doomed]);
}

async function purgeEvidence(tx: Queryable, doomed: string[]) {
  if (doomed.length === 0) return;
  await purgeChain(tx, "observations", await ids(tx, "SELECT id FROM observations WHERE evidence_id = ANY($1)", [doomed]));
  for (const table of ["custody_events", "evidence_links", "assertion_support"]) {
    await tx.query(`DELETE FROM ${table} WHERE evidence_id = ANY($1)`, [doomed]);
  }
  await tx.query("DELETE FROM evidence WHERE id = ANY($1)", [doomed]);
}

/** A call with its numbers, history, and files no other record links to. */
export async function purgeCall(tx: Queryable, callId: string) {
  await purging(tx);
  await purgeChain(tx, "observations", await ids(tx, "SELECT id FROM observations WHERE call_id = $1", [callId]));
  await purgeChain(tx, "assertions", await ids(tx, "SELECT id FROM assertions WHERE subject_call_id = $1", [callId]));
  const onlyHere = await ids(
    tx,
    `SELECT l.evidence_id AS id FROM evidence_links l
      WHERE l.call_id = $1
        AND NOT EXISTS (SELECT 1 FROM evidence_links o WHERE o.evidence_id = l.evidence_id AND o.call_id <> $1)`,
    [callId],
  );
  await tx.query("DELETE FROM evidence_links WHERE call_id = $1", [callId]);
  await purgeEvidence(tx, onlyHere);
  const numbers = await ids(tx, "SELECT phone_number_id AS id FROM call_numbers WHERE call_id = $1 AND phone_number_id IS NOT NULL", [callId]);
  await tx.query("DELETE FROM call_numbers WHERE call_id = $1", [callId]);
  await tx.query("DELETE FROM calls WHERE id = $1", [callId]);
  await tx.query("DELETE FROM create_receipts WHERE record_type = 'calls' AND record_id = $1", [callId]);
  // Numbers nothing else refers to any more.
  await tx.query(
    `DELETE FROM phone_numbers p WHERE p.id = ANY($1)
        AND NOT EXISTS (SELECT 1 FROM call_numbers c WHERE c.phone_number_id = p.id)
        AND NOT EXISTS (SELECT 1 FROM assertions a WHERE a.subject_phone_number_id = p.id)`,
    [numbers],
  );
}

/** A company with its aliases and every assertion naming it. */
export async function purgeEntity(tx: Queryable, entityId: string) {
  const merged = await tx.query("SELECT 1 FROM entities WHERE merged_into_id = $1", [entityId]);
  if (merged.rows.length > 0) {
    throw new ApiError("invalid_state", "Other companies are merged into this one. Unmerge them first.");
  }
  await purging(tx);
  await purgeChain(
    tx,
    "assertions",
    await ids(tx, "SELECT id FROM assertions WHERE object_entity_id = $1 OR subject_entity_id = $1", [entityId]),
  );
  await tx.query("DELETE FROM entity_aliases WHERE entity_id = $1", [entityId]);
  await tx.query("DELETE FROM entities WHERE id = $1", [entityId]);
  await tx.query("DELETE FROM create_receipts WHERE record_type = 'entities' AND record_id = $1", [entityId]);
}
