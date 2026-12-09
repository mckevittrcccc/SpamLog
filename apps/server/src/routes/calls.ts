import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  Call,
  CallCreate,
  CallListQuery,
  CallPage,
  CallPatch,
  IdParams,
  IfMatchHeaders,
} from "@spamlog/api";
import { newId, normalizeDisplayedNumber, registryState, type CallAttribution } from "@spamlog/domain";
import { iso, type Db, type Queryable } from "../db.js";
import { ApiError, problemResponses } from "../errors.js";
import { attributions, claimId, decodeCursor, encodeCursor, etag, expectedRevision, governingRegisteredAt } from "../http.js";
import { purgeCall } from "../purge.js";

type CallRow = {
  id: string;
  occurred_at: Date | null;
  occurred_precision: Call["occurred_precision"];
  occurred_tz: string | null;
  recorded_at: Date;
  direction: Call["direction"];
  answered: Call["answered"];
  duration_seconds: number | null;
  caller_id_presented: Call["caller_id_presented"];
  intake_status: Call["intake_status"];
  notes: string;
  revision: number;
};

const UNATTRIBUTED: CallAttribution = { call_id: "", state: "unattributed", entity_ids: [], assertion_ids: [] };

async function numbersFor(q: Queryable, ids: string[]) {
  const out = new Map<string, Call["numbers"]>();
  if (ids.length === 0) return out;
  const r = await q.query<{ call_id: string; role: Call["numbers"][number]["role"]; raw_display: string; e164: string | null }>(
    `SELECT cn.call_id, cn.role, cn.raw_display, pn.e164
       FROM call_numbers cn LEFT JOIN phone_numbers pn ON pn.id = cn.phone_number_id
      WHERE cn.call_id = ANY($1) ORDER BY cn.role, cn.raw_display`,
    [ids],
  );
  for (const n of r.rows) out.set(n.call_id, [...(out.get(n.call_id) ?? []), { role: n.role, raw_display: n.raw_display, e164: n.e164 }]);
  return out;
}

function toCall(row: CallRow, numbers: Call["numbers"], a: CallAttribution | undefined, registeredAt: string | null): Call {
  return {
    id: row.id,
    occurred_at: iso(row.occurred_at),
    occurred_precision: row.occurred_precision,
    occurred_tz: row.occurred_tz,
    recorded_at: iso(row.recorded_at),
    direction: row.direction,
    answered: row.answered,
    duration_seconds: row.duration_seconds,
    caller_id_presented: row.caller_id_presented,
    intake_status: row.intake_status,
    notes: row.notes,
    revision: row.revision,
    numbers,
    attribution: { state: (a ?? UNATTRIBUTED).state, entity_ids: (a ?? UNATTRIBUTED).entity_ids },
    registry_state: registryState(iso(row.occurred_at), registeredAt),
  };
}

export async function loadCall(q: Queryable, id: string): Promise<Call | null> {
  const r = await q.query<CallRow>("SELECT * FROM calls WHERE id = $1", [id]);
  const row = r.rows[0];
  if (!row) return null;
  const [numbers, attr, registeredAt] = await Promise.all([numbersFor(q, [id]), attributions(q, [id]), governingRegisteredAt(q)]);
  return toCall(row, numbers.get(id) ?? [], attr.get(id), registeredAt);
}

const PATCHABLE = [
  "occurred_at",
  "occurred_precision",
  "occurred_tz",
  "direction",
  "answered",
  "duration_seconds",
  "caller_id_presented",
  "intake_status",
  "notes",
] as const;

export function callRoutes(db: Db): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      "/calls",
      {
        schema: {
          tags: ["calls"],
          summary: "List calls",
          description:
            "Filters combine with AND. Attribution is computed per request, so a call can move between filters as assertions change.",
          security: [{ bearer: [] }],
          querystring: CallListQuery,
          response: { 200: CallPage, ...problemResponses("invalid_request", "unauthenticated") },
        },
      },
      async (req) => {
        const q = req.query;
        const where: string[] = [];
        const params: unknown[] = [];
        const add = (sql: string, value: unknown) => {
          params.push(value);
          where.push(sql.replace("?", `$${params.length}`));
        };
        if (q.intake_status) add("intake_status = ?", q.intake_status);
        if (q.occurred_after) add("occurred_at >= ?", q.occurred_after);
        if (q.occurred_before) add("occurred_at < ?", q.occurred_before);
        if (q.cursor) {
          const [key, id] = decodeCursor(q.cursor);
          params.push(key, id);
          where.push(`(COALESCE(occurred_at, recorded_at), id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
        }
        const rows = (
          await db.query<CallRow & { sort_at: Date }>(
            `SELECT *, COALESCE(occurred_at, recorded_at) AS sort_at FROM calls
              ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
              ORDER BY sort_at DESC, id DESC`,
            params,
          )
        ).rows;

        // Attribution and registry state are derived, so filtering on them happens after the query.
        const [attr, registeredAt] = await Promise.all([attributions(db, rows.map((r) => r.id)), governingRegisteredAt(db)]);
        const matching = rows.filter((r) => {
          const a = attr.get(r.id);
          if (q.attribution && a?.state !== q.attribution) return false;
          if (q.registry_state && registryState(iso(r.occurred_at), registeredAt) !== q.registry_state) return false;
          if (q.entity_id && !(a && a.state !== "conflicting" && a.entity_ids[0] === q.entity_id)) return false;
          return true;
        });
        const page = matching.slice(0, q.limit);
        const numbers = await numbersFor(db, page.map((r) => r.id));
        const last = page.at(-1);
        return {
          items: page.map((r) => toCall(r, numbers.get(r.id) ?? [], attr.get(r.id), registeredAt)),
          next_cursor: matching.length > q.limit && last ? encodeCursor(iso(last.sort_at), last.id) : null,
        };
      },
    );

    app.get(
      "/calls/:id",
      {
        schema: {
          tags: ["calls"],
          summary: "Get a call",
          description: "The ETag header carries the revision; send it back as If-Match to change the call.",
          security: [{ bearer: [] }],
          params: IdParams,
          response: { 200: Call, ...problemResponses("invalid_request", "unauthenticated", "not_found") },
        },
      },
      async (req, reply) => {
        const call = await loadCall(db, req.params.id);
        if (!call) throw new ApiError("not_found", "No call with this ID.");
        reply.header("etag", etag(call.revision));
        return call;
      },
    );

    app.post(
      "/calls",
      {
        schema: {
          tags: ["calls"],
          summary: "Create a call",
          description:
            "Safe to retry: the same ID and body returns the existing call with 200 instead of creating a second one. Responds with Location and ETag.",
          security: [{ bearer: [] }],
          body: CallCreate,
          response: {
            200: Call.describe("Already created by an earlier identical request."),
            201: Call.describe("Created."),
            ...problemResponses("invalid_request", "unauthenticated", "id_conflict"),
          },
        },
      },
      async (req, reply) => {
        const b = req.body;
        const outcome = await db.transaction(async (tx) => {
          if ((await claimId(tx, "calls", b.id, b)) === "replay") return "replay" as const;
          await tx.query(
            `INSERT INTO calls (id, occurred_at, occurred_precision, occurred_tz, recorded_at, direction, answered,
                                duration_seconds, caller_id_presented, intake_status, notes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              b.id,
              b.occurred_at,
              b.occurred_precision,
              b.occurred_tz,
              b.recorded_at ?? new Date().toISOString(),
              b.direction,
              b.answered,
              b.duration_seconds,
              b.caller_id_presented,
              b.intake_status,
              b.notes,
            ],
          );
          for (const n of b.numbers) {
            const norm = normalizeDisplayedNumber(n.raw_display);
            let phoneId: string | null = null;
            if (norm.kind === "number") {
              await tx.query("INSERT INTO phone_numbers (id, e164) VALUES ($1, $2) ON CONFLICT (e164) DO NOTHING", [newId(), norm.e164]);
              phoneId = (await tx.query<{ id: string }>("SELECT id FROM phone_numbers WHERE e164 = $1", [norm.e164])).rows[0]!.id;
            }
            await tx.query(
              "INSERT INTO call_numbers (id, call_id, phone_number_id, role, raw_display) VALUES ($1, $2, $3, $4, $5)",
              [newId(), b.id, phoneId, n.role, n.raw_display],
            );
          }
          return "new" as const;
        });
        const call = (await loadCall(db, b.id))!;
        reply
          .code(outcome === "new" ? 201 : 200)
          .header("location", `/calls/${call.id}`)
          .header("etag", etag(call.revision));
        return call;
      },
    );

    app.patch(
      "/calls/:id",
      {
        schema: {
          tags: ["calls"],
          summary: "Change a call",
          description:
            "Requires If-Match. If the call changed since that ETag, nothing is written and the 412 body carries the current call.",
          security: [{ bearer: [] }],
          params: IdParams,
          headers: IfMatchHeaders,
          body: CallPatch,
          response: {
            200: Call,
            ...problemResponses("invalid_request", "unauthenticated", "not_found", "stale_revision", "invalid_state", "precondition_required"),
          },
        },
      },
      async (req, reply) => {
        const expected = expectedRevision(req.headers["if-match"]);
        const id = req.params.id;
        const patch = req.body;
        await db.transaction(async (tx) => {
          const row = (await tx.query<CallRow>("SELECT * FROM calls WHERE id = $1 FOR UPDATE", [id])).rows[0];
          if (!row) throw new ApiError("not_found", "No call with this ID.");
          if (expected !== null && row.revision !== expected) {
            throw new ApiError("stale_revision", `The call is at revision ${row.revision}, not ${expected}.`, {
              current: await loadCall(tx, id),
            });
          }
          const occurredAt = "occurred_at" in patch ? patch.occurred_at : iso(row.occurred_at);
          const precision = patch.occurred_precision ?? row.occurred_precision;
          if ((occurredAt === null) !== (precision === "unknown")) {
            throw new ApiError("invalid_state", undefined, {
              issues: [
                {
                  path: "body/occurred_precision",
                  message: `occurred_at would be ${occurredAt === null ? "empty" : "set"} with occurred_precision ${precision}.`,
                },
              ],
            });
          }
          const keys = PATCHABLE.filter((k) => k in patch);
          await tx.query(
            `UPDATE calls SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")} WHERE id = $1`,
            [id, ...keys.map((k) => patch[k])],
          );
        });
        const call = (await loadCall(db, id))!;
        reply.header("etag", etag(call.revision));
        return call;
      },
    );

    app.delete(
      "/calls/:id",
      {
        schema: {
          tags: ["calls"],
          summary: "Delete a call",
          description:
            "Requires If-Match. Also deletes the call's numbers, observations, company links and any files linked only to it. Can't be undone.",
          security: [{ bearer: [] }],
          params: IdParams,
          headers: IfMatchHeaders,
          response: {
            204: z.null().describe("Deleted. No body."),
            ...problemResponses("invalid_request", "unauthenticated", "not_found", "stale_revision", "precondition_required"),
          },
        },
      },
      async (req, reply) => {
        const expected = expectedRevision(req.headers["if-match"]);
        const id = req.params.id;
        await db.transaction(async (tx) => {
          const row = (await tx.query<{ revision: number }>("SELECT revision FROM calls WHERE id = $1 FOR UPDATE", [id])).rows[0];
          if (!row) throw new ApiError("not_found", "No call with this ID.");
          if (expected !== null && row.revision !== expected) {
            throw new ApiError("stale_revision", `The call is at revision ${row.revision}, not ${expected}.`, {
              current: await loadCall(tx, id),
            });
          }
          await purgeCall(tx, id);
        });
        return reply.code(204).send(null);
      },
    );
  };
}

