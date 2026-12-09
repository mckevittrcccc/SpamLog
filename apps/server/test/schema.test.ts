import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import { newId } from "@spamlog/domain";
import { generateScenario, TABLE_ORDER } from "@spamlog/synth";
import { generateSql, insertDataset, migrate, MIGRATIONS_DIR, type SqlExecutor } from "../src/index.js";

async function freshDb(): Promise<PGlite> {
  const db = new PGlite();
  await migrate(db as unknown as SqlExecutor);
  return db;
}

async function expectSqlError(p: Promise<unknown>, pattern: RegExp) {
  await expect(p).rejects.toThrow(pattern);
}

describe("generated SQL", () => {
  it("committed migrations match the domain package (run `pnpm gen:sql` if this fails)", () => {
    const { types, triggers } = generateSql();
    expect(readFileSync(join(MIGRATIONS_DIR, "0001_generated_types.sql"), "utf8")).toBe(types);
    expect(readFileSync(join(MIGRATIONS_DIR, "0003_generated_triggers.sql"), "utf8")).toBe(triggers);
  });
});

describe("schema", () => {
  let db: PGlite;
  const { dataset } = generateScenario();

  beforeAll(async () => {
    db = await freshDb();
    await insertDataset(db as unknown as SqlExecutor, dataset as never, TABLE_ORDER);
  });

  it("migrations are idempotent", async () => {
    expect(await migrate(db as unknown as SqlExecutor)).toEqual([]);
  });

  it("loads the full synthetic scenario", async () => {
    const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM calls");
    expect(rows[0]?.n).toBe(50);
  });

  it("observations, assertions, evidence and custody are immutable", async () => {
    for (const table of ["observations", "assertions", "evidence", "custody_events"]) {
      await expectSqlError(db.query(`UPDATE ${table} SET id = id`), /immutable/);
      await expectSqlError(db.query(`DELETE FROM ${table}`), /immutable/);
    }
  });

  it("blobs cannot skip states", async () => {
    const { rows } = await db.query<{ sha256: string }>("SELECT sha256 FROM blobs WHERE state = 'verified' LIMIT 1");
    const sha = rows[0]!.sha256;
    await expectSqlError(
      db.query("UPDATE blobs SET state = 'backed_up' WHERE sha256 = $1", [sha]),
      /blob: transition verified → backed_up is not allowed/,
    );
    await db.query("UPDATE blobs SET state = 'preserved' WHERE sha256 = $1", [sha]);
    const after = await db.query<{ state: string; revision: number }>(
      "SELECT state, revision FROM blobs WHERE sha256 = $1",
      [sha],
    );
    expect(after.rows[0]).toEqual({ state: "preserved", revision: 2 });
  });

  it("a failed blob needs a reason", async () => {
    await expectSqlError(
      db.query("INSERT INTO blobs (sha256, size_bytes, state, storage_path) VALUES ($1, 1, 'failed', 'x')", [
        "a".repeat(64),
      ]),
      /blobs_failure_reason/,
    );
  });

  it("rejects malformed assertions", async () => {
    const callId = dataset.calls[0]!.id;
    const entityId = dataset.entities[0]!.id;
    const insert = (cols: Record<string, unknown>) => {
      const row = { id: newId(), object_entity_id: entityId, ...cols };
      const keys = Object.keys(row);
      return db.query(
        `INSERT INTO assertions (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`,
        Object.values(row),
      );
    };
    // used_by on a call
    await expectSqlError(
      insert({ relation: "used_by", subject_call_id: callId, basis: "user_suspicion", status: "unverified" }),
      /assertions_shape/,
    );
    // involved without a role
    await expectSqlError(
      insert({ relation: "involved", subject_call_id: callId, basis: "user_suspicion", status: "unverified" }),
      /assertions_shape/,
    );
    // a caller's claim marked verified
    await expectSqlError(
      insert({ relation: "caller_claimed_to_represent", subject_call_id: callId, basis: "caller_statement", status: "verified" }),
      /assertions_status_matches_basis/,
    );
    // entity related to itself
    await expectSqlError(
      insert({ relation: "same_as", subject_entity_id: entityId, basis: "user_suspicion", status: "unverified" }),
      /assertions_not_self/,
    );
  });

  it("an assertion can be superseded only once", async () => {
    const { rows } = await db.query<{ supersedes_id: string }>(
      "SELECT supersedes_id FROM assertions WHERE supersedes_id IS NOT NULL LIMIT 1",
    );
    const old = rows[0]!.supersedes_id;
    const src = await db.query<Record<string, unknown>>("SELECT * FROM assertions WHERE supersedes_id = $1", [old]);
    const row = { ...src.rows[0]!, id: newId() };
    const keys = Object.keys(row);
    await expectSqlError(
      db.query(
        `INSERT INTO assertions (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`,
        Object.values(row),
      ),
      /unique|duplicate/i,
    );
  });

  it("calls keep unknown time honest", async () => {
    await expectSqlError(
      db.query("INSERT INTO calls (id, occurred_at, occurred_precision) VALUES ($1, now(), 'unknown')", [newId()]),
      /calls_time_matches_precision/,
    );
    await db.query("INSERT INTO calls (id) VALUES ($1)", [newId()]);
  });

  it("merges are one level deep", async () => {
    const [a, b, c] = dataset.entities;
    await db.query("UPDATE entities SET merged_into_id = $1 WHERE id = $2", [a!.id, b!.id]);
    await expectSqlError(
      db.query("UPDATE entities SET merged_into_id = $1 WHERE id = $2", [b!.id, c!.id]),
      /itself merged/,
    );
    await expectSqlError(
      db.query("UPDATE entities SET merged_into_id = $1 WHERE id = $2", [c!.id, a!.id]),
      /re-point them first/,
    );
    await db.query("UPDATE entities SET merged_into_id = NULL WHERE id = $1", [b!.id]);
  });

  it("blob state changes follow the domain machine", async () => {
    const sha = "b".repeat(64);
    await db.query("INSERT INTO blobs (sha256, size_bytes, state, storage_path) VALUES ($1, 1, 'received', 'x')", [sha]);
    await expectSqlError(
      db.query("UPDATE blobs SET state = 'backed_up' WHERE sha256 = $1", [sha]),
      /blob: transition received → backed_up/,
    );
    await db.query("UPDATE blobs SET state = 'verified', verified_at = now() WHERE sha256 = $1", [sha]);
  });

  it("a correction stays about the same thing as the row it supersedes", async () => {
    const prev = dataset.observations[0]!;
    const b = dataset.calls.find((c) => c.id !== prev.call_id)!;
    const insertObs = (callId: string, kind: string) =>
      db.query("INSERT INTO observations (id, kind, call_id, source, supersedes_id) VALUES ($1, $2, $3, 'manual', $4)", [
        newId(), kind, callId, prev.id,
      ]);
    await expectSqlError(insertObs(b.id, prev.kind), /same kind and parent/);
    await expectSqlError(insertObs(prev.call_id!, prev.kind === "other" ? "statement" : "other"), /same kind and parent/);

    const asr = dataset.assertions.find((x) => x.subject_call_id !== null)!;
    const other = dataset.calls.find((c) => c.id !== asr.subject_call_id)!;
    await expectSqlError(
      db.query(
        `INSERT INTO assertions (id, relation, subject_call_id, object_entity_id, involved_role, basis, status, supersedes_id)
         SELECT $1, relation, $2, object_entity_id, involved_role, basis, status, id FROM assertions WHERE id = $3`,
        [newId(), other.id, asr.id],
      ),
      /same subject/,
    );
  });

  it("revocation is permanent and a pairing claim sets both columns", async () => {
    const id = newId();
    await db.query("INSERT INTO devices (id, name, token_sha256, revoked_at) VALUES ($1, 'lorem', $2, now())", [id, "0".repeat(64)]);
    await expectSqlError(db.query("UPDATE devices SET revoked_at = NULL WHERE id = $1", [id]), /is revoked/);
    await expectSqlError(
      db.query("INSERT INTO pairing_codes (code_sha256, created_by, expires_at, claimed_at) VALUES ($1, $2, now(), now())", [
        "1".repeat(64), id,
      ]),
      /pairing_codes_claim/,
    );
  });
});
