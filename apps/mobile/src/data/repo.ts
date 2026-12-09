import { Directory, File, Paths } from "expo-file-system";
import {
  attributeCalls,
  activeObservations,
  findRepeatContact,
  isResponsibilityAssertion,
  newId,
  normalizeDisplayedNumber,
  supersededIds,
  type AnsweredState,
  type Assertion,
  type AssertionBasis,
  type AssertionRelation,
  type AssertionStatus,
  type Call,
  type CallAttribution,
  type CallNumber,
  type CallNumberRole,
  type Entity,
  type EntityKind,
  type Evidence,
  type Finding,
  type InvolvedRole,
  type BlobState,
  type LocalUploadState,
  type Observation,
  type ObservationKind,
  type OccurredPrecision,
  type PhoneNumber,
} from "@spamlog/domain";
import { openDb, type Db } from "../db";

// ---------------------------------------------------------------------------
// Row types as stored locally

export type CallRow = Call & { local_intake_step: number };
export type EntityRow = Omit<Entity, "provisional"> & { provisional: number };
export type ObservationRow = Omit<Observation, "is_retraction"> & { is_retraction: number };
export type EvidenceRow = Omit<Evidence, "source_metadata"> & {
  source_metadata: string;
  local_path: string | null;
  local_state: LocalUploadState;
  local_server_state: BlobState | null;
};
export type AliasRow = { id: string; entity_id: string; alias: string; source_observation_id: string | null };

export const DEVICE_ID = "android-local";
export const REPEAT_THRESHOLD = 3;

const now = () => new Date().toISOString();

function toObservation(r: ObservationRow): Observation {
  return { ...r, is_retraction: r.is_retraction === 1 };
}
function toEntity(r: EntityRow): Entity {
  return { ...r, provisional: r.provisional === 1 };
}

/** Runs `fn` in one exclusive transaction. */
export async function tx<T>(fn: (t: Db) => Promise<T>): Promise<T> {
  const db = await openDb();
  let out!: T;
  await db.withExclusiveTransactionAsync(async (txn) => {
    out = await fn(txn as unknown as Db);
  });
  return out;
}

export function columns(row: Record<string, unknown>) {
  const keys = Object.keys(row);
  const values = keys.map((k) => {
    const v = row[k];
    if (typeof v === "boolean") return v ? 1 : 0;
    if (v !== null && typeof v === "object") return JSON.stringify(v);
    return v as string | number | null;
  });
  return { keys, values };
}

async function enqueue(
  t: Db,
  op: "insert" | "update" | "delete",
  recordType: string,
  recordId: string,
  payload: unknown,
  baseRevision: number | null = null,
) {
  await t.runAsync(
    "INSERT INTO outbox (op_id, op, record_type, record_id, base_revision, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    newId(),
    op,
    recordType,
    recordId,
    baseRevision,
    JSON.stringify(payload),
    now(),
  );
}

/** Insert into a phone-only table (never synced). */
export async function insertLocal(t: Db, table: string, row: Record<string, unknown>) {
  const { keys, values } = columns(row);
  await t.runAsync(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, ...values);
}

/** Insert a record row and queue it. Local-only columns are passed separately. */
export async function insert(t: Db, table: string, row: Record<string, unknown>, local: Record<string, unknown> = {}) {
  const { keys, values } = columns({ ...row, ...local });
  await t.runAsync(
    `INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
    ...values,
  );
  await enqueue(t, "insert", table, String(row.id ?? ""), row);
}

// ---------------------------------------------------------------------------
// Calls

export async function createDraftCall(): Promise<string> {
  const id = newId();
  await tx(async (t) => {
    const call: Call = {
      id,
      occurred_at: null,
      occurred_precision: "unknown",
      occurred_tz: null,
      recorded_at: now(),
      direction: "incoming",
      answered: "unknown",
      duration_seconds: null,
      caller_id_presented: "unknown",
      intake_status: "draft",
      notes: "",
      revision: 1,
    };
    await insert(t, "calls", call, { local_intake_step: 0 });
  });
  return id;
}

type CallPatch = Partial<
  Pick<
    Call,
    | "occurred_at"
    | "occurred_precision"
    | "occurred_tz"
    | "answered"
    | "duration_seconds"
    | "caller_id_presented"
    | "intake_status"
    | "notes"
  >
>;

async function patchCallIn(t: Db, id: string, patch: CallPatch) {
  const current = await t.getFirstAsync<CallRow>("SELECT * FROM calls WHERE id = ?", id);
  if (!current) throw new Error(`call ${id} not found`);
  const changed = Object.fromEntries(
    Object.entries(patch).filter(([k, v]) => (current as Record<string, unknown>)[k] !== v),
  );
  if (Object.keys(changed).length === 0) return;
  const { keys, values } = columns(changed);
  await t.runAsync(
    `UPDATE calls SET ${keys.map((k) => `${k} = ?`).join(", ")}, revision = revision + 1 WHERE id = ?`,
    ...values,
    id,
  );
  await enqueue(t, "update", "calls", id, changed, current.revision);
}

export function updateCall(id: string, patch: CallPatch) {
  return tx((t) => patchCallIn(t, id, patch));
}

export async function getCall(id: string): Promise<CallRow | null> {
  const db = await openDb();
  return db.getFirstAsync<CallRow>("SELECT * FROM calls WHERE id = ?", id);
}

export async function setIntakeStep(id: string, step: number) {
  const db = await openDb();
  await db.runAsync("UPDATE calls SET local_intake_step = ? WHERE id = ?", step, id);
}

export function setOccurred(id: string, at: Date | null, precision: OccurredPrecision) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone ?? null;
  return updateCall(
    id,
    at === null || precision === "unknown"
      ? { occurred_at: null, occurred_precision: "unknown", occurred_tz: null }
      : { occurred_at: at.toISOString(), occurred_precision: precision, occurred_tz: tz },
  );
}

export function setAnswered(id: string, answered: AnsweredState) {
  return updateCall(id, { answered });
}

/** Replace the call's number for one role. `raw` null = withheld / none. */
export function setCallNumber(callId: string, role: CallNumberRole, raw: string | null) {
  return tx(async (t) => {
    const existing = await t.getAllAsync<CallNumber>(
      "SELECT * FROM call_numbers WHERE call_id = ? AND role = ?",
      callId,
      role,
    );
    const trimmed = raw?.trim() ?? "";
    if (existing.length === 1 && existing[0]!.raw_display === trimmed) return;
    for (const row of existing) {
      await t.runAsync("DELETE FROM call_numbers WHERE id = ?", row.id);
      await enqueue(t, "delete", "call_numbers", row.id, { id: row.id });
    }
    if (role === "displayed") {
      await patchCallIn(t, callId, { caller_id_presented: trimmed ? "yes" : raw === null ? "no" : "unknown" });
    }
    if (!trimmed) return;
    const n = normalizeDisplayedNumber(trimmed);
    let phoneId: string | null = null;
    if (n.kind === "number") {
      const found = await t.getFirstAsync<PhoneNumber>("SELECT * FROM phone_numbers WHERE e164 = ?", n.e164);
      if (found) phoneId = found.id;
      else {
        phoneId = newId();
        await insert(t, "phone_numbers", { id: phoneId, e164: n.e164, label: null, created_at: now() });
      }
    }
    const row: CallNumber = { id: newId(), call_id: callId, phone_number_id: phoneId, role, raw_display: trimmed };
    await insert(t, "call_numbers", row);
  });
}

// ---------------------------------------------------------------------------
// Observations: never edited. Changes supersede; turning off writes a retraction.

async function activeObservationOf(t: Db, callId: string, kind: ObservationKind): Promise<ObservationRow | null> {
  const rows = await t.getAllAsync<ObservationRow>(
    "SELECT * FROM observations WHERE call_id = ? AND kind = ? ORDER BY created_at",
    callId,
    kind,
  );
  const active = activeObservations(rows.map(toObservation));
  const last = active.at(-1);
  return last ? (rows.find((r) => r.id === last.id) ?? null) : null;
}

async function latestInChain(t: Db, callId: string, kind: ObservationKind): Promise<ObservationRow | null> {
  return t.getFirstAsync<ObservationRow>(
    `SELECT * FROM observations o WHERE call_id = ? AND kind = ?
       AND NOT EXISTS (SELECT 1 FROM observations n WHERE n.supersedes_id = o.id)
     ORDER BY created_at DESC LIMIT 1`,
    callId,
    kind,
  );
}

async function setFlagIn(
  t: Db,
  callId: string,
  kind: ObservationKind,
  on: boolean,
  value: string | null = null,
  content = "",
): Promise<string | null> {
  const active = await activeObservationOf(t, callId, kind);
  if (on && active && active.value === value && active.content === content) return active.id;
  if (!on && !active) return null;
  const tip = await latestInChain(t, callId, kind);
  const row: Observation = {
    id: newId(),
    kind,
    content: on ? content : "",
    value: on ? value : null,
    call_id: callId,
    source: "manual",
    evidence_id: null,
    offset_ms: null,
    observed_at: null,
    created_at: now(),
    supersedes_id: tip?.id ?? null,
    is_retraction: !on,
  };
  await insert(t, "observations", row);
  return on ? row.id : null;
}

export function setObservation(callId: string, kind: ObservationKind, on: boolean, value: string | null = null) {
  return tx((t) => setFlagIn(t, callId, kind, on, value));
}

// ---------------------------------------------------------------------------
// Evidence

function safeName(name: string): string {
  const cleaned = name.replace(/[^\w.\- ]+/g, "_").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 120) : "file";
}

export type ImportResult = { evidence: EvidenceRow; duplicateOf: string | null };

/**
 * Copies a picked file into app storage without modifying it, hashes source
 * and copy natively, and refuses the import if they differ. Identical content
 * already on the phone shares one stored copy but gets its own record.
 */
export async function importEvidence(callId: string, anyFile: boolean): Promise<ImportResult | null> {
  const picked = await File.pickFileAsync(anyFile ? {} : { mimeTypes: ["audio/*"] });
  if (picked.canceled) return null;
  const src = picked.result;

  const evidenceId = newId();
  const sourceHash = await src.digest("SHA-256");
  const sourceSize = src.size;
  const db = await openDb();
  const existing = await db.getFirstAsync<EvidenceRow>(
    "SELECT * FROM evidence WHERE sha256 = ? AND local_path IS NOT NULL LIMIT 1",
    sourceHash,
  );

  let localPath: string;
  if (existing?.local_path && new File(existing.local_path).exists) {
    localPath = existing.local_path;
  } else {
    const dir = new Directory(Paths.document, "evidence", evidenceId);
    dir.create({ intermediates: true });
    const dest = new File(dir, safeName(src.name || "recording"));
    await src.copy(dest);
    const copyHash = await dest.digest("SHA-256");
    if (copyHash !== sourceHash || dest.size !== sourceSize) {
      dest.delete();
      throw new Error("The copied file did not match the original. Nothing was imported.");
    }
    localPath = dest.uri;
  }

  const kind = (src.type || "").startsWith("audio/") ? "recording" : (src.type || "").startsWith("image/") ? "image" : "other";
  const evidence: Evidence = {
    id: evidenceId,
    sha256: sourceHash,
    size_bytes: sourceSize,
    kind,
    original_filename: src.name || null,
    mime_type: src.type || null,
    source_metadata: {
      source_uri: src.uri,
      source_last_modified: src.lastModified ?? null,
    },
    import_source: "picker",
    imported_at: now(),
    device_id: DEVICE_ID,
    provenance_note: "",
  };
  await tx(async (t) => {
    await insert(t, "evidence", evidence, { local_path: localPath, local_state: "imported_local" });
    await insert(t, "evidence_links", { id: newId(), evidence_id: evidenceId, call_id: callId });
    await insert(t, "custody_events", {
      id: newId(),
      evidence_id: evidenceId,
      blob_sha256: null,
      kind: "imported",
      actor: DEVICE_ID,
      detail: { verified_copy: true, reused_local_copy: existing ? existing.id : null },
      occurred_at: now(),
    });
    await setFlagIn(t, callId, "recording_unavailable", false);
  });
  const row = await db.getFirstAsync<EvidenceRow>("SELECT * FROM evidence WHERE id = ?", evidenceId);
  return { evidence: row!, duplicateOf: existing?.id ?? null };
}

// ---------------------------------------------------------------------------
// Entities and attribution

export async function createEntity(name: string, kind: EntityKind): Promise<string> {
  const id = newId();
  await tx(async (t) => {
    const e: Entity = {
      id,
      kind,
      display_name: name.trim(),
      provisional: true,
      merged_into_id: null,
      notes: "",
      created_at: now(),
      revision: 1,
    };
    await insert(t, "entities", e);
  });
  return id;
}

export type AttributionMode = "claimed" | "suspect" | "verified";

const MODE_SHAPE: Record<
  AttributionMode,
  { relation: AssertionRelation; role: InvolvedRole | null; basis: AssertionBasis; status: AssertionStatus }
> = {
  claimed: { relation: "caller_claimed_to_represent", role: null, basis: "caller_statement", status: "unverified" },
  suspect: { relation: "involved", role: "represented", basis: "user_suspicion", status: "unverified" },
  verified: { relation: "involved", role: "represented", basis: "user_verification", status: "verified" },
};

export function modeOf(a: Pick<Assertion, "basis">): AttributionMode {
  return a.basis === "caller_statement" ? "claimed" : a.basis === "user_verification" ? "verified" : "suspect";
}

/**
 * Sets who the user believes this call is about. Existing assertions are
 * never edited: a change supersedes the current one, other live ones are
 * rejected (superseded by a rejection), and `null` rejects them all.
 */
export function setAttribution(
  callId: string,
  choice: { entityId: string; mode: AttributionMode } | null,
  supportObservationId: string | null,
) {
  return tx(async (t) => {
    const rows = await t.getAllAsync<Assertion>("SELECT * FROM assertions WHERE subject_call_id = ?", callId);
    const replaced = supersededIds(rows);
    const live = rows.filter((a) => isResponsibilityAssertion(a) && !replaced.has(a.id) && a.status !== "rejected");

    const shape = choice ? MODE_SHAPE[choice.mode] : null;
    const keep =
      choice && shape
        ? live.find((a) => a.object_entity_id === choice.entityId && a.basis === shape.basis && a.relation === shape.relation)
        : undefined;
    const successorFor: Assertion | undefined = keep ? undefined : live[0];

    for (const a of live) {
      if (a === keep) continue;
      if (choice && shape && a === successorFor) {
        const row: Assertion = {
          id: newId(),
          relation: shape.relation,
          subject_call_id: callId,
          subject_phone_number_id: null,
          subject_entity_id: null,
          object_entity_id: choice.entityId,
          involved_role: shape.role,
          basis: shape.basis,
          status: shape.status,
          method: "manual",
          note: "",
          created_at: now(),
          supersedes_id: a.id,
        };
        await insert(t, "assertions", row);
        if (supportObservationId) {
          await insert(t, "assertion_support", { id: newId(), assertion_id: row.id, observation_id: supportObservationId, evidence_id: null });
        }
        continue;
      }
      // Rejection: user's explicit statement that this link is wrong.
      await insert(t, "assertions", {
        ...a,
        id: newId(),
        basis: "user_verification",
        status: "rejected",
        method: "manual",
        note: "",
        created_at: now(),
        supersedes_id: a.id,
      });
    }

    if (choice && shape && !keep && !successorFor) {
      const row: Assertion = {
        id: newId(),
        relation: shape.relation,
        subject_call_id: callId,
        subject_phone_number_id: null,
        subject_entity_id: null,
        object_entity_id: choice.entityId,
        involved_role: shape.role,
        basis: shape.basis,
        status: shape.status,
        method: "manual",
        note: "",
        created_at: now(),
        supersedes_id: null,
      };
      await insert(t, "assertions", row);
      if (supportObservationId) {
        await insert(t, "assertion_support", { id: newId(), assertion_id: row.id, observation_id: supportObservationId, evidence_id: null });
      }
    }
  });
}

export async function addAlias(entityId: string, alias: string, sourceObservationId: string | null) {
  const trimmed = alias.trim();
  if (!trimmed) return;
  await tx(async (t) => {
    const exists = await t.getFirstAsync("SELECT 1 FROM entity_aliases WHERE entity_id = ? AND alias = ?", entityId, trimmed);
    const entity = await t.getFirstAsync<EntityRow>("SELECT * FROM entities WHERE id = ?", entityId);
    if (exists || !entity || entity.display_name === trimmed) return;
    await insert(t, "entity_aliases", { id: newId(), entity_id: entityId, alias: trimmed, source_observation_id: sourceObservationId });
  });
}

// ---------------------------------------------------------------------------
// Reads

export type Snapshot = {
  calls: CallRow[];
  entities: Entity[];
  aliases: AliasRow[];
  observations: Observation[];
  assertions: Assertion[];
  evidence: EvidenceRow[];
  evidenceLinks: { evidence_id: string; call_id: string | null }[];
  callNumbers: CallNumber[];
  attributions: Map<string, CallAttribution>;
  entityById: Map<string, Entity>;
  /** IDs of calls and entities created by the mock-data button. */
  mockIds: Set<string>;
  /** Local changes not yet accepted by the server. */
  unsynced: number;
  /** When the earliest Do Not Call registration (pulled from the server) was made. */
  registeredAt: string | null;
};

/** Loads everything. Single-user data is small; derived views are computed in JS. */
export async function loadSnapshot(): Promise<Snapshot> {
  const db = await openDb();
  const [calls, entityRows, aliases, obsRows, assertions, evidence, evidenceLinks, callNumbers, mock] = await Promise.all([
    db.getAllAsync<CallRow>("SELECT * FROM calls ORDER BY COALESCE(occurred_at, recorded_at) DESC"),
    db.getAllAsync<EntityRow>("SELECT * FROM entities ORDER BY display_name COLLATE NOCASE"),
    db.getAllAsync<AliasRow>("SELECT * FROM entity_aliases"),
    db.getAllAsync<ObservationRow>("SELECT * FROM observations ORDER BY created_at"),
    db.getAllAsync<Assertion>("SELECT * FROM assertions ORDER BY created_at"),
    db.getAllAsync<EvidenceRow>("SELECT * FROM evidence ORDER BY imported_at"),
    db.getAllAsync<{ evidence_id: string; call_id: string | null }>("SELECT evidence_id, call_id FROM evidence_links"),
    db.getAllAsync<CallNumber>("SELECT * FROM call_numbers"),
    db.getAllAsync<{ record_id: string }>("SELECT record_id FROM mock_records"),
  ]);
  const unsynced = (await db.getFirstAsync<{ n: number }>("SELECT count(*) AS n FROM outbox WHERE state <> 'sent'"))?.n ?? 0;
  const registration = await db.getFirstAsync<{ registered_at: string }>("SELECT registered_at FROM dnc_registrations ORDER BY registered_at LIMIT 1");
  const entities = entityRows.map(toEntity);
  const entityById = new Map(entities.map((e) => [e.id, e]));
  const complete = calls.filter((c) => c.intake_status === "complete").map((c) => c.id);
  return {
    calls,
    entities,
    aliases,
    observations: obsRows.map(toObservation),
    assertions,
    evidence,
    evidenceLinks,
    callNumbers,
    attributions: attributeCalls(complete, assertions, entityById),
    entityById,
    mockIds: new Set(mock.map((m) => m.record_id)),
    unsynced,
    registeredAt: registration?.registered_at ?? null,
  };
}

export function findingsOf(s: Snapshot): Finding[] {
  return findRepeatContact({
    calls: s.calls.filter((c) => c.intake_status === "complete"),
    attributions: s.attributions,
    observations: s.observations,
    threshold: REPEAT_THRESHOLD,
  });
}

export function evidenceForCall(s: Snapshot, callId: string): EvidenceRow[] {
  const ids = new Set(s.evidenceLinks.filter((l) => l.call_id === callId).map((l) => l.evidence_id));
  return s.evidence.filter((e) => ids.has(e.id));
}

export function activeObservationsForCall(s: Snapshot, callId: string): Observation[] {
  return activeObservations(s.observations.filter((o) => o.call_id === callId));
}

/** Completed calls that were answered or left voicemail but have neither a recording nor a "no recording" note. */
export function callsMissingRecording(s: Snapshot): CallRow[] {
  const withEvidence = new Set(s.evidenceLinks.map((l) => l.call_id));
  return s.calls.filter(
    (c) =>
      c.intake_status === "complete" &&
      (c.answered === "answered" || c.answered === "voicemail") &&
      !withEvidence.has(c.id) &&
      !activeObservationsForCall(s, c.id).some((o) => o.kind === "recording_unavailable"),
  );
}
