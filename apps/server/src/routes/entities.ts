import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  Entity,
  EntityCreate,
  EntityListQuery,
  EntityPage,
  EntityPatch,
  IdParams,
  IfMatchHeaders,
} from "@spamlog/api";
import { newId, type CallAttribution } from "@spamlog/domain";
import { iso, type Db, type Queryable } from "../db.js";
import { ApiError, problemResponses } from "../errors.js";
import { attributions, claimId, decodeCursor, encodeCursor, etag, expectedRevision, likePattern } from "../http.js";
import { purgeEntity } from "../purge.js";

type EntityRow = {
  id: string;
  kind: Entity["kind"];
  display_name: string;
  provisional: boolean;
  merged_into_id: string | null;
  notes: string;
  created_at: Date;
  revision: number;
};

async function aliasesFor(q: Queryable, ids: string[]) {
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  const r = await q.query<{ entity_id: string; alias: string }>(
    "SELECT entity_id, alias FROM entity_aliases WHERE entity_id = ANY($1) ORDER BY alias",
    [ids],
  );
  for (const a of r.rows) out.set(a.entity_id, [...(out.get(a.entity_id) ?? []), a.alias]);
  return out;
}

function countsFor(attr: Map<string, CallAttribution>) {
  const out = new Map<string, Entity["counts"]>();
  for (const a of attr.values()) {
    if (a.state !== "verified" && a.state !== "tentative") continue;
    const id = a.entity_ids[0]!;
    const c = out.get(id) ?? { calls: 0, verified: 0, tentative: 0 };
    c.calls += 1;
    c[a.state] += 1;
    out.set(id, c);
  }
  return out;
}

async function hydrate(q: Queryable, rows: EntityRow[]): Promise<Entity[]> {
  const [aliases, attr] = await Promise.all([aliasesFor(q, rows.map((r) => r.id)), attributions(q)]);
  const counts = countsFor(attr);
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    display_name: r.display_name,
    provisional: r.provisional,
    merged_into_id: r.merged_into_id,
    notes: r.notes,
    created_at: iso(r.created_at),
    revision: r.revision,
    aliases: aliases.get(r.id) ?? [],
    counts: counts.get(r.id) ?? { calls: 0, verified: 0, tentative: 0 },
  }));
}

async function loadEntity(q: Queryable, id: string): Promise<Entity | null> {
  const row = (await q.query<EntityRow>("SELECT * FROM entities WHERE id = $1", [id])).rows[0];
  return row ? (await hydrate(q, [row]))[0]! : null;
}

const PATCHABLE = ["kind", "display_name", "provisional", "notes"] as const;

export function entityRoutes(db: Db): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      "/entities",
      {
        schema: {
          tags: ["entities"],
          summary: "List entities",
          description: "Merged entities are hidden unless include_merged=true.",
          security: [{ bearer: [] }],
          querystring: EntityListQuery,
          response: { 200: EntityPage, ...problemResponses("invalid_request", "unauthenticated") },
        },
      },
      async (req) => {
        const q = req.query;
        const where: string[] = [];
        const params: unknown[] = [];
        if (!q.include_merged) where.push("e.merged_into_id IS NULL");
        if (q.q) {
          params.push(likePattern(q.q));
          where.push(
            `(e.display_name ILIKE $${params.length} OR EXISTS (SELECT 1 FROM entity_aliases a WHERE a.entity_id = e.id AND a.alias ILIKE $${params.length}))`,
          );
        }
        if (q.cursor) {
          const [key, id] = decodeCursor(q.cursor);
          params.push(key, id);
          where.push(`(lower(e.display_name), e.id) > ($${params.length - 1}, $${params.length}::uuid)`);
        }
        params.push(q.limit + 1);
        const rows = (
          await db.query<EntityRow & { sort_key: string }>(
            `SELECT e.*, lower(e.display_name) AS sort_key FROM entities e
              ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
              ORDER BY sort_key, e.id LIMIT $${params.length}`,
            params,
          )
        ).rows;
        const page = rows.slice(0, q.limit);
        const last = page.at(-1);
        return {
          items: await hydrate(db, page),
          next_cursor: rows.length > q.limit && last ? encodeCursor(last.sort_key, last.id) : null,
        };
      },
    );

    app.get(
      "/entities/:id",
      {
        schema: {
          tags: ["entities"],
          summary: "Get an entity",
          description: "A merged entity is still returned; follow merged_into_id to the one that absorbed it.",
          security: [{ bearer: [] }],
          params: IdParams,
          response: { 200: Entity, ...problemResponses("invalid_request", "unauthenticated", "not_found") },
        },
      },
      async (req, reply) => {
        const entity = await loadEntity(db, req.params.id);
        if (!entity) throw new ApiError("not_found", "No entity with this ID.");
        reply.header("etag", etag(entity.revision));
        return entity;
      },
    );

    app.post(
      "/entities",
      {
        schema: {
          tags: ["entities"],
          summary: "Create an entity",
          description: "Safe to retry, like creating a call. Aliases equal to the display name are dropped.",
          security: [{ bearer: [] }],
          body: EntityCreate,
          response: {
            200: Entity.describe("Already created by an earlier identical request."),
            201: Entity.describe("Created."),
            ...problemResponses("invalid_request", "unauthenticated", "id_conflict"),
          },
        },
      },
      async (req, reply) => {
        const b = req.body;
        const outcome = await db.transaction(async (tx) => {
          if ((await claimId(tx, "entities", b.id, b)) === "replay") return "replay" as const;
          await tx.query(
            "INSERT INTO entities (id, kind, display_name, provisional, notes) VALUES ($1, $2, $3, $4, $5)",
            [b.id, b.kind, b.display_name, b.provisional, b.notes],
          );
          for (const alias of new Set(b.aliases.filter((a) => a !== b.display_name))) {
            await tx.query("INSERT INTO entity_aliases (id, entity_id, alias) VALUES ($1, $2, $3)", [newId(), b.id, alias]);
          }
          return "new" as const;
        });
        const entity = (await loadEntity(db, b.id))!;
        reply
          .code(outcome === "new" ? 201 : 200)
          .header("location", `/entities/${entity.id}`)
          .header("etag", etag(entity.revision));
        return entity;
      },
    );

    app.patch(
      "/entities/:id",
      {
        schema: {
          tags: ["entities"],
          summary: "Change an entity",
          description: "Requires If-Match, like changing a call.",
          security: [{ bearer: [] }],
          params: IdParams,
          headers: IfMatchHeaders,
          body: EntityPatch,
          response: {
            200: Entity,
            ...problemResponses("invalid_request", "unauthenticated", "not_found", "stale_revision", "precondition_required"),
          },
        },
      },
      async (req, reply) => {
        const expected = expectedRevision(req.headers["if-match"]);
        const id = req.params.id;
        const patch = req.body;
        await db.transaction(async (tx) => {
          const row = (await tx.query<EntityRow>("SELECT revision FROM entities WHERE id = $1 FOR UPDATE", [id])).rows[0];
          if (!row) throw new ApiError("not_found", "No entity with this ID.");
          if (expected !== null && row.revision !== expected) {
            throw new ApiError("stale_revision", `The entity is at revision ${row.revision}, not ${expected}.`, {
              current: await loadEntity(tx, id),
            });
          }
          const keys = PATCHABLE.filter((k) => k in patch);
          await tx.query(
            `UPDATE entities SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")} WHERE id = $1`,
            [id, ...keys.map((k) => patch[k])],
          );
        });
        const entity = (await loadEntity(db, id))!;
        reply.header("etag", etag(entity.revision));
        return entity;
      },
    );

    app.delete(
      "/entities/:id",
      {
        schema: {
          tags: ["entities"],
          summary: "Delete an entity",
          description:
            "Requires If-Match. Also deletes its aliases and every assertion naming it, so calls linked only to it become unattributed. 422 while other entities are merged into it. Can't be undone.",
          security: [{ bearer: [] }],
          params: IdParams,
          headers: IfMatchHeaders,
          response: {
            204: z.null().describe("Deleted. No body."),
            ...problemResponses("invalid_request", "unauthenticated", "not_found", "stale_revision", "invalid_state", "precondition_required"),
          },
        },
      },
      async (req, reply) => {
        const expected = expectedRevision(req.headers["if-match"]);
        const id = req.params.id;
        await db.transaction(async (tx) => {
          const row = (await tx.query<{ revision: number }>("SELECT revision FROM entities WHERE id = $1 FOR UPDATE", [id])).rows[0];
          if (!row) throw new ApiError("not_found", "No entity with this ID.");
          if (expected !== null && row.revision !== expected) {
            throw new ApiError("stale_revision", `The entity is at revision ${row.revision}, not ${expected}.`, {
              current: await loadEntity(tx, id),
            });
          }
          await purgeEntity(tx, id);
        });
        return reply.code(204).send(null);
      },
    );
  };
}
