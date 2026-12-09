import { z } from "zod";
import { attributeCalls, type Assertion, type CallAttribution } from "@spamlog/domain";
import { sha256, stableStringify, type Queryable } from "./db.js";
import { ApiError } from "./errors.js";

// Helpers shared by the resource routes.

export const etag = (revision: number) => `"${revision}"`;

/**
 * Reads If-Match. Returns the expected revision, or null for `*` (any
 * revision). Missing is 428 so a client can't overwrite blindly by accident.
 */
export function expectedRevision(header: string | undefined): number | null {
  if (header === undefined) throw new ApiError("precondition_required", "Send If-Match with the ETag from your last read.");
  const value = header.trim();
  if (value === "*") return null;
  const m = /^(?:W\/)?"(\d+)"$/.exec(value);
  if (!m) {
    throw new ApiError("invalid_request", undefined, {
      issues: [{ path: "headers/if-match", message: 'Expected an ETag like "3" or *.' }],
    });
  }
  return Number(m[1]);
}

const CursorShape = z.tuple([z.string(), z.string()]);

/** Opaque keyset cursor: the sort key and ID of the last item on the page. */
export const encodeCursor = (key: string, id: string) => Buffer.from(JSON.stringify([key, id])).toString("base64url");

export function decodeCursor(cursor: string): [string, string] {
  try {
    return CursorShape.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    throw new ApiError("invalid_request", undefined, {
      issues: [{ path: "querystring/cursor", message: "Not a cursor from this API." }],
    });
  }
}

/**
 * Idempotent create: same ID and same body → "replay" (200 with the record);
 * same ID, different body, or an ID that exists without a receipt → 409.
 */
const RECORD_NOUN = {
  calls: "call",
  entities: "entity",
  dnc_registrations: "registration",
  observations: "observation",
  assertions: "assertion",
  evidence: "file record",
} as const;

/** The earliest Do Not Call registration's time, which governs every call's registry state. */
export async function governingRegisteredAt(q: Queryable): Promise<string | null> {
  const r = await q.query<{ registered_at: Date }>("SELECT registered_at FROM dnc_registrations ORDER BY registered_at LIMIT 1");
  return r.rows[0] ? r.rows[0].registered_at.toISOString() : null;
}

export async function claimId(
  tx: Queryable,
  recordType: keyof typeof RECORD_NOUN,
  id: string,
  body: unknown,
): Promise<"new" | "replay"> {
  const hash = sha256(stableStringify(body));
  const receipt = await tx.query<{ body_sha256: string }>(
    "SELECT body_sha256 FROM create_receipts WHERE record_type = $1 AND record_id = $2",
    [recordType, id],
  );
  const previous = receipt.rows[0];
  if (previous) {
    if (previous.body_sha256 === hash) return "replay";
    throw new ApiError("id_conflict", `A different ${RECORD_NOUN[recordType]} was already created with this ID.`);
  }
  const exists = await tx.query(`SELECT 1 FROM ${recordType} WHERE id = $1`, [id]);
  if (exists.rows.length > 0) throw new ApiError("id_conflict", "This ID is already in use.");
  await tx.query("INSERT INTO create_receipts (record_type, record_id, body_sha256) VALUES ($1, $2, $3)", [recordType, id, hash]);
  return "new";
}

type AssertionLite = Pick<Assertion, "id" | "relation" | "subject_call_id" | "object_entity_id" | "involved_role" | "status" | "supersedes_id">;

/** Current attribution for the given calls (or every call). */
export async function attributions(q: Queryable, callIds?: string[]): Promise<Map<string, CallAttribution>> {
  const ids = callIds ?? (await q.query<{ id: string }>("SELECT id FROM calls")).rows.map((r) => r.id);
  const [assertions, entities] = await Promise.all([
    q.query<AssertionLite>(
      "SELECT id, relation, subject_call_id, object_entity_id, involved_role, status, supersedes_id FROM assertions WHERE subject_call_id IS NOT NULL",
    ),
    q.query<{ id: string; merged_into_id: string | null }>("SELECT id, merged_into_id FROM entities"),
  ]);
  return attributeCalls(ids, assertions.rows, new Map(entities.rows.map((e) => [e.id, e])));
}

/** Escapes LIKE wildcards in user text. */
export const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
