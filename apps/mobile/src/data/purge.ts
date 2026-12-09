import { Directory, File, Paths } from "expo-file-system";
import { newId, type Assertion } from "@spamlog/domain";
import { openDb, type Db } from "../db";
import { tx } from "./repo";

// User-initiated deletes. History rows are normally immutable; these run with
// purge_guard set so the triggers let them through, all inside one transaction.
// A record that never left the phone simply disappears, including its queued
// ops. One that was already sent gets a delete queued for the server.

type Purge = { t: Db; files: Set<string> };

async function outboxInsertState(t: Db, table: string, id: string): Promise<string | null> {
  const row = await t.getFirstAsync<{ state: string }>(
    "SELECT state FROM outbox WHERE record_type = ? AND record_id = ? AND op = 'insert' ORDER BY seq LIMIT 1",
    table,
    id,
  );
  return row?.state ?? null;
}

async function forget(t: Db, table: string, id: string) {
  const state = await outboxInsertState(t, table, id);
  await t.runAsync("DELETE FROM outbox WHERE record_type = ? AND record_id = ? AND state = 'pending'", table, id);
  if (state !== null && state !== "pending") {
    await t.runAsync(
      "INSERT INTO outbox (op_id, op, record_type, record_id, base_revision, payload, created_at) VALUES (?, 'delete', ?, ?, NULL, ?, ?)",
      newId(),
      table,
      id,
      JSON.stringify({ id }),
      new Date().toISOString(),
    );
  }
  await t.runAsync("DELETE FROM mock_records WHERE record_type = ? AND record_id = ?", table, id);
}

/** Keeps a queued insert in step with a purge-time change to its row. */
async function amend(t: Db, table: string, id: string, patch: Record<string, unknown>) {
  const state = await outboxInsertState(t, table, id);
  if (state === null) return;
  if (state === "pending") {
    const row = await t.getFirstAsync<{ seq: number; payload: string }>(
      "SELECT seq, payload FROM outbox WHERE record_type = ? AND record_id = ? AND op = 'insert' AND state = 'pending'",
      table,
      id,
    );
    if (row) {
      await t.runAsync("UPDATE outbox SET payload = ? WHERE seq = ?", JSON.stringify({ ...JSON.parse(row.payload), ...patch }), row.seq);
    }
    return;
  }
  await t.runAsync(
    "INSERT INTO outbox (op_id, op, record_type, record_id, base_revision, payload, created_at) VALUES (?, 'update', ?, ?, NULL, ?, ?)",
    newId(),
    table,
    id,
    JSON.stringify(patch),
    new Date().toISOString(),
  );
}

async function deleteRows(t: Db, table: string, where: string, ...params: string[]) {
  const rows = await t.getAllAsync<{ id: string }>(`SELECT id FROM ${table} WHERE ${where}`, ...params);
  for (const r of rows) {
    await t.runAsync(`DELETE FROM ${table} WHERE id = ?`, r.id);
    await forget(t, table, r.id);
  }
}

/**
 * Removes rows from supersedes chains. Within the set, a row is deleted only
 * after the row that replaced it, so nothing being deleted needs relinking. A
 * successor outside the set is relinked to what the deleted row replaced,
 * and that change is queued before the delete.
 */
async function purgeChain(t: Db, table: "assertions" | "observations", ids: string[]) {
  const remaining = new Set(ids);
  while (remaining.size > 0) {
    let progressed = false;
    for (const id of [...remaining]) {
      const next = await t.getFirstAsync<{ id: string }>(`SELECT id FROM ${table} WHERE supersedes_id = ?`, id);
      if (next && remaining.has(next.id)) continue;
      await purgeOne(t, table, id, next?.id ?? null);
      remaining.delete(id);
      progressed = true;
    }
    if (!progressed) throw new Error(`supersedes cycle in ${table}`);
  }
}

async function purgeOne(t: Db, table: "assertions" | "observations", id: string, nextId: string | null) {
  const row = await t.getFirstAsync<{ supersedes_id: string | null }>(`SELECT supersedes_id FROM ${table} WHERE id = ?`, id);
  if (!row) return;
  if (nextId) {
    await t.runAsync(`UPDATE ${table} SET supersedes_id = NULL WHERE id = ?`, id);
    await t.runAsync(`UPDATE ${table} SET supersedes_id = ? WHERE id = ?`, row.supersedes_id, nextId);
    await amend(t, table, nextId, { supersedes_id: row.supersedes_id });
  }
  const supportColumn = table === "assertions" ? "assertion_id" : "observation_id";
  await deleteRows(t, "assertion_support", `${supportColumn} = ?`, id);
  await t.runAsync(`DELETE FROM ${table} WHERE id = ?`, id);
  await forget(t, table, id);
}

async function purgeEvidence(p: Purge, id: string) {
  const { t } = p;
  const e = await t.getFirstAsync<{ local_path: string | null }>("SELECT local_path FROM evidence WHERE id = ?", id);
  if (!e) return;
  await deleteRows(t, "evidence_links", "evidence_id = ?", id);
  await deleteRows(t, "assertion_support", "evidence_id = ?", id);
  const refs = await t.getAllAsync<{ id: string }>("SELECT id FROM observations WHERE evidence_id = ?", id);
  for (const o of refs) {
    await t.runAsync("UPDATE observations SET evidence_id = NULL, offset_ms = NULL WHERE id = ?", o.id);
    await amend(t, "observations", o.id, { evidence_id: null, offset_ms: null });
  }
  await deleteRows(t, "custody_events", "evidence_id = ?", id);
  await t.runAsync("DELETE FROM evidence WHERE id = ?", id);
  await forget(t, "evidence", id);
  if (e.local_path) p.files.add(e.local_path);
}

async function purgeCall(p: Purge, id: string) {
  const { t } = p;
  const assertions = await t.getAllAsync<Pick<Assertion, "id">>("SELECT id FROM assertions WHERE subject_call_id = ?", id);
  await purgeChain(t, "assertions", assertions.map((a) => a.id));
  const observations = await t.getAllAsync<{ id: string }>("SELECT id FROM observations WHERE call_id = ?", id);
  await purgeChain(t, "observations", observations.map((o) => o.id));

  const links = await t.getAllAsync<{ id: string; evidence_id: string }>("SELECT id, evidence_id FROM evidence_links WHERE call_id = ?", id);
  for (const l of links) {
    await t.runAsync("DELETE FROM evidence_links WHERE id = ?", l.id);
    await forget(t, "evidence_links", l.id);
    const other = await t.getFirstAsync("SELECT 1 AS x FROM evidence_links WHERE evidence_id = ?", l.evidence_id);
    if (!other) await purgeEvidence(p, l.evidence_id);
  }
  await deleteRows(t, "call_numbers", "call_id = ?", id);
  await t.runAsync("DELETE FROM calls WHERE id = ?", id);
  await forget(t, "calls", id);
}

async function purgeEntity(p: Purge, id: string) {
  const { t } = p;
  const assertions = await t.getAllAsync<{ id: string }>(
    "SELECT id FROM assertions WHERE object_entity_id = ? OR subject_entity_id = ?",
    id,
    id,
  );
  await purgeChain(t, "assertions", assertions.map((a) => a.id));
  await deleteRows(t, "entity_aliases", "entity_id = ?", id);
  const merged = await t.getAllAsync<{ id: string }>("SELECT id FROM entities WHERE merged_into_id = ?", id);
  for (const m of merged) {
    await t.runAsync("UPDATE entities SET merged_into_id = NULL WHERE id = ?", m.id);
    await amend(t, "entities", m.id, { merged_into_id: null });
  }
  await t.runAsync("DELETE FROM entities WHERE id = ?", id);
  await forget(t, "entities", id);
}

async function pruneOrphanNumbers(t: Db) {
  await deleteRows(
    t,
    "phone_numbers",
    `NOT EXISTS (SELECT 1 FROM call_numbers c WHERE c.phone_number_id = phone_numbers.id)
     AND NOT EXISTS (SELECT 1 FROM assertions a WHERE a.subject_phone_number_id = phone_numbers.id)`,
  );
}

async function removeUnreferencedFiles(paths: string[]) {
  const db = await openDb();
  for (const path of paths) {
    const still = await db.getFirstAsync("SELECT 1 AS x FROM evidence WHERE local_path = ?", path);
    if (still) continue;
    try {
      const f = new File(path);
      const dir = f.parentDirectory;
      if (f.exists) f.delete();
      if (dir.exists && dir.list().length === 0) dir.delete();
    } catch {
      // A missing file is already the desired state.
    }
  }
}

async function withPurge(fn: (p: Purge) => Promise<void>): Promise<void> {
  const files = new Set<string>();
  await tx(async (t) => {
    await t.runAsync("INSERT OR IGNORE INTO purge_guard (id) VALUES (1)");
    await fn({ t, files });
    await pruneOrphanNumbers(t);
    await t.runAsync("DELETE FROM purge_guard");
  });
  await removeUnreferencedFiles([...files]);
}

/** Deletes a report with its notes, company links and files not used by another report. */
export function deleteCall(id: string) {
  return withPurge((p) => purgeCall(p, id));
}

/** Deletes one imported file and its record. */
export function deleteEvidence(id: string) {
  return withPurge((p) => purgeEvidence(p, id));
}

/** Deletes a company and every link to it. Its calls stay, unattributed. */
export function deleteEntity(id: string) {
  return withPurge((p) => purgeEntity(p, id));
}

export function flushMock() {
  return withPurge(async (p) => {
    const rows = await p.t.getAllAsync<{ record_type: string; record_id: string }>("SELECT * FROM mock_records");
    for (const r of rows.filter((x) => x.record_type === "calls")) await purgeCall(p, r.record_id);
    for (const r of rows.filter((x) => x.record_type === "entities")) await purgeEntity(p, r.record_id);
    await p.t.runAsync("DELETE FROM mock_records");
  });
}

const ALL_TABLES = [
  "assertion_support",
  "assertions",
  "observations",
  "custody_events",
  "evidence_links",
  "evidence",
  "call_numbers",
  "entity_aliases",
  "entities",
  "phone_numbers",
  "calls",
  "outbox",
  "mock_records",
] as const;

/** Deletes every record and file on this phone. Settings are kept. */
export async function flushAll() {
  await tx(async (t) => {
    await t.runAsync("INSERT OR IGNORE INTO purge_guard (id) VALUES (1)");
    await t.runAsync("UPDATE assertions SET supersedes_id = NULL");
    await t.runAsync("UPDATE observations SET supersedes_id = NULL");
    await t.runAsync("UPDATE entities SET merged_into_id = NULL");
    for (const table of ALL_TABLES) await t.runAsync(`DELETE FROM ${table}`);
    await t.runAsync("DELETE FROM purge_guard");
  });
  const dir = new Directory(Paths.document, "evidence");
  if (dir.exists) dir.delete();
}
