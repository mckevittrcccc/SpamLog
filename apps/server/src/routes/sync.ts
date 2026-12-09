import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { PULL_RECORD_TYPES, SyncPull, SyncPullQuery, SyncPush, SyncPushResult } from "@spamlog/api";
import type { Db } from "../db.js";
import { pullChanges } from "../pull.js";
import { problemResponses } from "../errors.js";
import { applyOp } from "../sync.js";

export function syncRoutes(db: Db): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      "/sync/push",
      {
        bodyLimit: 5 * 1024 * 1024,
        schema: {
          tags: ["sync"],
          summary: "Push queued device changes",
          description: [
            "Applies ops in order, each on its own. The response is 200 whenever the batch was read,",
            "with a result per op: `applied`, `duplicate` (already applied earlier, nothing done),",
            "`conflict` (stale base_revision; the problem's `current` holds the server row) or `rejected`.",
            "Processing stops at the first op that is not applied, because later ops usually depend on it;",
            "the device keeps those queued and sends them next time.",
          ].join(" "),
          security: [{ bearer: [] }],
          body: SyncPush,
          response: { 200: SyncPushResult, ...problemResponses("invalid_request", "unauthenticated") },
        },
      },
      async (req) => {
        const results = [];
        for (const op of req.body.ops) {
          const result = await applyOp(db, req.deviceId!, op);
          results.push(result);
          if (result.status !== "applied" && result.status !== "duplicate") return { results, stopped: true };
        }
        return { results, stopped: false };
      },
    );

    app.get(
      "/sync/pull",
      {
        schema: {
          tags: ["sync"],
          summary: "Pull changes made elsewhere",
          description: [
            "Changes to records since `after`, oldest first: inserts and edits as `upsert` with the current row,",
            "and deletions as `delete`. Changes this device pushed itself are left out.",
            `Record types: ${PULL_RECORD_TYPES.join(", ")}.`,
          ].join(" "),
          security: [{ bearer: [] }],
          querystring: SyncPullQuery,
          response: { 200: SyncPull, ...problemResponses("invalid_request", "unauthenticated") },
        },
      },
      async (req) => pullChanges(db, req.deviceId!, req.query.after, req.query.limit),
    );
  };
}
