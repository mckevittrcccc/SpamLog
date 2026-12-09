// Runs the phone data layer against real SQLite (node:sqlite) with the Expo
// database and file modules replaced by small Node shims.

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const root = mkdtempSync(join(tmpdir(), "spamlog-test-"));
const pick: { next: string | null } = { next: null };

vi.mock("expo-sqlite", () => {
  class Adapter {
    constructor(private d: DatabaseSync) {}
    private p(params: unknown[]) {
      return (params.length === 1 && Array.isArray(params[0]) ? params[0] : params) as never[];
    }
    async execAsync(sql: string) {
      this.d.exec(sql);
    }
    async runAsync(sql: string, ...params: unknown[]) {
      const r = this.d.prepare(sql).run(...this.p(params));
      return { changes: Number(r.changes), lastInsertRowId: Number(r.lastInsertRowid) };
    }
    async getFirstAsync(sql: string, ...params: unknown[]) {
      return this.d.prepare(sql).get(...this.p(params)) ?? null;
    }
    async getAllAsync(sql: string, ...params: unknown[]) {
      return this.d.prepare(sql).all(...this.p(params));
    }
    async withExclusiveTransactionAsync(fn: (t: Adapter) => Promise<void>) {
      this.d.exec("BEGIN EXCLUSIVE");
      try {
        await fn(this);
        this.d.exec("COMMIT");
      } catch (e) {
        this.d.exec("ROLLBACK");
        throw e;
      }
    }
  }
  return { openDatabaseAsync: async () => new Adapter(new DatabaseSync(":memory:")) };
});

vi.mock("expo-constants", () => ({ default: { expoConfig: null } }));

vi.mock("expo-file-system", () => {
  const path = (parts: unknown[]) => join(...parts.map((p) => (typeof p === "string" ? p : (p as { uri: string }).uri)));
  class Directory {
    uri: string;
    constructor(...parts: unknown[]) {
      this.uri = path(parts);
    }
    get exists() {
      return existsSync(this.uri) && statSync(this.uri).isDirectory();
    }
    create(o?: { intermediates?: boolean }) {
      mkdirSync(this.uri, { recursive: o?.intermediates ?? false });
    }
    delete() {
      rmSync(this.uri, { recursive: true });
    }
    list() {
      return readdirSync(this.uri).map((n) => new File(this.uri, n));
    }
  }
  class File {
    uri: string;
    constructor(...parts: unknown[]) {
      this.uri = path(parts);
    }
    get exists() {
      return existsSync(this.uri);
    }
    get name() {
      return basename(this.uri);
    }
    get size() {
      return statSync(this.uri).size;
    }
    get type() {
      return this.uri.endsWith(".wav") ? "audio/wav" : "application/octet-stream";
    }
    get lastModified() {
      return statSync(this.uri).mtimeMs;
    }
    get parentDirectory() {
      return new Directory(dirname(this.uri));
    }
    delete() {
      rmSync(this.uri);
    }
    async write(bytes: Uint8Array) {
      writeFileSync(this.uri, bytes);
    }
    async copy(dest: File) {
      copyFileSync(this.uri, dest.uri);
    }
    async digest() {
      return createHash("sha256").update(readFileSync(this.uri)).digest("hex");
    }
    static async pickFileAsync() {
      if (!pick.next) return { canceled: true, result: null };
      return { canceled: false, result: new File(pick.next) };
    }
  }
  return { Directory, File, Paths: { document: new Directory(root) } };
});

vi.mock("expo-file-system/legacy", () => ({
  FileSystemUploadType: { BINARY_CONTENT: 0, MULTIPART: 1 },
  uploadAsync: async (url: string, fileUri: string, o: { httpMethod: string; headers: Record<string, string> }) => {
    const res = await fetch(url, { method: o.httpMethod, headers: o.headers, body: readFileSync(fileUri) });
    return { status: res.status, body: await res.text(), headers: Object.fromEntries(res.headers) };
  },
}));

const repo = await import("../src/data/repo");
const purge = await import("../src/data/purge");
const { addMockData } = await import("../src/data/mock");
const { openDb } = await import("../src/db");
const sync = await import("../src/data/sync");

const count = async (sql: string, ...params: string[]) =>
  ((await (await openDb()).getFirstAsync<{ n: number }>(`SELECT count(*) AS n FROM ${sql}`, ...params))?.n ?? -1);

const ALL = [
  "calls", "phone_numbers", "call_numbers", "entities", "entity_aliases", "evidence", "evidence_links",
  "custody_events", "observations", "assertions", "assertion_support", "outbox", "mock_records",
];

async function realReport(entityName: string, opts: { withFile: boolean }) {
  const id = await repo.createDraftCall();
  await repo.setOccurred(id, new Date(Date.now() - 3_600_000), "exact");
  await repo.setCallNumber(id, "displayed", "(214) 555-0142");
  await repo.setAnswered(id, "answered");
  const claimed = await repo.setObservation(id, "claimed_company_name", true, entityName);
  await repo.setObservation(id, "requested_no_further_calls", true);
  if (opts.withFile) {
    const src = join(root, `source-${id}.wav`);
    writeFileSync(src, Buffer.from(`not really audio ${id}`));
    pick.next = src;
    await repo.importEvidence(id, false);
    pick.next = null;
  }
  const entityId = await repo.createEntity(entityName, "business");
  await repo.setAttribution(id, { entityId, mode: "claimed" }, claimed);
  await repo.setAttribution(id, { entityId, mode: "verified" }, null);
  await repo.updateCall(id, { intake_status: "complete" });
  return { id, entityId };
}

beforeEach(async () => {
  await purge.flushAll();
});

describe("phone data layer", () => {
  it("history rows cannot be deleted outside a purge", async () => {
    await realReport("Lorem Group", { withFile: true });
    const db = await openDb();
    await expect(db.runAsync("DELETE FROM observations")).rejects.toThrow(/immutable/);
    await expect(db.runAsync("DELETE FROM assertions")).rejects.toThrow(/immutable/);
    await expect(db.runAsync("DELETE FROM evidence")).rejects.toThrow(/cannot be deleted/);
    await expect(db.runAsync("UPDATE observations SET content = 'x'")).rejects.toThrow(/immutable/);
  });

  it("deleting a report removes everything attached and keeps the company", async () => {
    const { id, entityId } = await realReport("Lorem Group", { withFile: true });
    const file = (await (await openDb()).getFirstAsync<{ local_path: string }>("SELECT local_path FROM evidence"))!.local_path;
    expect(existsSync(file)).toBe(true);
    expect(await count("outbox")).toBeGreaterThan(10);

    await purge.deleteCall(id);

    for (const t of ["calls", "call_numbers", "observations", "assertions", "assertion_support", "evidence", "evidence_links", "custody_events", "phone_numbers"]) {
      expect(await count(t), t).toBe(0);
    }
    expect(existsSync(file)).toBe(false);
    expect(existsSync(dirname(file))).toBe(false);
    expect(await count("entities WHERE id = ?", entityId)).toBe(1);
    // Never synced, so nothing about the report remains queued.
    expect(await count("outbox WHERE record_type <> 'entities' AND record_type <> 'entity_aliases'")).toBe(0);
  });

  it("deleting a company keeps a corrected attribution to another company", async () => {
    const { id, entityId: first } = await realReport("Lorem Group", { withFile: false });
    const second = await repo.createEntity("Ipsum Partners", "business");
    await repo.setAttribution(id, { entityId: second, mode: "suspect" }, null);
    let s = await repo.loadSnapshot();
    expect(s.attributions.get(id)?.entity_ids).toEqual([second]);

    await purge.deleteEntity(first);

    s = await repo.loadSnapshot();
    expect(s.entityById.has(first)).toBe(false);
    expect(s.attributions.get(id)).toMatchObject({ state: "tentative", entity_ids: [second] });
    expect(s.assertions.every((a) => a.object_entity_id !== first)).toBe(true);
    const ids = new Set(s.assertions.map((a) => a.id));
    expect(s.assertions.every((a) => a.supersedes_id === null || ids.has(a.supersedes_id))).toBe(true);

    await purge.deleteEntity(second);
    s = await repo.loadSnapshot();
    expect(s.attributions.get(id)?.state).toBe("unattributed");
    expect(s.calls).toHaveLength(1);
  });

  it("deleting one file leaves the report and clears references to it", async () => {
    const { id } = await realReport("Lorem Group", { withFile: true });
    const ev = (await (await openDb()).getFirstAsync<{ id: string; local_path: string }>("SELECT id, local_path FROM evidence"))!;
    await purge.deleteEvidence(ev.id);
    expect(await count("evidence")).toBe(0);
    expect(await count("calls WHERE id = ?", id)).toBe(1);
    expect(existsSync(ev.local_path)).toBe(false);
  });

  it("queues a server delete only for records already sent", async () => {
    const { id } = await realReport("Lorem Group", { withFile: false });
    await (await openDb()).runAsync("UPDATE outbox SET state = 'sent' WHERE record_type = 'calls' AND record_id = ?", id);
    await purge.deleteCall(id);
    expect(await count("outbox WHERE record_type = 'calls' AND record_id = ? AND op = 'delete' AND state = 'pending'", id)).toBe(1);
  });

  it("mock data: 50 reports, small beep files, queued for sync, flushable on its own", async () => {
    const { id: realId } = await realReport("Lorem Group", { withFile: true });
    const queued = await count("outbox");
    await addMockData();

    const s = await repo.loadSnapshot();
    expect(s.calls).toHaveLength(51);
    expect(s.calls.filter((c) => s.mockIds.has(c.id))).toHaveLength(50);
    for (const table of ["calls", "phone_numbers", "call_numbers", "entities", "entity_aliases", "evidence", "evidence_links", "custody_events", "observations", "assertions", "assertion_support"]) {
      const unqueued = await count(`${table} WHERE id NOT IN (SELECT record_id FROM outbox WHERE op = 'insert' AND record_type = '${table}')`);
      expect(unqueued, table).toBe(0);
    }

    const mockFiles = s.evidence.filter((e) => e.source_metadata.includes('"mock":true'));
    expect(mockFiles.length).toBeGreaterThan(5);
    const paths = new Set(mockFiles.map((e) => e.local_path!));
    expect(paths.size).toBeLessThan(mockFiles.length); // dedup case shares one file
    for (const p of paths) {
      const bytes = readFileSync(p);
      expect(bytes.subarray(0, 4).toString()).toBe("RIFF");
      expect(bytes.subarray(8, 12).toString()).toBe("WAVE");
      expect(bytes.length).toBeLessThan(6000);
    }
    for (const e of mockFiles) {
      expect(e.sha256).toBe(createHash("sha256").update(readFileSync(e.local_path!)).digest("hex"));
      expect(e.size_bytes).toBe(statSync(e.local_path!).size);
    }
    const summary = (await import("@spamlog/domain")).summarizeReconciliation(
      [...s.attributions.values()].filter((a) => s.mockIds.has(a.call_id)),
    );
    expect(summary.recurring.map((r) => r.call_ids.length)).toEqual([5, 5, 5]);
    expect(summary.unattributed).toHaveLength(26);

    await addMockData(); // a second set reuses existing numbers instead of colliding
    expect((await repo.loadSnapshot()).calls).toHaveLength(101);

    await purge.flushMock();
    expect(await count("outbox")).toBe(queued); // never sent, so nothing to tell the server
    const after = await repo.loadSnapshot();
    expect(after.calls.map((c) => c.id)).toEqual([realId]);
    expect(after.entities).toHaveLength(1);
    expect(after.evidence).toHaveLength(1);
    expect(await count("mock_records")).toBe(0);
    for (const p of paths) expect(existsSync(p)).toBe(false);
    expect(existsSync(after.evidence[0]!.local_path!)).toBe(true);
  });

  it("outbox and upload states follow the domain machines", async () => {
    await realReport("Lorem Group", { withFile: true });
    const db = await openDb();
    await db.runAsync("UPDATE outbox SET state = 'sent' WHERE seq = (SELECT min(seq) FROM outbox)");
    await expect(db.runAsync("UPDATE outbox SET state = 'pending' WHERE state = 'sent'")).rejects.toThrow(/outbox: transition/);
    await expect(db.runAsync("UPDATE outbox SET state = 'lorem' WHERE state = 'pending'")).rejects.toThrow(/outbox: transition/);
    await expect(db.runAsync("UPDATE evidence SET local_state = 'uploaded'")).rejects.toThrow(/local_upload: transition/);
    await db.runAsync("UPDATE evidence SET local_state = 'awaiting_upload'");
    await db.runAsync("UPDATE evidence SET local_state = 'uploaded'");
    await expect(db.runAsync("UPDATE evidence SET local_state = 'failed'")).rejects.toThrow(/local_upload: transition/);
  });

  it("a missed call is recorded only on the call", async () => {
    const { id } = await realReport("Lorem Group", { withFile: false });
    await repo.setAnswered(id, "missed");
    const s = await repo.loadSnapshot();
    expect(s.calls.find((c) => c.id === id)!.answered).toBe("missed");
    expect(s.observations.filter((o) => o.call_id === id).map((o) => o.kind)).not.toContain("call_unanswered");
  });

  it("flush all empties every table and the evidence folder", async () => {
    await realReport("Lorem Group", { withFile: true });
    await addMockData();
    await purge.flushAll();
    for (const t of ALL) expect(await count(t), t).toBe(0);
    expect(existsSync(join(root, "evidence"))).toBe(false);
    // The app keeps working afterwards.
    await realReport("Dolor Inc", { withFile: true });
    expect((await repo.loadSnapshot()).calls).toHaveLength(1);
  });
});

describe("sync to a real server", async () => {
  const { buildApp } = await import("../../server/src/app.js");
  const { createDevice } = await import("../../server/src/auth.js");
  const { openDatabase } = await import("../../server/src/db.js");
  const serverDb = await openDatabase();
  const app = await buildApp({ db: serverDb });
  let base = "";
  let webToken = "";
  const serverCount = async (table: string) =>
    (await serverDb.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;

  beforeAll(async () => {
    base = await app.listen({ port: 0, host: "127.0.0.1" });
    webToken = (await createDevice(serverDb, "web")).token;
    await sync.saveServerUrl(base);
    const issued = await fetch(`${base}/pairings`, { method: "POST", headers: { authorization: `Bearer ${webToken}` } });
    await sync.pair((await issued.json()).code);
  });

  afterAll(async () => {
    await app.close();
    await serverDb.close();
  });

  it("pushes everything, then the deletes from flushing mock data", async () => {
    const { id: realId } = await realReport("Lorem Group", { withFile: true });
    await addMockData();
    const phone = await repo.loadSnapshot();

    const run = await sync.syncNow();
    expect(run).toMatchObject({ failed: 0, pending: 0 });
    expect(await serverCount("calls")).toBe(phone.calls.length);
    expect(await serverCount("entities")).toBe(phone.entities.length);
    expect(await serverCount("observations")).toBe(phone.observations.length);
    expect(await serverCount("assertions")).toBe(phone.assertions.length);
    expect(await serverCount("evidence")).toBe(phone.evidence.length);
    expect((await sync.syncNow()).sent).toBe(0);

    await purge.flushMock();
    expect((await sync.syncNow()).failed).toBe(0);
    expect((await serverDb.query<{ id: string }>("SELECT id FROM calls")).rows.map((r) => r.id)).toEqual([realId]);
    expect(await serverCount("entities")).toBe(1);

    await purge.deleteCall(realId);
    expect((await sync.syncNow()).failed).toBe(0);
    expect(await serverCount("calls")).toBe(0);
    expect(await serverCount("observations")).toBe(0);
  });

  it("uploads each file once after its record, and follows the server until it's backed up", async () => {
    await app.blobStore.idle(); // earlier deletes have removed their files
    expect(await serverCount("blobs")).toBe(0);
    await realReport("Lorem Group", { withFile: true });
    await addMockData();
    const db = await openDb();
    const shas = (await db.getAllAsync<{ sha256: string }>("SELECT DISTINCT sha256 FROM evidence")).map((r) => r.sha256);

    const run = await sync.syncNow();
    expect(run.uploadErrors).toEqual([]);
    expect(run.uploaded).toBe(shas.length);
    await app.blobStore.idle();
    const server = await serverDb.query<{ sha256: string; state: string }>("SELECT sha256, state FROM blobs");
    expect(server.rows.map((r) => r.sha256).sort()).toEqual([...shas].sort());
    expect(new Set(server.rows.map((r) => r.state))).toEqual(new Set(["backed_up"]));

    const { preservationOf } = await import("../src/ui/format");
    const phone = await repo.loadSnapshot();
    expect(new Set(phone.evidence.map((e) => preservationOf(e).state))).toEqual(new Set(["backed_up"]));
    expect((await sync.syncNow()).uploaded).toBe(0);

    // The server failing the bytes sends them again on the next sync.
    const sha = shas[0]!;
    await serverDb.query("UPDATE blobs SET state = 'failed', failure_reason = 'lorem' WHERE sha256 = $1", [sha]);
    await db.runAsync("UPDATE evidence SET local_server_state = 'failed' WHERE sha256 = ?", sha);
    expect((await sync.syncNow()).uploaded).toBe(1);
    await app.blobStore.idle();
    expect((await serverDb.query<{ state: string }>("SELECT state FROM blobs WHERE sha256 = $1", [sha])).rows[0]!.state).toBe("backed_up");

    // Deleting the calls on the phone deletes the server's copies once synced.
    await purge.flushMock();
    for (const c of (await repo.loadSnapshot()).calls) await purge.deleteCall(c.id);
    expect((await sync.syncNow()).failed).toBe(0);
    await app.blobStore.idle();
    expect(await serverCount("blobs")).toBe(0);
  });

  it("every op the phone queues fits the published row shapes", async () => {
    const { requestProblems } = await import("../../server/test/contract.js");
    const kept = await realReport("Lorem Group", { withFile: true });
    const gone = await realReport("Ipsum LLC", { withFile: false });
    await (await openDb()).runAsync("UPDATE outbox SET state = 'sent'"); // as if synced, so deleting queues deletes
    await repo.updateCall(kept.id, { notes: "lorem" });
    await purge.deleteCall(gone.id);
    await addMockData();
    const ops = await (await openDb()).getAllAsync<{ op_id: string; op: string; record_type: string; record_id: string; base_revision: number | null; payload: string }>(
      "SELECT op_id, op, record_type, record_id, base_revision, payload FROM outbox ORDER BY seq",
    );
    const body = ops.map((o) => ({ ...o, payload: JSON.parse(o.payload) }));
    expect(new Set(body.map((o) => o.op))).toEqual(new Set(["insert", "update", "delete"]));
    for (let i = 0; i < body.length; i += 500) {
      expect(requestProblems("POST", "/sync/push", { ops: body.slice(i, i + 500) })).toBeNull();
    }
  });

  it("an edit made against an outdated revision fails with the server's reason and can be discarded", async () => {
    const { id } = await realReport("Lorem Group", { withFile: false });
    await sync.syncNow();
    const auth = { authorization: `Bearer ${webToken}`, "content-type": "application/json" };
    const etag = (await fetch(`${base}/calls/${id}`, { headers: auth })).headers.get("etag")!;
    await fetch(`${base}/calls/${id}`, { method: "PATCH", headers: { ...auth, "if-match": etag }, body: JSON.stringify({ notes: "web" }) });

    await repo.updateCall(id, { notes: "phone" });
    const run = await sync.syncNow();
    expect(run).toMatchObject({ sent: 0, failed: 1 });
    const summary = await sync.outboxSummary();
    expect(summary.failed[0]!.error).toMatch(/^Conflict: /);
    await sync.discardFailed(summary.failed[0]!.seq);
    expect((await sync.outboxSummary()).failed).toEqual([]);

    // The phone kept its version while its change was queued; once discarded, the server's arrives.
    expect((await repo.loadSnapshot()).calls.find((c) => c.id === id)!.notes).toBe("phone");
    const after = await sync.syncNow();
    expect(after.pulled).toBeGreaterThan(0);
    expect((await repo.loadSnapshot()).calls.find((c) => c.id === id)!.notes).toBe("web");
  });

  it("pulls what was made or deleted elsewhere, without echoing the phone's own changes", async () => {
    await realReport("Lorem Group", { withFile: false });
    const own = await sync.syncNow();
    expect(own.pulled).toBe(0);

    const auth = { authorization: `Bearer ${webToken}`, "content-type": "application/json" };
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: auth, body: JSON.stringify(body) });
    const callId = crypto.randomUUID();
    const entityId = crypto.randomUUID();
    await post("/entities", { id: entityId, kind: "business", display_name: "Lorem Web LLC" });
    await post("/calls", {
      id: callId,
      occurred_at: "2026-11-24T16:30:00-06:00",
      occurred_precision: "exact",
      answered: "answered",
      numbers: [{ role: "displayed", raw_display: "214.555.0177" }],
      notes: "made on the web",
    });
    await post(`/calls/${callId}/assertions`, { id: crypto.randomUUID(), object_entity_id: entityId, basis: "user_verification" });
    await post("/dnc-registrations", { id: crypto.randomUUID(), phone_display: "214.555.0100", registered_at: "2026-10-01T12:00:00-05:00" });

    const run = await sync.syncNow();
    expect(run).toMatchObject({ sent: 0, failed: 0 });
    let phone = await repo.loadSnapshot();
    expect(phone.calls.find((c) => c.id === callId)?.notes).toBe("made on the web");
    expect(phone.entities.some((e) => e.id === entityId)).toBe(true);
    expect(phone.assertions.filter((a) => a.subject_call_id === callId)).toHaveLength(1);
    const db = await openDb();
    expect((await db.getAllAsync("SELECT id FROM dnc_registrations")).length).toBe(1);
    // Nothing pulled was queued back to the server.
    expect((await sync.outboxSummary()).pending).toBe(0);

    await fetch(`${base}/calls/${callId}`, { method: "DELETE", headers: { authorization: `Bearer ${webToken}`, "if-match": "*" } });
    await sync.syncNow();
    phone = await repo.loadSnapshot();
    expect(phone.calls.some((c) => c.id === callId)).toBe(false);
    expect(phone.assertions.some((a) => a.subject_call_id === callId)).toBe(false);
  });

  it("matches a number the server knows under another ID", async () => {
    const auth = { authorization: `Bearer ${webToken}`, "content-type": "application/json" };
    const webCall = (number: string) =>
      fetch(`${base}/calls`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ id: crypto.randomUUID(), answered: "missed", numbers: [{ role: "displayed", raw_display: number }] }),
      }).then((r) => r.json() as Promise<{ id: string }>);
    const phoneCall = async (number: string) => {
      const id = await repo.createDraftCall();
      await repo.setCallNumber(id, "displayed", number);
      await repo.updateCall(id, { intake_status: "complete" });
    };

    // The phone learns the server's ID for the number, then is wiped (locally only).
    await webCall("(469) 555-0101");
    await sync.syncNow();
    await purge.flushAll();
    // Offline, it records the same number under a new ID; the server keeps its own.
    await phoneCall("(469) 555-0101");
    await sync.syncNow();
    // A web call with that number now refers to an ID the phone has never seen.
    const later = await webCall("(469) 555-0101");
    const run = await sync.syncNow();
    expect(run.kept).toBe(0);

    const db = await openDb();
    expect(await db.getAllAsync("SELECT id FROM phone_numbers WHERE e164 = '+14695550101'")).toHaveLength(1);
    const linked = await db.getFirstAsync<{ e164: string }>(
      "SELECT p.e164 FROM call_numbers c JOIN phone_numbers p ON p.id = c.phone_number_id WHERE c.call_id = ?",
      later.id,
    );
    expect(linked?.e164).toBe("+14695550101");
  });

  it("explains a missing or refused token", async () => {
    const db = await openDb();
    const saved = (await sync.loadSyncSettings()).token;
    await realReport("Lorem Group", { withFile: false });
    await db.runAsync("UPDATE settings SET value = 'slt_wrong' WHERE key = 'token'");
    await expect(sync.syncNow()).rejects.toThrow(/Pair again/);
    await sync.unpair();
    await expect(sync.syncNow()).rejects.toThrow(/Pair this phone first/);
    await db.runAsync("INSERT INTO settings (key, value) VALUES ('token', ?)", saved);
  });
});
