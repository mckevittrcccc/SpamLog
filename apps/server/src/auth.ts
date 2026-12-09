import { randomBytes } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { newId } from "@spamlog/domain";
import { sha256, type Db, type Queryable } from "./db.js";
import { ApiError } from "./errors.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Set by requireToken on authenticated routes. */
    deviceId?: string;
  }
}

// Each client gets its own bearer token. Requests carry it; the server keeps
// only its hash, so a leaked database does not leak working tokens, and one
// device can be revoked without touching the others.

export type Device = { id: string; name: string; created_at: Date; revoked_at: Date | null };

export async function createDevice(db: Queryable, name: string): Promise<{ id: string; token: string }> {
  const token = `slt_${randomBytes(32).toString("base64url")}`;
  const id = newId();
  await db.query("INSERT INTO devices (id, name, token_sha256) VALUES ($1, $2, $3)", [id, name, sha256(token)]);
  return { id, token };
}

export async function revokeDevice(db: Queryable, name: string): Promise<boolean> {
  const r = await db.query("UPDATE devices SET revoked_at = now() WHERE name = $1 AND revoked_at IS NULL", [name]);
  return (r.affectedRows ?? 0) > 0;
}

export async function listDevices(db: Queryable): Promise<Device[]> {
  const r = await db.query<Device>("SELECT id, name, created_at, revoked_at FROM devices ORDER BY created_at");
  return r.rows;
}

/** onRequest hook: rejects anything without a live token. */
export function requireToken(db: Db) {
  return async (req: FastifyRequest) => {
    const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
    if (!match) throw new ApiError("unauthenticated", "Send Authorization: Bearer <token>.");
    const r = await db.query<{ id: string }>(
      "SELECT id FROM devices WHERE token_sha256 = $1 AND revoked_at IS NULL",
      [sha256(match[1]!)],
    );
    const device = r.rows[0];
    if (!device) throw new ApiError("unauthenticated", "Token is unknown or revoked.");
    req.deviceId = device.id;
  };
}
