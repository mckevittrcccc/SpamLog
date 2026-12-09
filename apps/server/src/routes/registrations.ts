import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { DncRegistration, DncRegistrationCreate, DncRegistrationList, IdParams } from "@spamlog/api";
import { effectiveAt } from "@spamlog/domain";
import { iso, type Db, type Queryable } from "../db.js";
import { ApiError, problemResponses } from "../errors.js";
import { claimId } from "../http.js";

type Row = { id: string; phone_display: string; registered_at: Date; notes: string; created_at: Date };

function toRegistration(r: Row): DncRegistration {
  const registered = iso(r.registered_at);
  return {
    id: r.id,
    phone_display: r.phone_display,
    registered_at: registered,
    effective_at: effectiveAt(registered),
    notes: r.notes,
    created_at: iso(r.created_at),
  };
}

async function load(q: Queryable, id: string) {
  const row = (await q.query<Row>("SELECT * FROM dnc_registrations WHERE id = $1", [id])).rows[0];
  return row ? toRegistration(row) : null;
}

export function registrationRoutes(db: Db): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      "/dnc-registrations",
      {
        schema: {
          tags: ["registry"],
          summary: "List Do Not Call registrations",
          description: "Oldest first. The first one sets every call's registry_state.",
          security: [{ bearer: [] }],
          response: { 200: DncRegistrationList, ...problemResponses("unauthenticated") },
        },
      },
      async () => {
        const rows = (await db.query<Row>("SELECT * FROM dnc_registrations ORDER BY registered_at, id")).rows;
        return { items: rows.map(toRegistration) };
      },
    );

    app.post(
      "/dnc-registrations",
      {
        schema: {
          tags: ["registry"],
          summary: "Record a Do Not Call registration",
          security: [{ bearer: [] }],
          body: DncRegistrationCreate,
          response: {
            200: DncRegistration.describe("Already recorded by an earlier identical request."),
            201: DncRegistration.describe("Recorded."),
            ...problemResponses("invalid_request", "unauthenticated", "id_conflict"),
          },
        },
      },
      async (req, reply) => {
        const b = req.body;
        const outcome = await db.transaction(async (tx) => {
          if ((await claimId(tx, "dnc_registrations", b.id, b)) === "replay") return "replay" as const;
          await tx.query("INSERT INTO dnc_registrations (id, phone_display, registered_at, notes) VALUES ($1, $2, $3, $4)", [
            b.id,
            b.phone_display,
            b.registered_at,
            b.notes,
          ]);
          return "new" as const;
        });
        reply.code(outcome === "new" ? 201 : 200).header("location", `/dnc-registrations/${b.id}`);
        return (await load(db, b.id))!;
      },
    );

    app.delete(
      "/dnc-registrations/:id",
      {
        schema: {
          tags: ["registry"],
          summary: "Delete a Do Not Call registration",
          description: "Calls are re-tagged against whichever registration is earliest afterwards.",
          security: [{ bearer: [] }],
          params: IdParams,
          response: {
            204: z.null().describe("Deleted. No body."),
            ...problemResponses("invalid_request", "unauthenticated", "not_found"),
          },
        },
      },
      async (req, reply) => {
        const r = await db.query("DELETE FROM dnc_registrations WHERE id = $1", [req.params.id]);
        if ((r.affectedRows ?? 0) === 0) throw new ApiError("not_found", "No registration with this ID.");
        return reply.code(204).send(null);
      },
    );
  };
}
