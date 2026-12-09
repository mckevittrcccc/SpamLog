import { randomInt } from "node:crypto";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { DeviceToken, Pairing, PairingClaim } from "@spamlog/api";
import { createDevice } from "../auth.js";
import { iso, sha256, type Db } from "../db.js";
import { ApiError, problemResponses } from "../errors.js";

// Pairing lets a phone get its own token without typing one: a signed-in
// client asks for a short code, the phone sends the code back once.

const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // no 0/O, 1/I/L
const TTL_MINUTES = 10;

const normalize = (code: string) => code.toUpperCase().replace(/[^0-9A-Z]/g, "");

/** Authenticated: issue a code. */
export function pairingIssueRoutes(db: Db, serverUrls: readonly string[]): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      "/pairings",
      {
        schema: {
          tags: ["devices"],
          summary: "Issue a pairing code",
          description: `The code works once, for ${TTL_MINUTES} minutes.`,
          security: [{ bearer: [] }],
          response: { 201: Pairing, ...problemResponses("unauthenticated") },
        },
      },
      async (req, reply) => {
        const raw = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
        const r = await db.query<{ expires_at: Date }>(
          `INSERT INTO pairing_codes (code_sha256, created_by, expires_at)
           VALUES ($1, $2, now() + interval '${TTL_MINUTES} minutes') RETURNING expires_at`,
          [sha256(raw), req.deviceId],
        );
        reply.code(201);
        return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expires_at: iso(r.rows[0]!.expires_at), server_urls: [...serverUrls] };
      },
    );
  };
}

/** Unauthenticated: trade a code for a token. */
export function pairingClaimRoutes(db: Db): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      "/pairings/claim",
      {
        schema: {
          tags: ["devices"],
          summary: "Trade a pairing code for a device token",
          description: "No token needed. An unknown, used or expired code is 401.",
          body: PairingClaim,
          response: { 201: DeviceToken, ...problemResponses("invalid_request", "unauthenticated") },
        },
      },
      async (req, reply) => {
        const hash = sha256(normalize(req.body.code));
        const name = req.body.device_name;
        const device = await db.transaction(async (tx) => {
          const code = await tx.query(
            "SELECT 1 FROM pairing_codes WHERE code_sha256 = $1 AND claimed_at IS NULL AND expires_at > now() FOR UPDATE",
            [hash],
          );
          if (code.rows.length === 0) throw new ApiError("unauthenticated", "The code is unknown, already used or expired.");
          await tx.query("UPDATE devices SET revoked_at = now() WHERE name = $1 AND revoked_at IS NULL", [name]);
          const created = await createDevice(tx, name);
          await tx.query("UPDATE pairing_codes SET claimed_at = now(), claimed_device_id = $2 WHERE code_sha256 = $1", [hash, created.id]);
          return created;
        });
        reply.code(201);
        return { device_id: device.id, token: device.token };
      },
    );
  };
}
