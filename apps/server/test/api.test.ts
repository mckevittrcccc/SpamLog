import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "@spamlog/domain";
import { generateScenario, TABLE_ORDER } from "@spamlog/synth";
import { buildApp } from "../src/app.js";
import { createDevice, revokeDevice } from "../src/auth.js";
import { openDatabase, type Db } from "../src/db.js";
import { storeBytes } from "../src/blobs.js";
import { acceptEnvToken, envToken } from "../src/envtoken.js";
import { writeFileSync } from "node:fs";
import { insertDataset } from "../src/load-dataset.js";
import { uploadSyntheticFiles } from "../src/mock.js";
import type { SqlExecutor } from "../src/migrations.js";
import { OPENAPI_PATH, renderOpenApi } from "../src/openapi.js";
import { conformingClient, documentedOperations, exercised, requestProblems, spec } from "./contract.js";
import { SYNC_RECORD_TYPES } from "@spamlog/api";

const { dataset, truth, files } = generateScenario();
const scratch = mkdtempSync(join(tmpdir(), "spamlog-test-"));
const dirs = { root: join(scratch, "store"), backup: join(scratch, "backup") };
let db: Db;
let app: Awaited<ReturnType<typeof buildApp>>;
let api: ReturnType<typeof conformingClient>;
let token: string;

beforeAll(async () => {
  db = await openDatabase();
  const rows = await uploadSyntheticFiles(db, dirs, dataset as unknown as Record<string, readonly unknown[]>, files);
  await insertDataset(db as unknown as SqlExecutor, rows as never, TABLE_ORDER);
  token = (await createDevice(db, "test")).token;
  app = await buildApp({ db, blobs: dirs });
  await app.blobStore.idle();
  api = conformingClient((o) => app.inject(o), token);
});

afterAll(async () => {
  await app.close();
  await db.close();
});

const newCall = (over: Record<string, unknown> = {}) => ({
  id: newId(),
  occurred_at: "2026-11-02T15:04:00.000Z",
  occurred_precision: "exact",
  occurred_tz: "America/Chicago",
  answered: "answered",
  numbers: [{ role: "displayed", raw_display: "(214) 555-0199" }],
  ...over,
});

describe("openapi.json", () => {
  it("is current (run `pnpm gen:openapi` if this fails)", async () => {
    expect(readFileSync(OPENAPI_PATH, "utf8")).toBe(await renderOpenApi());
  });
});

describe("auth", () => {
  it("health needs no token", async () => {
    const r = await api("GET", "/health", { auth: false });
    expect(r.statusCode).toBe(200);
  });

  it("rejects a missing, unknown or revoked token with a Bearer challenge", async () => {
    const missing = await api("GET", "/calls", { auth: false });
    expect(missing.statusCode).toBe(401);
    expect(missing.headers["www-authenticate"]).toMatch(/^Bearer/);
    expect(missing.json().type).toBe("urn:spamlog:problem:unauthenticated");

    const unknown = await api("GET", "/calls", { auth: false, headers: { authorization: "Bearer slt_nope" } });
    expect(unknown.statusCode).toBe(401);

    const other = await createDevice(db, "short-lived");
    const before = await app.inject({ method: "GET", url: "/calls", headers: { authorization: `Bearer ${other.token}` } });
    expect(before.statusCode).toBe(200);
    await revokeDevice(db, "short-lived");
    const after = await api("GET", "/calls", { auth: false, headers: { authorization: `Bearer ${other.token}` } });
    expect(after.statusCode).toBe(401);
  });

  it("every operation except health requires a token", async () => {
    for (const [path, ops] of Object.entries(spec.paths)) {
      for (const method of Object.keys(ops)) {
        if (path === "/health" || path === "/pairings/claim") continue;
        const r = await api(method.toUpperCase() as "GET", path.replace("{id}", newId()), { auth: false, body: method === "get" ? undefined : {} });
        expect(r.statusCode, `${method} ${path}`).toBe(401);
      }
    }
  });

  it("checks auth before validation", async () => {
    const r = await api("GET", "/calls?limit=0", { auth: false });
    expect(r.statusCode).toBe(401);
  });

  it("unknown routes are problem responses too", async () => {
    const r = await app.inject({ method: "GET", url: "/nope", headers: { authorization: `Bearer ${token}` } });
    expect(r.statusCode).toBe(404);
    expect(r.headers["content-type"]).toMatch(/^application\/problem\+json/);
  });
});

describe("GET /calls", () => {
  it("pages through every call newest first without repeats", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r = await api("GET", `/calls?limit=20${cursor ? `&cursor=${cursor}` : ""}`);
      expect(r.statusCode).toBe(200);
      const body = r.json();
      seen.push(...body.items.map((c: { id: string }) => c.id));
      cursor = body.next_cursor;
      pages += 1;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(dataset.calls.length);
    expect(new Set(seen).size).toBe(dataset.calls.length);
  });

  it("filters by computed attribution and by entity", async () => {
    const un = (await api("GET", "/calls?attribution=unattributed&limit=200")).json();
    expect(un.items.map((c: { id: string }) => c.id).sort()).toEqual([...truth.unresolvedCallIds].sort());

    const entityId = truth.recurringEntityIds[0]!;
    const forEntity = (await api("GET", `/calls?entity_id=${entityId}`)).json();
    expect(forEntity.items).toHaveLength(5);
    for (const c of forEntity.items) expect(c.attribution.entity_ids).toEqual([entityId]);
  });

  it("date filters exclude calls with unknown time", async () => {
    const all = (await api("GET", "/calls?occurred_after=2000-01-01T00:00:00Z&limit=200")).json();
    expect(all.items.length).toBe(dataset.calls.filter((c) => c.occurred_at !== null).length);
  });

  it("rejects bad query values with located issues", async () => {
    const r = await api("GET", "/calls?limit=0&color=red");
    expect(r.statusCode).toBe(400);
    const paths = r.json().issues.map((i: { path: string }) => i.path);
    expect(paths.some((p: string) => p.startsWith("querystring"))).toBe(true);

    const bad = await api("GET", "/calls?cursor=garbage");
    expect(bad.statusCode).toBe(400);
    expect(bad.json().issues[0].path).toBe("querystring/cursor");
  });
});

describe("GET /calls/{id}", () => {
  it("returns the call with its revision as ETag", async () => {
    const id = dataset.calls[0]!.id;
    const r = await api("GET", `/calls/${id}`);
    expect(r.statusCode).toBe(200);
    expect(r.headers.etag).toBe(`"${r.json().revision}"`);
  });

  it("404 for an unknown ID, 400 for a malformed one", async () => {
    expect((await api("GET", `/calls/${newId()}`)).statusCode).toBe(404);
    expect((await api("GET", "/calls/12")).statusCode).toBe(400);
  });
});

describe("POST /calls", () => {
  it("creates with Location and ETag, and normalizes numbers", async () => {
    const body = newCall();
    const r = await api("POST", "/calls", { body });
    expect(r.statusCode).toBe(201);
    expect(r.headers.location).toBe(`/calls/${body.id}`);
    expect(r.headers.etag).toBe('"1"');
    expect(r.json().numbers).toEqual([{ role: "displayed", raw_display: "(214) 555-0199", e164: "+12145550199" }]);
    expect(r.json().attribution).toEqual({ state: "unattributed", entity_ids: [] });
  });

  it("a retried create returns the same call with 200 and creates nothing new", async () => {
    const body = newCall();
    const first = await api("POST", "/calls", { body });
    const retry = await api("POST", "/calls", { body });
    expect(first.statusCode).toBe(201);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual(first.json());
    const n = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM call_numbers WHERE call_id = $1", [body.id])).rows[0]!.n;
    expect(n).toBe(1);
  });

  it("the same ID with a different body is a conflict", async () => {
    const body = newCall();
    await api("POST", "/calls", { body });
    const r = await api("POST", "/calls", { body: { ...body, notes: "changed" } });
    expect(r.statusCode).toBe(409);
    expect((await api("POST", "/calls", { body: newCall({ id: dataset.calls[0]!.id }) })).statusCode).toBe(409);
  });

  it("rejects inconsistent time fields and unknown fields", async () => {
    const r = await api("POST", "/calls", { body: newCall({ occurred_precision: "unknown" }) });
    expect(r.statusCode).toBe(400);
    expect(r.json().issues[0].path).toBe("body/occurred_precision");
    expect((await api("POST", "/calls", { body: newCall({ caller_name: "x" }) })).statusCode).toBe(400);
  });

  it("accepts a call with nothing known", async () => {
    const r = await api("POST", "/calls", { body: { id: newId() } });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ occurred_at: null, occurred_precision: "unknown", answered: "unknown", numbers: [] });
  });

  it("malformed JSON is a problem response, not a crash", async () => {
    const r = await api("POST", "/calls", { body: "{", headers: { "content-type": "application/json" } });
    expect(r.statusCode).toBe(400);
  });
});

describe("PATCH /calls/{id}", () => {
  async function created() {
    const body = newCall();
    const r = await api("POST", "/calls", { body });
    return { id: body.id, etag: r.headers.etag as string };
  }

  it("requires If-Match", async () => {
    const { id } = await created();
    const r = await api("PATCH", `/calls/${id}`, { body: { notes: "x" } });
    expect(r.statusCode).toBe(428);
  });

  it("applies a change against the current revision and returns the new ETag", async () => {
    const { id, etag } = await created();
    const r = await api("PATCH", `/calls/${id}`, { body: { notes: "first edit" }, headers: { "if-match": etag } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ notes: "first edit", revision: 2 });
    expect(r.headers.etag).toBe('"2"');
  });

  it("refuses a stale ETag and hands back the current call", async () => {
    const { id, etag } = await created();
    await api("PATCH", `/calls/${id}`, { body: { notes: "phone" }, headers: { "if-match": etag } });
    const r = await api("PATCH", `/calls/${id}`, { body: { notes: "web" }, headers: { "if-match": etag } });
    expect(r.statusCode).toBe(412);
    expect(r.json().current).toMatchObject({ notes: "phone", revision: 2 });
    const now = (await api("GET", `/calls/${id}`)).json();
    expect(now.notes).toBe("phone");
  });

  it("422 when the result would break the time rule; nothing is written", async () => {
    const { id, etag } = await created();
    const r = await api("PATCH", `/calls/${id}`, { body: { occurred_at: null }, headers: { "if-match": etag } });
    expect(r.statusCode).toBe(422);
    expect((await api("GET", `/calls/${id}`)).json().revision).toBe(1);
    const ok = await api("PATCH", `/calls/${id}`, {
      body: { occurred_at: null, occurred_precision: "unknown" },
      headers: { "if-match": etag },
    });
    expect(ok.statusCode).toBe(200);
  });

  it("If-Match * skips the revision check; malformed If-Match is 400; empty patch is 400", async () => {
    const { id } = await created();
    expect((await api("PATCH", `/calls/${id}`, { body: { notes: "any" }, headers: { "if-match": "*" } })).statusCode).toBe(200);
    expect((await api("PATCH", `/calls/${id}`, { body: { notes: "x" }, headers: { "if-match": "3" } })).statusCode).toBe(400);
    expect((await api("PATCH", `/calls/${id}`, { body: {}, headers: { "if-match": "*" } })).statusCode).toBe(400);
  });

  it("404 for an unknown call", async () => {
    const r = await api("PATCH", `/calls/${newId()}`, { body: { notes: "x" }, headers: { "if-match": '"1"' } });
    expect(r.statusCode).toBe(404);
  });
});

describe("entities", () => {
  it("lists alphabetically with per-entity counts, paging by cursor", async () => {
    const first = (await api("GET", "/entities?limit=5")).json();
    expect(first.items).toHaveLength(5);
    const names = first.items.map((e: { display_name: string }) => e.display_name.toLowerCase());
    expect([...names].sort()).toEqual(names);
    const second = (await api("GET", `/entities?limit=5&cursor=${first.next_cursor}`)).json();
    expect(second.items[0].display_name.toLowerCase() >= names.at(-1)).toBe(true);

    const recurring = await api("GET", `/entities/${truth.recurringEntityIds[0]}`);
    expect(recurring.json().counts.calls).toBe(5);
  });

  it("searches names and aliases case-insensitively", async () => {
    const alias = dataset.entity_aliases[0]!;
    const r = (await api("GET", `/entities?q=${encodeURIComponent(alias.alias.toUpperCase())}`)).json();
    expect(r.items.map((e: { id: string }) => e.id)).toContain(alias.entity_id);
    const wild = (await api("GET", "/entities?q=%25")).json();
    expect(wild.items).toEqual([]);
  });

  it("hides merged entities unless asked", async () => {
    const [a, b] = dataset.entities;
    await db.query("UPDATE entities SET merged_into_id = $1 WHERE id = $2", [a!.id, b!.id]);
    const hidden = (await api("GET", "/entities?limit=200")).json();
    expect(hidden.items.map((e: { id: string }) => e.id)).not.toContain(b!.id);
    const shown = (await api("GET", "/entities?limit=200&include_merged=true")).json();
    expect(shown.items.map((e: { id: string }) => e.id)).toContain(b!.id);
    expect((await api("GET", `/entities/${b!.id}`)).json().merged_into_id).toBe(a!.id);
    await db.query("UPDATE entities SET merged_into_id = NULL WHERE id = $1", [b!.id]);
  });

  it("create is idempotent, patch needs If-Match, stale is 412", async () => {
    const body = { id: newId(), kind: "business", display_name: "Lorem Ipsum LLC", aliases: ["Lorem", "Lorem", "Lorem Ipsum LLC"] };
    const created = await api("POST", "/entities", { body });
    expect(created.statusCode).toBe(201);
    expect(created.json().aliases).toEqual(["Lorem"]);
    expect((await api("POST", "/entities", { body })).statusCode).toBe(200);
    expect((await api("POST", "/entities", { body: { ...body, kind: "other" } })).statusCode).toBe(409);
    expect((await api("POST", "/entities", { body: { ...body, id: newId(), display_name: " " } })).statusCode).toBe(400);

    const etag = created.headers.etag as string;
    expect((await api("PATCH", `/entities/${body.id}`, { body: { provisional: false } })).statusCode).toBe(428);
    const patched = await api("PATCH", `/entities/${body.id}`, { body: { provisional: false }, headers: { "if-match": etag } });
    expect(patched.json()).toMatchObject({ provisional: false, revision: 2 });
    const stale = await api("PATCH", `/entities/${body.id}`, { body: { notes: "x" }, headers: { "if-match": etag } });
    expect(stale.statusCode).toBe(412);
    expect(stale.json().current.revision).toBe(2);
    expect((await api("GET", `/entities/${newId()}`)).statusCode).toBe(404);
    expect((await api("PATCH", `/entities/${newId()}`, { body: { notes: "x" }, headers: { "if-match": "*" } })).statusCode).toBe(404);
    expect((await api("GET", "/entities/nope")).statusCode).toBe(400);
    expect((await api("PATCH", `/entities/${body.id}`, { body: { kind: "spaceship" }, headers: { "if-match": "*" } })).statusCode).toBe(400);
    expect((await api("GET", "/entities?limit=999")).statusCode).toBe(400);
  });
});

describe("history under a call", () => {
  it("lists observations, assertions and evidence with active flags", async () => {
    const callId = truth.correctedCallIds[0]!;
    const a = (await api("GET", `/calls/${callId}/assertions`)).json();
    expect(a.items).toHaveLength(2);
    expect(a.items.filter((x: { active: boolean }) => x.active)).toHaveLength(1);
    expect(a.items.find((x: { active: boolean }) => x.active).object_entity_id).toBe(truth.recurringEntityIds[2]);

    const withFile = dataset.evidence_links[0]!.call_id!;
    const ev = (await api("GET", `/calls/${withFile}/evidence`)).json();
    expect(ev.items.length).toBeGreaterThan(0);
    for (const e of ev.items) expect(e.sha256).toMatch(/^[0-9a-f]{64}$/);

    const obsCall = dataset.observations[0]!.call_id!;
    const obs = (await api("GET", `/calls/${obsCall}/observations`)).json();
    expect(obs.items.length).toBeGreaterThan(0);
  });

  it("404 and 400 for each history list", async () => {
    for (const sub of ["observations", "assertions", "evidence"]) {
      expect((await api("GET", `/calls/${newId()}/${sub}`)).statusCode).toBe(404);
      expect((await api("GET", `/calls/nope/${sub}`)).statusCode).toBe(400);
    }
  });
});

describe("findings", () => {
  it("finds the three recurring entities at the default threshold", async () => {
    const r = (await api("GET", "/findings")).json();
    expect(r.items.map((f: { entity_id: string }) => f.entity_id).sort()).toEqual([...truth.recurringEntityIds].sort());
    expect((await api("GET", "/findings?threshold=6")).json().items).toEqual([]);
    expect((await api("GET", "/findings?threshold=1")).statusCode).toBe(400);
  });
});

describe("sync", () => {
  const callRow = (id = newId()) => ({
    id,
    occurred_at: "2026-11-03T16:00:00.000Z",
    occurred_precision: "exact",
    occurred_tz: "America/Chicago",
    recorded_at: "2026-11-03T16:05:00.000Z",
    direction: "incoming",
    answered: "answered",
    duration_seconds: null,
    caller_id_presented: "yes",
    intake_status: "draft",
    notes: "",
    revision: 1,
  });
  const op = (o: Record<string, unknown>): Record<string, unknown> => ({ op_id: newId(), base_revision: null, payload: {}, ...o });
  const push = (ops: unknown[]) => api("POST", "/sync/push", { body: { ops } });

  it("applies inserts and updates in order and recognizes a resent op", async () => {
    const row = callRow();
    const insert = op({ op: "insert", record_type: "calls", record_id: row.id, payload: row });
    const patch = op({ op: "update", record_type: "calls", record_id: row.id, base_revision: 1, payload: { intake_status: "complete", notes: "from phone" } });
    const first = (await push([insert, patch])).json();
    expect(first).toEqual({ stopped: false, results: [{ op_id: insert.op_id, status: "applied" }, { op_id: patch.op_id, status: "applied" }] });
    expect((await api("GET", `/calls/${row.id}`)).json()).toMatchObject({ notes: "from phone", revision: 2 });

    const again = (await push([insert, patch])).json();
    expect(again.results.map((r: { status: string }) => r.status)).toEqual(["duplicate", "duplicate"]);
  });

  it("stops at a stale revision and returns the server row", async () => {
    const row = callRow();
    await push([op({ op: "insert", record_type: "calls", record_id: row.id, payload: row })]);
    const etag = (await api("GET", `/calls/${row.id}`)).headers.etag as string;
    await api("PATCH", `/calls/${row.id}`, { body: { notes: "edited on the web" }, headers: { "if-match": etag } });

    const stale = op({ op: "update", record_type: "calls", record_id: row.id, base_revision: 1, payload: { notes: "edited on the phone" } });
    const after = op({ op: "update", record_type: "calls", record_id: row.id, base_revision: 2, payload: { notes: "x" } });
    const r = (await push([stale, after])).json();
    expect(r.stopped).toBe(true);
    expect(r.results).toHaveLength(1);
    expect(r.results[0]).toMatchObject({ status: "conflict", problem: { type: "urn:spamlog:problem:stale-revision" } });
    expect(r.results[0].problem.current.notes).toBe("edited on the web");
  });

  it("rejects invalid rows, missing references and disallowed columns", async () => {
    const bad = op({ op: "insert", record_type: "calls", record_id: newId(), payload: { ...callRow(), occurred_precision: "unknown" } });
    expect((await push([bad])).json().results[0].status).toBe("rejected");

    const orphan = op({
      op: "insert",
      record_type: "call_numbers",
      record_id: newId(),
      payload: { id: "", call_id: newId(), phone_number_id: null, role: "displayed", raw_display: "x" },
    });
    orphan.payload = { ...(orphan.payload as object), id: orphan.record_id };
    const r = (await push([orphan])).json().results[0];
    expect(r).toMatchObject({ status: "rejected", problem: { type: "urn:spamlog:problem:invalid-state" } });

    const row = callRow();
    await push([op({ op: "insert", record_type: "calls", record_id: row.id, payload: row })]);
    const sneaky = op({ op: "update", record_type: "calls", record_id: row.id, payload: { revision: 99 } });
    expect((await push([sneaky])).json().results[0].status).toBe("rejected");
  });

  it("maps a device's phone number onto an existing one with the same E.164", async () => {
    const existing = dataset.phone_numbers[0]!;
    const deviceNumberId = newId();
    const row = callRow();
    const cnId = newId();
    const r = (
      await push([
        op({ op: "insert", record_type: "phone_numbers", record_id: deviceNumberId, payload: { id: deviceNumberId, e164: existing.e164, label: null, created_at: "2026-11-03T16:00:00.000Z" } }),
        op({ op: "insert", record_type: "calls", record_id: row.id, payload: row }),
        op({ op: "insert", record_type: "call_numbers", record_id: cnId, payload: { id: cnId, call_id: row.id, phone_number_id: deviceNumberId, role: "displayed", raw_display: existing.e164 } }),
      ])
    ).json();
    expect(r.stopped).toBe(false);
    expect((await api("GET", `/calls/${row.id}`)).json().numbers[0].e164).toBe(existing.e164);
  });

  it("applies deletes of history rows, which are otherwise immutable", async () => {
    const row = callRow();
    const obsId = newId();
    const obs = { id: obsId, kind: "statement", content: "", value: null, call_id: row.id, source: "manual", evidence_id: null, offset_ms: null, observed_at: null, created_at: "2026-11-03T16:01:00.000Z", supersedes_id: null, is_retraction: false };
    await push([
      op({ op: "insert", record_type: "calls", record_id: row.id, payload: row }),
      op({ op: "insert", record_type: "observations", record_id: obsId, payload: obs }),
    ]);
    await expect(db.query("DELETE FROM observations WHERE id = $1", [obsId])).rejects.toThrow(/immutable/);
    const r = (
      await push([
        op({ op: "delete", record_type: "observations", record_id: obsId }),
        op({ op: "delete", record_type: "calls", record_id: row.id }),
        op({ op: "delete", record_type: "calls", record_id: newId() }),
      ])
    ).json();
    expect(r.results.map((x: { status: string }) => x.status)).toEqual(["applied", "applied", "applied"]);
    expect((await api("GET", `/calls/${row.id}`)).statusCode).toBe(404);
  });

  it("refuses an empty or malformed batch", async () => {
    expect((await push([])).statusCode).toBe(400);
    expect((await push([{ op: "insert" }])).statusCode).toBe(400);
  });
});

describe("pairing", () => {
  it("a code is traded once for a working token", async () => {
    const issued = await api("POST", "/pairings");
    expect(issued.statusCode).toBe(201);
    const { code, server_urls } = issued.json();
    expect(code).toMatch(/^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    expect(server_urls).toEqual([]);

    const claim = await api("POST", "/pairings/claim", { auth: false, body: { code: code.toLowerCase().replace("-", " "), device_name: "phone" } });
    expect(claim.statusCode).toBe(201);
    const phoneToken = claim.json().token;
    const works = await app.inject({ method: "GET", url: "/calls?limit=1", headers: { authorization: `Bearer ${phoneToken}` } });
    expect(works.statusCode).toBe(200);

    const reuse = await api("POST", "/pairings/claim", { auth: false, body: { code, device_name: "phone" } });
    expect(reuse.statusCode).toBe(401);
    expect((await api("POST", "/pairings/claim", { auth: false, body: { code: "x" } })).statusCode).toBe(400);
  });

  it("pairing a device name again revokes its old token", async () => {
    const claim = async () => {
      const { code } = (await api("POST", "/pairings")).json();
      return (await api("POST", "/pairings/claim", { auth: false, body: { code, device_name: "tablet" } })).json().token as string;
    };
    const first = await claim();
    const second = await claim();
    const get = (t: string) => app.inject({ method: "GET", url: "/calls?limit=1", headers: { authorization: `Bearer ${t}` } });
    expect((await get(first)).statusCode).toBe(401);
    expect((await get(second)).statusCode).toBe(200);
  });

  it("expired codes do not work", async () => {
    const { code } = (await api("POST", "/pairings")).json();
    await db.query("UPDATE pairing_codes SET expires_at = now() - interval '1 second' WHERE claimed_at IS NULL");
    expect((await api("POST", "/pairings/claim", { auth: false, body: { code, device_name: "late" } })).statusCode).toBe(401);
  });
});

describe("Do Not Call registrations", () => {
  const body = { id: newId(), phone_display: "(214) 555-0100", registered_at: "2026-10-01T12:00:00-05:00" };

  it("tags every call once a registration exists, and filters by the tag", async () => {
    const before = (await api("GET", "/calls?limit=1")).json().items[0];
    expect(before.registry_state).toBe("no_registration");

    const created = await api("POST", "/dnc-registrations", { body });
    expect(created.statusCode).toBe(201);
    expect(created.json().effective_at).toBe("2026-11-01T17:00:00.000Z");
    expect((await api("POST", "/dnc-registrations", { body })).statusCode).toBe(200);
    expect((await api("POST", "/dnc-registrations", { body: { ...body, notes: "x" } })).statusCode).toBe(409);
    expect((await api("POST", "/dnc-registrations", { body: { ...body, id: newId(), registered_at: "yesterday" } })).statusCode).toBe(400);

    // Every call is tagged by its own time against Oct 1 + 31 days, and the filter agrees.
    const all: { occurred_at: string | null; registry_state: string }[] = (await api("GET", "/calls?limit=200")).json().items;
    const expected = (at: string | null) =>
      at === null ? "time_unknown" : at < "2026-10-01T17:00:00.000Z" ? "before_registration" : at < "2026-11-01T17:00:00.000Z" ? "waiting_period" : "after_effective";
    for (const c of all) expect(c.registry_state).toBe(expected(c.occurred_at));
    for (const state of ["waiting_period", "time_unknown", "after_effective"]) {
      const filtered = (await api("GET", `/calls?registry_state=${state}&limit=200`)).json().items;
      expect(filtered.length, state).toBe(all.filter((c) => c.registry_state === state).length);
    }
    expect(all.some((c) => c.registry_state === "waiting_period")).toBe(true);

    const list = (await api("GET", "/dnc-registrations")).json();
    expect(list.items.map((r: { id: string }) => r.id)).toContain(body.id);
  });

  it("an earlier registration takes over, and findings count calls after it took effect", async () => {
    const earlier = { id: newId(), phone_display: "(214) 555-0100", registered_at: "2026-08-01T12:00:00-05:00" };
    await api("POST", "/dnc-registrations", { body: earlier });
    const all: { occurred_at: string | null }[] = (await api("GET", "/calls?limit=200")).json().items;
    const after = (await api("GET", "/calls?registry_state=after_effective&limit=200")).json().items;
    expect(after.length).toBe(all.filter((c) => c.occurred_at !== null && c.occurred_at >= "2026-09-01T17:00:00.000Z").length);
    const findings = (await api("GET", "/findings")).json().items;
    expect(findings[0].facts.some((f: string) => /^\d+ calls? dated after the Do Not Call registration took effect\.$/.test(f))).toBe(true);

    expect((await api("DELETE", `/dnc-registrations/${earlier.id}`)).statusCode).toBe(204);
    expect((await api("DELETE", `/dnc-registrations/${earlier.id}`)).statusCode).toBe(404);
    expect((await api("DELETE", "/dnc-registrations/nope")).statusCode).toBe(400);
    expect((await api("GET", "/calls?registry_state=before_registration&limit=200")).json().items).toEqual([]);
    await api("DELETE", `/dnc-registrations/${body.id}`);
  });
});

describe("recording history over the API", () => {
  const setup = async () => {
    const call = newCall();
    await api("POST", "/calls", { body: call });
    const entity = { id: newId(), kind: "business", display_name: "Lorem Rest Inc" };
    await api("POST", "/entities", { body: entity });
    return { callId: call.id, entityId: entity.id };
  };

  it("records an observation, retries safely, and corrects it", async () => {
    const { callId } = await setup();
    const first = { id: newId(), kind: "claimed_company_name", value: "Lorem Rest" };
    const created = await api("POST", `/calls/${callId}/observations`, { body: first });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ value: "Lorem Rest", source: "manual", active: true });
    expect((await api("POST", `/calls/${callId}/observations`, { body: first })).statusCode).toBe(200);
    expect((await api("POST", `/calls/${callId}/observations`, { body: { ...first, value: "Other" } })).statusCode).toBe(409);

    const fix = await api("POST", `/calls/${callId}/observations`, {
      body: { id: newId(), kind: "claimed_company_name", value: "Lorem Rest Inc", supersedes_id: first.id },
    });
    expect(fix.statusCode).toBe(201);
    const list = (await api("GET", `/calls/${callId}/observations`)).json().items;
    expect(list.map((o: { active: boolean }) => o.active)).toEqual([false, true]);

    // Correcting the same row twice, or across kinds, breaks the chain rules.
    const again = await api("POST", `/calls/${callId}/observations`, {
      body: { id: newId(), kind: "claimed_company_name", value: "x", supersedes_id: first.id },
    });
    expect(again.statusCode).toBe(422);
    const otherKind = await api("POST", `/calls/${callId}/observations`, {
      body: { id: newId(), kind: "statement", value: "x", supersedes_id: fix.json().id },
    });
    expect(otherKind.statusCode).toBe(422);
    expect((await api("POST", `/calls/${callId}/observations`, { body: { id: newId(), kind: "other", is_retraction: true } })).statusCode).toBe(422);
    expect((await api("POST", `/calls/${newId()}/observations`, { body: { id: newId(), kind: "other" } })).statusCode).toBe(404);
    expect((await api("POST", `/calls/${callId}/observations`, { body: { id: newId(), kind: "nope" } })).statusCode).toBe(400);
  });

  it("links a call to a company and the attribution follows", async () => {
    const { callId, entityId } = await setup();
    const claim = { id: newId(), object_entity_id: entityId, relation: "caller_claimed_to_represent", basis: "caller_statement" };
    const r = await api("POST", `/calls/${callId}/assertions`, { body: claim });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ status: "unverified", involved_role: null });
    expect((await api("POST", `/calls/${callId}/assertions`, { body: claim })).statusCode).toBe(200);
    expect((await api("POST", `/calls/${callId}/assertions`, { body: { ...claim, note: "different" } })).statusCode).toBe(409);
    expect((await api("GET", `/calls/${callId}`)).json().attribution).toMatchObject({ state: "tentative", entity_ids: [entityId] });

    const verify = await api("POST", `/calls/${callId}/assertions`, {
      body: { id: newId(), object_entity_id: entityId, basis: "user_verification", supersedes_id: claim.id },
    });
    expect(verify.statusCode).toBe(201);
    expect(verify.json()).toMatchObject({ relation: "involved", involved_role: "represented", status: "verified" });
    expect((await api("GET", `/calls/${callId}`)).json().attribution.state).toBe("verified");

    const claimVerified = await api("POST", `/calls/${callId}/assertions`, {
      body: { id: newId(), object_entity_id: entityId, basis: "caller_statement", status: "verified", relation: "caller_claimed_to_represent" },
    });
    expect(claimVerified.statusCode).toBe(422);
    expect((await api("POST", `/calls/${callId}/assertions`, { body: { id: newId(), object_entity_id: newId(), basis: "user_suspicion" } })).statusCode).toBe(422);
    expect((await api("POST", `/calls/${newId()}/assertions`, { body: { id: newId(), object_entity_id: entityId, basis: "user_suspicion" } })).statusCode).toBe(404);
    expect((await api("POST", `/calls/${callId}/assertions`, { body: { id: newId(), basis: "user_suspicion" } })).statusCode).toBe(400);
  });
});

describe("DELETE /calls/{id}", () => {
  it("needs a current If-Match, then removes the call and its history", async () => {
    const call = newCall();
    await api("POST", "/calls", { body: call });
    const entity = { id: newId(), kind: "business", display_name: "Lorem Delete Inc" };
    await api("POST", "/entities", { body: entity });
    const obs = { id: newId(), kind: "statement", value: "lorem" };
    await api("POST", `/calls/${call.id}/observations`, { body: obs });
    await api("POST", `/calls/${call.id}/assertions`, { body: { id: newId(), object_entity_id: entity.id, basis: "user_suspicion" } });

    expect((await api("DELETE", `/calls/${call.id}`)).statusCode).toBe(428);
    expect((await api("DELETE", `/calls/${call.id}`, { headers: { "if-match": "three" } })).statusCode).toBe(400);
    const stale = await api("DELETE", `/calls/${call.id}`, { headers: { "if-match": '"9"' } });
    expect(stale.statusCode).toBe(412);
    expect(stale.json().current.id).toBe(call.id);

    expect((await api("DELETE", `/calls/${call.id}`, { headers: { "if-match": '"1"' } })).statusCode).toBe(204);
    expect((await api("GET", `/calls/${call.id}`)).statusCode).toBe(404);
    expect((await api("DELETE", `/calls/${call.id}`, { headers: { "if-match": "*" } })).statusCode).toBe(404);
    const left = await db.query("SELECT 1 FROM observations WHERE id = $1 UNION ALL SELECT 1 FROM assertions WHERE subject_call_id = $2", [obs.id, call.id]);
    expect(left.rows).toHaveLength(0);
    // The company stays; only the call's link to it went.
    expect((await api("GET", `/entities/${entity.id}`)).statusCode).toBe(200);
    // The ID can be used again for a new call.
    expect((await api("POST", "/calls", { body: call })).statusCode).toBe(201);
  });

  it("keeps a file that another call still links to", async () => {
    const shared = dataset.evidence_links.find((l) => dataset.evidence_links.some((o) => o.evidence_id === l.evidence_id && o.call_id !== l.call_id && o.call_id));
    if (!shared?.call_id) return; // the scenario has no shared files
    await api("DELETE", `/calls/${shared.call_id}`, { headers: { "if-match": "*" } });
    expect((await db.query("SELECT 1 FROM evidence WHERE id = $1", [shared.evidence_id])).rows).toHaveLength(1);
  });
});

describe("DELETE /entities/{id}", () => {
  it("removes the company and every link to it, leaving the calls", async () => {
    const call = newCall();
    await api("POST", "/calls", { body: call });
    const entity = { id: newId(), kind: "business", display_name: "Lorem Gone LLC" };
    const other = { id: newId(), kind: "business", display_name: "Lorem Stays LLC" };
    await api("POST", "/entities", { body: entity });
    await api("POST", "/entities", { body: other });
    // Linked to the doomed company, then changed to the other: the chain must survive.
    const a1 = { id: newId(), object_entity_id: entity.id, basis: "user_suspicion" };
    await api("POST", `/calls/${call.id}/assertions`, { body: a1 });
    await api("POST", `/calls/${call.id}/assertions`, { body: { id: newId(), object_entity_id: other.id, basis: "user_suspicion", supersedes_id: a1.id } });

    expect((await api("DELETE", `/entities/${entity.id}`)).statusCode).toBe(428);
    expect((await api("DELETE", `/entities/${entity.id}`, { headers: { "if-match": "x" } })).statusCode).toBe(400);
    expect((await api("DELETE", `/entities/${entity.id}`, { headers: { "if-match": '"7"' } })).statusCode).toBe(412);
    expect((await api("DELETE", `/entities/${entity.id}`, { headers: { "if-match": '"1"' } })).statusCode).toBe(204);
    expect((await api("DELETE", `/entities/${entity.id}`, { headers: { "if-match": "*" } })).statusCode).toBe(404);

    const after = (await api("GET", `/calls/${call.id}`)).json();
    expect(after.attribution).toMatchObject({ state: "tentative", entity_ids: [other.id] });
    const history = (await api("GET", `/calls/${call.id}/assertions`)).json().items;
    expect(history).toHaveLength(1);
    expect(history[0].supersedes_id).toBeNull();
  });

  it("refuses while other companies are merged into it", async () => {
    const survivor = { id: newId(), kind: "business", display_name: "Lorem Survivor" };
    const merged = { id: newId(), kind: "business", display_name: "Lorem Merged" };
    await api("POST", "/entities", { body: survivor });
    await api("POST", "/entities", { body: merged });
    // Merges arrive from the phone through sync.
    await db.query("UPDATE entities SET merged_into_id = $1 WHERE id = $2", [survivor.id, merged.id]);
    const r = await api("DELETE", `/entities/${survivor.id}`, { headers: { "if-match": "*" } });
    expect(r.statusCode).toBe(422);
    expect(r.json().type).toBe("urn:spamlog:problem:invalid-state");
  });
});

describe("GET /sync/pull", () => {
  const pullAll = async (after: number) => {
    const out: { op: string; record_type: string; record_id: string; row: Record<string, unknown> | null }[] = [];
    let cursor = after;
    for (;;) {
      const r = await api("GET", `/sync/pull?after=${cursor}&limit=1000`);
      expect(r.statusCode).toBe(200);
      const page = r.json();
      out.push(...page.changes);
      cursor = page.cursor;
      if (!page.more) return { changes: out, cursor };
    }
  };

  it("starts with every record, parents first", async () => {
    const { changes } = await pullAll(0);
    const first = (type: string) => changes.findIndex((c) => c.record_type === type);
    expect(first("calls")).toBeGreaterThanOrEqual(0);
    expect(first("phone_numbers")).toBeLessThan(first("call_numbers"));
    expect(first("calls")).toBeLessThan(first("observations"));
    expect(changes.some((c) => c.record_type === "dnc_registrations" || c.record_type === "assertions")).toBe(true);
  });

  it("sends API changes with current rows, then deletes, but not this device's own pushes", async () => {
    const { cursor } = await pullAll(0);
    const call = newCall({ notes: "lorem pull" });
    await api("POST", "/calls", { body: call });
    await api("PATCH", `/calls/${call.id}`, { headers: { "if-match": '"1"' }, body: { notes: "lorem pulled" } });
    const pushed = newId();
    await api("POST", "/sync/push", {
      body: {
        ops: [
          {
            op_id: newId(),
            op: "insert",
            record_type: "calls",
            record_id: pushed,
            base_revision: null,
            payload: { ...dataset.calls[0], id: pushed },
          },
        ],
      },
    });
    await api("DELETE", `/calls/${call.id}`, { headers: { "if-match": "*" } });

    const { changes } = await pullAll(cursor);
    const mine = changes.filter((c) => c.record_id === call.id);
    expect(mine.map((c) => c.op)).toEqual(["upsert", "upsert", "delete"]);
    expect(mine[0]!.row).toBeNull(); // deleted by the time of the pull
    expect(changes.some((c) => c.record_id === pushed)).toBe(false);
  });

  it("pages with a cursor and rejects a bad limit", async () => {
    const page = (await api("GET", "/sync/pull?after=0&limit=1")).json();
    expect(page.changes.length).toBeLessThanOrEqual(1);
    expect(page.more).toBe(true);
    expect((await api("GET", `/sync/pull?after=${page.cursor}&limit=1`)).json().cursor).toBeGreaterThan(page.cursor);
    expect((await api("GET", "/sync/pull?limit=0")).statusCode).toBe(400);
  });
});

describe("mock data", () => {
  it("adds synthetic calls, then removes exactly those", async () => {
    const real = newCall({ notes: "lorem keep" });
    await api("POST", "/calls", { body: real });
    const before = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM calls")).rows[0]!.n;

    const added = await api("POST", "/dev/mock-data", { body: { calls: 20 } });
    expect(added.statusCode).toBe(201);
    expect(added.json().calls).toBe(20);
    expect((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM calls")).rows[0]!.n).toBe(before + 20);
    // Numbers the server already had are reused rather than duplicated.
    const dupes = await db.query("SELECT e164 FROM phone_numbers GROUP BY e164 HAVING count(*) > 1");
    expect(dupes.rows).toHaveLength(0);
    expect((await api("POST", "/dev/mock-data", { body: { calls: 0 } })).statusCode).toBe(400);

    const flushed = await api("DELETE", "/dev/mock-data");
    expect(flushed.statusCode).toBe(200);
    expect(flushed.json().calls).toBe(20);
    expect((await api("GET", `/calls/${real.id}`)).statusCode).toBe(200);
    expect((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM calls")).rows[0]!.n).toBe(before);
    expect((await api("DELETE", "/dev/mock-data")).json()).toEqual({ calls: 0, entities: 0 });
  });
});

describe("files", () => {
  const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const attach = async (callId: string, bytes: Buffer, over: Record<string, unknown> = {}) => {
    const ev = { id: newId(), sha256: sha256(bytes), size_bytes: bytes.length, original_filename: "lorem.m4a", mime_type: "audio/mp4", ...over };
    const r = await api("POST", `/calls/${callId}/evidence`, { body: ev });
    return { ev, r };
  };
  const put = (sha: string, bytes: Buffer) =>
    api("PUT", `/blobs/${sha}`, { body: bytes, headers: { "content-type": "application/octet-stream" } });

  it("records a file, takes the upload at once, and checks, stores and backs it up afterwards", async () => {
    const call = newCall();
    await api("POST", "/calls", { body: call });
    const bytes = Buffer.from(`lorem ipsum ${newId()}`);
    const sha = sha256(bytes);

    expect((await put(sha, bytes)).statusCode).toBe(422); // no record names it yet
    expect((await api("GET", `/blobs/${sha}`)).statusCode).toBe(404);
    expect((await api("GET", `/blobs/${sha}/content`)).statusCode).toBe(404);

    const { ev, r } = await attach(call.id, bytes);
    expect(r.statusCode).toBe(201);
    expect(r.json().preservation).toBe("awaiting_upload");
    expect((await api("POST", `/calls/${call.id}/evidence`, { body: ev })).statusCode).toBe(200);
    expect((await api("POST", `/calls/${call.id}/evidence`, { body: { ...ev, original_filename: "dolor.m4a" } })).statusCode).toBe(409);
    expect((await api("POST", `/calls/${newId()}/evidence`, { body: { ...ev, id: newId() } })).statusCode).toBe(404);
    expect((await api("POST", `/calls/${call.id}/evidence`, { body: { ...ev, sha256: "abc" } })).statusCode).toBe(400);

    const up = await put(sha, bytes);
    expect(up.statusCode).toBe(202);
    expect(up.headers.location).toBe(`/blobs/${sha}`);
    expect(up.headers["retry-after"]).toBe("1");
    expect(up.json().state).toBe("received");

    await app.blobStore.idle();
    const done = await api("GET", `/blobs/${sha}`);
    expect(done.json().state).toBe("backed_up");
    expect(done.headers["retry-after"]).toBeUndefined();
    expect(done.json().custody.map((c: { kind: string }) => c.kind)).toEqual(["upload_completed", "server_verified", "preserved", "backed_up"]);
    expect(done.json().custody[0].actor).toBe("test");
    const listed = await api("GET", `/calls/${call.id}/evidence`);
    expect(listed.json().items[0].preservation).toBe("backed_up");

    expect((await put(sha, bytes)).statusCode).toBe(200); // already held
    const got = await api("GET", `/blobs/${sha}/content`);
    expect(got.statusCode).toBe(200);
    expect(got.rawPayload.equals(bytes)).toBe(true);
    expect(got.headers["content-type"]).toBe("audio/mp4");
    expect(got.headers.etag).toBe(`"${sha}"`);
    expect(existsSync(join(dirs.root, "incoming", sha))).toBe(false);
    expect(existsSync(join(dirs.root, "primary", sha.slice(0, 2), sha))).toBe(true);
    expect(existsSync(join(dirs.backup, sha.slice(0, 2), sha))).toBe(true);

    // Deleting the only call that has the file deletes the bytes too.
    await api("DELETE", `/calls/${call.id}`, { headers: { "if-match": "*" } });
    await app.blobStore.idle();
    expect((await api("GET", `/blobs/${sha}`)).statusCode).toBe(404);
    expect(existsSync(join(dirs.root, "primary", sha.slice(0, 2), sha))).toBe(false);
    expect(existsSync(join(dirs.backup, sha.slice(0, 2), sha))).toBe(false);
  });

  it("fails bytes that don't hash to their name, and takes a correct upload after", async () => {
    const call = newCall();
    await api("POST", "/calls", { body: call });
    const bytes = Buffer.from(`lorem ${newId()}`);
    const sha = sha256(bytes);
    await attach(call.id, bytes);

    expect((await put(sha, Buffer.from("dolor sit amet"))).statusCode).toBe(202);
    await app.blobStore.idle();
    const failed = (await api("GET", `/blobs/${sha}`)).json();
    expect(failed.state).toBe("failed");
    expect(failed.failure_reason).toMatch(/not the name/);
    expect((await api("GET", `/calls/${call.id}/evidence`)).json().items[0].preservation).toBe("failed");
    expect((await api("GET", `/blobs/${sha}/content`)).statusCode).toBe(422);

    expect((await put(sha, bytes)).statusCode).toBe(202);
    await app.blobStore.idle();
    expect((await api("GET", `/blobs/${sha}`)).json().state).toBe("backed_up");
  });

  it("reports progress while work remains, and refuses oversized or misnamed uploads", async () => {
    const slow = await buildApp({ db, blobs: dirs, blobStepDelayMs: 200 });
    const slowApi = conformingClient((o) => slow.inject(o), token);
    const call = newCall();
    await api("POST", "/calls", { body: call });
    const bytes = Buffer.from(`lorem ${newId()}`);
    const sha = sha256(bytes);
    await attach(call.id, bytes);
    await app.blobStore.idle();
    await slowApi("PUT", `/blobs/${sha}`, { body: bytes, headers: { "content-type": "application/octet-stream" } });
    const mid = await slowApi("GET", `/blobs/${sha}`);
    expect(["received", "verified", "preserved"]).toContain(mid.json().state);
    expect(mid.headers["retry-after"]).toBe("1");
    expect((await slowApi("GET", `/blobs/${sha}/content`)).statusCode).toBe(422);
    await slow.blobStore.idle();
    await slow.close();

    const big = await api("PUT", `/blobs/${sha}`, { body: bytes, headers: { "content-length": String(600 * 1024 * 1024) } });
    expect(big.statusCode).toBe(413);
    expect((await api("PUT", "/blobs/not-a-hash", { body: bytes })).statusCode).toBe(400);
    expect((await api("GET", "/blobs/not-a-hash")).statusCode).toBe(400);
    expect((await api("GET", "/blobs/not-a-hash/content")).statusCode).toBe(400);
  });

  it("picks up unfinished files when the server starts", async () => {
    const call = newCall();
    await api("POST", "/calls", { body: call });
    const bytes = Buffer.from(`lorem ${newId()}`);
    const sha = sha256(bytes);
    await attach(call.id, bytes);
    await app.blobStore.idle(); // one worker at a time, as with one server
    await db.transaction((tx) => storeBytes(tx, dirs, sha, bytes, "test"));
    expect((await api("GET", `/blobs/${sha}`)).json().state).toBe("received");
    const restarted = await buildApp({ db, blobs: dirs });
    await restarted.blobStore.idle();
    await restarted.close();
    expect((await api("GET", `/blobs/${sha}`)).json().state).toBe("backed_up");
  });

  it("mock data uploads its files", async () => {
    await api("POST", "/dev/mock-data", { body: { calls: 10 } });
    await app.blobStore.idle();
    const states = await db.query<{ state: string }>("SELECT DISTINCT state FROM blobs");
    expect(states.rows.map((r) => r.state)).toEqual(["backed_up"]);
    await api("DELETE", "/dev/mock-data");
  });
});

describe("sync row shapes in the spec", () => {
  const push = (op: Record<string, unknown>) =>
    requestProblems("POST", "/sync/push", { ops: [{ op_id: newId(), record_id: newId(), base_revision: null, ...op }] });

  it("accepts every generated row as an insert", () => {
    let checked = 0;
    for (const type of SYNC_RECORD_TYPES) {
      for (const row of (dataset as unknown as Record<string, { id: string }[]>)[type] ?? []) {
        expect(push({ op: "insert", record_type: type, record_id: row.id, payload: row }), `${type} ${row.id}`).toBeNull();
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(200);
  });

  it("allows updates of the listed columns only, and refuses rows of the wrong shape", () => {
    expect(push({ op: "update", record_type: "calls", base_revision: 1, payload: { notes: "lorem" } })).toBeNull();
    expect(push({ op: "update", record_type: "observations", payload: { supersedes_id: null } })).toBeNull();
    expect(push({ op: "update", record_type: "calls", payload: { revision: 9 } })).not.toBeNull();
    expect(push({ op: "update", record_type: "call_numbers", payload: { role: "caller" } })).not.toBeNull();
    expect(push({ op: "insert", record_type: "calls", payload: { notes: "lorem" } })).not.toBeNull();
    expect(push({ op: "delete", record_type: "calls", payload: {} })).toBeNull();
  });
});

describe("token in .env", () => {
  it("adds one to the file once, and the server accepts it until it's replaced or revoked", async () => {
    const file = join(scratch, ".env");
    writeFileSync(file, "LOREM=ipsum");
    const token = envToken(file);
    expect(envToken(file)).toBe(token);
    expect(readFileSync(file, "utf8")).toBe(`LOREM=ipsum\nSPAMLOG_TOKEN=${token}\n`);

    const asEnv = conformingClient((o) => app.inject(o), token);
    expect((await asEnv("GET", "/calls?limit=1")).statusCode).toBe(401);
    expect(await acceptEnvToken(db, token)).toBe(true);
    expect(await acceptEnvToken(db, token)).toBe(true);
    expect((await asEnv("GET", "/calls?limit=1")).statusCode).toBe(200);

    const next = envToken(join(scratch, ".env-new"));
    expect(await acceptEnvToken(db, next)).toBe(true);
    expect((await asEnv("GET", "/calls?limit=1")).statusCode).toBe(401); // replaced

    await db.query("UPDATE devices SET revoked_at = now() WHERE name = 'env' AND revoked_at IS NULL");
    expect(await acceptEnvToken(db, next)).toBe(false);
  });
});

describe("coverage", () => {
  // Runs last: every documented status of every operation was produced by some test above.
  it("every documented response was exercised", () => {
    const missing = documentedOperations().filter((op) => !exercised.has(op));
    expect(missing).toEqual([]);
  });
});
