import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import type { z } from "zod";
import {
  Assertion,
  AssertionCreate,
  AssertionList,
  EvidenceCreate,
  EvidenceList,
  EvidenceRecord as EvidenceResponse,
  FindingList,
  FindingQuery,
  IdParams,
  Observation,
  ObservationCreate,
  ObservationList,
  type EvidenceRecord,
} from "@spamlog/api";
import {
  Assertion as AssertionRecord,
  Observation as ObservationRecord,
  defaultStatusForBasis,
  effectiveAt,
  effectivePreservation,
  findRepeatContact,
  isResponsibilityAssertion,
  newId,
  supersededIds,
  type BlobState,
} from "@spamlog/domain";
import { iso, type Db, type Queryable } from "../db.js";
import { ApiError, problemResponses } from "../errors.js";
import { attributions, claimId, governingRegisteredAt } from "../http.js";

// What has been recorded about a call (observations, company links, files),
// and the patterns computed from all records. History rows are only ever
// added; a correction is a new row that supersedes the old one.

async function assertCall(db: Queryable, id: string) {
  const r = await db.query("SELECT 1 FROM calls WHERE id = $1", [id]);
  if (r.rows.length === 0) throw new ApiError("not_found", "No call with this ID.");
}

type Row = Record<string, unknown> & { id: string; supersedes_id: string | null; created_at: Date };

const toObservation = (o: Row & { is_retraction: boolean }, active: boolean): z.infer<typeof Observation> => ({
  id: o.id,
  kind: o.kind as never,
  content: o.content as string,
  value: o.value as string | null,
  call_id: o.call_id as string | null,
  source: o.source as never,
  evidence_id: o.evidence_id as string | null,
  offset_ms: o.offset_ms as number | null,
  created_at: iso(o.created_at)!,
  supersedes_id: o.supersedes_id,
  is_retraction: o.is_retraction,
  active,
});

const toAssertion = (a: Row, active: boolean): z.infer<typeof Assertion> => ({
  id: a.id,
  relation: a.relation as never,
  subject_call_id: a.subject_call_id as string | null,
  subject_phone_number_id: a.subject_phone_number_id as string | null,
  subject_entity_id: a.subject_entity_id as string | null,
  object_entity_id: a.object_entity_id as string,
  involved_role: a.involved_role as never,
  basis: a.basis as never,
  status: a.status as never,
  note: a.note as string,
  created_at: iso(a.created_at)!,
  supersedes_id: a.supersedes_id,
  active,
});

const assertionActive = (a: Row) => a.status !== "rejected" && isResponsibilityAssertion(a as never);

/** Turns a domain schema failure into a 422 listing what's wrong. */
function checkRecord(schema: z.ZodType, row: unknown) {
  const r = schema.safeParse(row);
  if (!r.success) {
    throw new ApiError("invalid_state", undefined, {
      issues: r.error.issues.map((i) => ({ path: ["body", ...i.path].join("/"), message: i.message })),
    });
  }
}

/** The row being corrected must exist on the same call and not be corrected already. */
async function checkSupersedes(tx: Queryable, table: "observations" | "assertions", callColumn: string, callId: string, id: string | null) {
  if (id === null) return;
  const r = await tx.query<{ call: string | null; taken: boolean }>(
    `SELECT ${callColumn} AS call, EXISTS (SELECT 1 FROM ${table} s WHERE s.supersedes_id = t.id) AS taken FROM ${table} t WHERE t.id = $1`,
    [id],
  );
  const row = r.rows[0];
  const noun = table === "observations" ? "observation" : "assertion";
  if (!row || row.call !== callId) throw new ApiError("invalid_state", `supersedes_id isn't an ${noun} on this call.`);
  if (row.taken) throw new ApiError("invalid_state", `That ${noun} was already corrected; supersede the latest one instead.`);
}

/** Database rule violations (chain checks) become 422 with the rule's message. */
async function insertChecked(tx: Queryable, sql: string, params: unknown[]) {
  try {
    await tx.query(sql, params);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "23514" || code === "23505") throw new ApiError("invalid_state", (e as Error).message);
    throw e;
  }
}

const callSchema = (summary: string, description: string, list: z.ZodType) => ({
  tags: ["calls"],
  summary,
  description,
  security: [{ bearer: [] }],
  params: IdParams,
  response: { 200: list, ...problemResponses("invalid_request", "unauthenticated", "not_found") },
});

type EvidenceRow = {
  id: string;
  sha256: string;
  size_bytes: number | string;
  kind: z.infer<typeof EvidenceRecord>["kind"];
  original_filename: string | null;
  mime_type: string | null;
  imported_at: Date;
  device_id: string | null;
  blob_state: BlobState | null;
};

const toEvidence = (e: EvidenceRow): z.infer<typeof EvidenceRecord> => ({
  id: e.id,
  sha256: e.sha256,
  size_bytes: Number(e.size_bytes),
  kind: e.kind,
  original_filename: e.original_filename,
  mime_type: e.mime_type,
  imported_at: iso(e.imported_at),
  device_id: e.device_id,
  preservation: effectivePreservation(null, e.blob_state),
});

export function historyRoutes(db: Db): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      "/calls/:id/observations",
      { schema: callSchema("Observations on a call", "Oldest first, including replaced and retracted ones.", ObservationList) },
      async (req) => {
        await assertCall(db, req.params.id);
        const rows = (
          await db.query<Record<string, unknown> & { id: string; supersedes_id: string | null; is_retraction: boolean; created_at: Date }>(
            "SELECT * FROM observations WHERE call_id = $1 ORDER BY created_at, id",
            [req.params.id],
          )
        ).rows;
        const replaced = supersededIds(rows);
        return { items: rows.map((o) => toObservation(o, !replaced.has(o.id) && !o.is_retraction)) };
      },
    );

    app.get(
      "/calls/:id/assertions",
      {
        schema: callSchema(
          "Assertions about a call",
          "Oldest first, including superseded and rejected ones, so the reasoning behind the current attribution can be followed.",
          AssertionList,
        ),
      },
      async (req) => {
        await assertCall(db, req.params.id);
        const rows = (await db.query<Record<string, unknown> & { id: string; supersedes_id: string | null; created_at: Date }>(
          "SELECT * FROM assertions WHERE subject_call_id = $1 ORDER BY created_at, id",
          [req.params.id],
        )).rows;
        const replaced = supersededIds(rows);
        return { items: rows.map((a) => toAssertion(a, !replaced.has(a.id) && assertionActive(a))) };
      },
    );

    app.post(
      "/calls/:id/observations",
      {
        schema: {
          tags: ["calls"],
          summary: "Record an observation on a call",
          description:
            "Something documented about the call, e.g. the name the caller gave. Never edited: to correct one, post a new one with `supersedes_id`; to withdraw it, also set `is_retraction`. Safe to retry like creating a call.",
          security: [{ bearer: [] }],
          params: IdParams,
          body: ObservationCreate,
          response: {
            200: Observation.describe("Already recorded by an earlier identical request."),
            201: Observation.describe("Recorded."),
            ...problemResponses("invalid_request", "unauthenticated", "not_found", "id_conflict", "invalid_state"),
          },
        },
      },
      async (req, reply) => {
        const callId = req.params.id;
        const b = req.body;
        const outcome = await db.transaction(async (tx) => {
          await assertCall(tx, callId);
          if ((await claimId(tx, "observations", b.id, { call_id: callId, ...b })) === "replay") return "replay" as const;
          const row = {
            id: b.id,
            kind: b.kind,
            content: b.content,
            value: b.value,
            call_id: callId,
            source: "manual" as const,
            evidence_id: null,
            offset_ms: null,
            observed_at: null,
            created_at: new Date().toISOString(),
            supersedes_id: b.supersedes_id,
            is_retraction: b.is_retraction,
          };
          checkRecord(ObservationRecord, row);
          await checkSupersedes(tx, "observations", "call_id", callId, b.supersedes_id);
          await insertChecked(
            tx,
            `INSERT INTO observations (id, kind, content, value, call_id, source, created_at, supersedes_id, is_retraction)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [row.id, row.kind, row.content, row.value, row.call_id, row.source, row.created_at, row.supersedes_id, row.is_retraction],
          );
          return "new" as const;
        });
        const saved = (await db.query<Row & { is_retraction: boolean }>("SELECT * FROM observations WHERE id = $1", [b.id])).rows[0];
        if (!saved) throw new ApiError("not_found", "That observation was deleted.");
        const later = await db.query("SELECT 1 FROM observations WHERE supersedes_id = $1", [b.id]);
        reply.code(outcome === "new" ? 201 : 200);
        return toObservation(saved, later.rows.length === 0 && !saved.is_retraction);
      },
    );

    app.post(
      "/calls/:id/assertions",
      {
        schema: {
          tags: ["calls"],
          summary: "Link a call to an entity",
          description:
            "Says which company is behind the call and why that's believed. Never edited: to change or reject a link, post a new one with `supersedes_id`. The call's attribution is recomputed from its active assertions. Safe to retry like creating a call.",
          security: [{ bearer: [] }],
          params: IdParams,
          body: AssertionCreate,
          response: {
            200: Assertion.describe("Already recorded by an earlier identical request."),
            201: Assertion.describe("Recorded."),
            ...problemResponses("invalid_request", "unauthenticated", "not_found", "id_conflict", "invalid_state"),
          },
        },
      },
      async (req, reply) => {
        const callId = req.params.id;
        const b = req.body;
        const outcome = await db.transaction(async (tx) => {
          await assertCall(tx, callId);
          if ((await claimId(tx, "assertions", b.id, { subject_call_id: callId, ...b })) === "replay") return "replay" as const;
          const entity = await tx.query("SELECT 1 FROM entities WHERE id = $1", [b.object_entity_id]);
          if (entity.rows.length === 0) throw new ApiError("invalid_state", "object_entity_id isn't an entity.");
          const row = {
            id: b.id,
            relation: b.relation,
            subject_call_id: callId,
            subject_phone_number_id: null,
            subject_entity_id: null,
            object_entity_id: b.object_entity_id,
            involved_role: b.relation === "involved" ? (b.involved_role ?? "represented") : (b.involved_role ?? null),
            basis: b.basis,
            status: b.status ?? defaultStatusForBasis(b.basis),
            method: "manual" as const,
            note: b.note,
            created_at: new Date().toISOString(),
            supersedes_id: b.supersedes_id,
          };
          checkRecord(AssertionRecord, row);
          await checkSupersedes(tx, "assertions", "subject_call_id", callId, b.supersedes_id);
          await insertChecked(
            tx,
            `INSERT INTO assertions (id, relation, subject_call_id, object_entity_id, involved_role, basis, status, method, note, created_at, supersedes_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [row.id, row.relation, callId, row.object_entity_id, row.involved_role, row.basis, row.status, row.method, row.note, row.created_at, row.supersedes_id],
          );
          return "new" as const;
        });
        const saved = (await db.query<Row>("SELECT * FROM assertions WHERE id = $1", [b.id])).rows[0];
        if (!saved) throw new ApiError("not_found", "That assertion was deleted.");
        const later = await db.query("SELECT 1 FROM assertions WHERE supersedes_id = $1", [b.id]);
        reply.code(outcome === "new" ? 201 : 200);
        return toAssertion(saved, later.rows.length === 0 && assertionActive(saved));
      },
    );

    app.get(
      "/calls/:id/evidence",
      { schema: callSchema("Evidence linked to a call", "Records of imported files and how well the server holds their bytes.", EvidenceList) },
      async (req) => {
        await assertCall(db, req.params.id);
        const rows = (
          await db.query<EvidenceRow>(
            `SELECT e.*, b.state AS blob_state FROM evidence e
               JOIN evidence_links l ON l.evidence_id = e.id
               LEFT JOIN blobs b ON b.sha256 = e.sha256
              WHERE l.call_id = $1 ORDER BY e.imported_at, e.id`,
            [req.params.id],
          )
        ).rows;
        return { items: rows.map(toEvidence) };
      },
    );

    app.post(
      "/calls/:id/evidence",
      {
        schema: {
          tags: ["calls"],
          summary: "Attach a file record to a call",
          description:
            "Records that a file belongs to this call. Then upload its bytes with `PUT /blobs/{sha256}`; until then `preservation` is `awaiting_upload`. Safe to retry like creating a call.",
          security: [{ bearer: [] }],
          params: IdParams,
          body: EvidenceCreate,
          response: {
            200: EvidenceResponse.describe("Already recorded by an earlier identical request."),
            201: EvidenceResponse.describe("Recorded."),
            ...problemResponses("invalid_request", "unauthenticated", "not_found", "id_conflict"),
          },
        },
      },
      async (req, reply) => {
        const callId = req.params.id;
        const b = req.body;
        const outcome = await db.transaction(async (tx) => {
          await assertCall(tx, callId);
          if ((await claimId(tx, "evidence", b.id, { call_id: callId, ...b })) === "replay") return "replay" as const;
          const device = (await tx.query<{ name: string }>("SELECT name FROM devices WHERE id = $1", [req.deviceId])).rows[0];
          await tx.query(
            `INSERT INTO evidence (id, sha256, size_bytes, kind, original_filename, mime_type, import_source, imported_at, device_id)
             VALUES ($1, $2, $3, $4, $5, $6, 'other', $7, $8)`,
            [b.id, b.sha256, b.size_bytes, b.kind, b.original_filename, b.mime_type, b.imported_at ?? new Date().toISOString(), req.deviceId],
          );
          await tx.query("INSERT INTO evidence_links (id, evidence_id, call_id) VALUES ($1, $2, $3)", [newId(), b.id, callId]);
          await tx.query("INSERT INTO custody_events (id, evidence_id, kind, actor) VALUES ($1, $2, 'imported', $3)", [
            newId(),
            b.id,
            device?.name ?? "api",
          ]);
          return "new" as const;
        });
        const saved = (
          await db.query<EvidenceRow>("SELECT e.*, b.state AS blob_state FROM evidence e LEFT JOIN blobs b ON b.sha256 = e.sha256 WHERE e.id = $1", [b.id])
        ).rows[0];
        if (!saved) throw new ApiError("not_found", "That file record was deleted.");
        reply.code(outcome === "new" ? 201 : 200);
        return toEvidence(saved);
      },
    );

    app.get(
      "/findings",
      {
        schema: {
          tags: ["patterns"],
          summary: "Current patterns",
          description:
            "Recomputed on every request from the current records. Facts are counts; inferences are hedged; nothing here is a legal finding.",
          security: [{ bearer: [] }],
          querystring: FindingQuery,
          response: { 200: FindingList, ...problemResponses("invalid_request", "unauthenticated") },
        },
      },
      async (req) => {
        const [calls, observations] = await Promise.all([
          db.query<{ id: string; occurred_at: Date | null }>("SELECT id, occurred_at FROM calls WHERE intake_status = 'complete'"),
          db.query<{ id: string; kind: string; call_id: string | null; supersedes_id: string | null; is_retraction: boolean }>(
            "SELECT id, kind, call_id, supersedes_id, is_retraction FROM observations",
          ),
        ]);
        const [attr, registeredAt] = await Promise.all([attributions(db, calls.rows.map((c) => c.id)), governingRegisteredAt(db)]);
        return {
          items: findRepeatContact({
            calls: calls.rows.map((c) => ({ id: c.id, occurred_at: iso(c.occurred_at) })),
            attributions: attr,
            observations: observations.rows,
            threshold: req.query.threshold,
            registryEffectiveAt: registeredAt ? effectiveAt(registeredAt) : null,
          }),
        };
      },
    );
  };
}
