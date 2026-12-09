import { generateScenario, scenarioOfSize } from "@spamlog/synth";
import { storeBytes, type BlobDirs } from "./blobs.js";
import type { Queryable } from "./db.js";
import { insertRows } from "./load-dataset.js";
import type { SqlExecutor } from "./migrations.js";
import { purgeCall, purgeEntity } from "./purge.js";

// Synthetic calls for demonstrating the app, dated over the past week. A number
// the server already has is reused, since phone numbers are unique.

const DAY = 86_400_000;

type Row = Record<string, unknown> & { id: string };

/**
 * The scenario describes what happened to each file on the server; here the
 * files are really uploaded instead. Returns the dataset without those
 * descriptions, and stores the bytes as received so the worker processes them.
 * Files the scenario never uploaded stay awaiting upload.
 */
export async function uploadSyntheticFiles<D extends Record<string, readonly unknown[]>>(
  tx: Queryable,
  dirs: BlobDirs,
  dataset: D,
  files: ReadonlyMap<string, Uint8Array>,
): Promise<D> {
  const uploaded = new Set(((dataset.blobs ?? []) as { sha256: string }[]).map((b) => b.sha256));
  for (const sha of uploaded) {
    const bytes = files.get(sha);
    if (bytes) await storeBytes(tx, dirs, sha, bytes, "mock");
  }
  return {
    ...dataset,
    blobs: [],
    custody_events: ((dataset.custody_events ?? []) as { kind: string }[]).filter((c) => c.kind === "imported"),
  };
}

/** Inserts a synthetic dataset and remembers its calls and companies as mock. */
export async function insertMock(
  tx: Queryable,
  dirs: BlobDirs,
  generated: { dataset: Record<string, readonly Row[]>; files: ReadonlyMap<string, Uint8Array> },
): Promise<{ calls: number; entities: number }> {
  const exec = tx as unknown as SqlExecutor;
  const dataset = await uploadSyntheticFiles(tx, dirs, generated.dataset, generated.files);
  const numberIds = new Map<string, string>();
  for (const p of dataset.phone_numbers ?? []) {
    const existing = (await tx.query<{ id: string }>("SELECT id FROM phone_numbers WHERE e164 = $1", [p.e164])).rows[0];
    if (existing) numberIds.set(p.id, existing.id);
    else await insertRows(exec, "phone_numbers", [p]);
  }
  const mapNumber = (row: Row, key: string) => (typeof row[key] === "string" && numberIds.has(row[key] as string) ? { ...row, [key]: numberIds.get(row[key] as string) } : row);

  await insertRows(exec, "calls", dataset.calls ?? []);
  await insertRows(exec, "call_numbers", (dataset.call_numbers ?? []).map((r) => mapNumber(r, "phone_number_id")));
  await insertRows(exec, "entities", dataset.entities ?? []);
  await insertRows(exec, "entity_aliases", dataset.entity_aliases ?? []);
  await insertRows(exec, "evidence", dataset.evidence ?? []);
  await insertRows(exec, "evidence_links", dataset.evidence_links ?? []);
  await insertRows(exec, "custody_events", dataset.custody_events ?? []);
  await insertRows(exec, "observations", dataset.observations ?? []);
  await insertRows(exec, "assertions", (dataset.assertions ?? []).map((r) => mapNumber(r, "subject_phone_number_id")));
  await insertRows(exec, "assertion_support", dataset.assertion_support ?? []);

  for (const [type, rows] of [["calls", dataset.calls ?? []], ["entities", dataset.entities ?? []]] as const) {
    for (const r of rows) await tx.query("INSERT INTO mock_records (record_type, record_id) VALUES ($1, $2)", [type, r.id]);
  }
  return { calls: dataset.calls?.length ?? 0, entities: dataset.entities?.length ?? 0 };
}

/** `calls` synthetic calls over the week before now, with fresh IDs. */
export function mockDataset(calls: number, now = Date.now()) {
  const { dataset, files } = generateScenario({
    ...scenarioOfSize(calls),
    seed: now % 2_147_483_647,
    weekStartUtcMs: now - 7 * DAY,
  });
  return { dataset: dataset as unknown as Record<string, readonly Row[]>, files };
}

/** Deletes every mock call and company, with their history. */
export async function flushMock(tx: Queryable): Promise<{ calls: number; entities: number }> {
  const ids = async (type: string) =>
    (await tx.query<{ record_id: string }>("SELECT record_id FROM mock_records WHERE record_type = $1", [type])).rows.map((r) => r.record_id);
  const calls = await ids("calls");
  for (const id of calls) await purgeCall(tx, id);
  // Companies merged into another go first, so the one they point at can go too.
  const entities = (
    await tx.query<{ id: string }>("SELECT id FROM entities WHERE id = ANY($1) ORDER BY merged_into_id IS NULL", [await ids("entities")])
  ).rows.map((r) => r.id);
  for (const id of entities) {
    await tx.query("UPDATE entities SET merged_into_id = NULL WHERE merged_into_id = $1 AND NOT (id = ANY($2))", [id, entities]);
    await purgeEntity(tx, id);
  }
  await tx.query("DELETE FROM mock_records");
  return { calls: calls.length, entities: entities.length };
}
