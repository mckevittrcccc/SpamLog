import Constants from "expo-constants";
import { FileSystemUploadType, uploadAsync } from "expo-file-system/legacy";
import type { BlobState, LocalUploadState } from "@spamlog/domain";
import { openDb } from "../db";
import { applyPulled, type PulledChange } from "./pull";

// Pushes the outbox to the server in order, uploads the bytes of files whose
// records the server has, then pulls what changed elsewhere.
// Each op is marked sent once the server reports it applied (or already
// applied); a conflict or rejection marks it failed with the server's reason
// and stops the push, because the ops after it usually depend on it.

const BATCH = 200;
const TIMEOUT_MS = 20_000;
/** How long to keep polling a file the server is still processing. */
const POLL_LIMIT_MS = 15_000;

export type SyncSettings = { serverUrl: string | null; token: string | null; lastSyncAt: string | null };

async function getSetting(key: string): Promise<string | null> {
  const db = await openDb();
  return (await db.getFirstAsync<{ value: string }>("SELECT value FROM settings WHERE key = ?", key))?.value ?? null;
}

async function setSetting(key: string, value: string | null) {
  const db = await openDb();
  if (value === null) await db.runAsync("DELETE FROM settings WHERE key = ?", key);
  else await db.runAsync("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
}

export async function loadSyncSettings(): Promise<SyncSettings> {
  const [serverUrl, token, lastSyncAt] = await Promise.all([getSetting("server_url"), getSetting("token"), getSetting("last_sync_at")]);
  return { serverUrl, token, lastSyncAt };
}

/** In a development build, the laptop running Metro is probably the server. */
export function suggestedServerUrl(): string | null {
  const host = Constants.expoConfig?.hostUri?.split(":")[0];
  return host ? `http://${host}:3000` : null;
}

export function normalizeServerUrl(text: string): string {
  const trimmed = text.trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[^/\s]+(\/\S*)?$/i.test(trimmed)) throw new Error("Enter an address like http://192.168.1.20:3000");
  return trimmed;
}

export async function saveServerUrl(text: string) {
  await setSetting("server_url", normalizeServerUrl(text));
}

async function request(url: string, init: RequestInit): Promise<Response> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: abort.signal });
  } catch (e) {
    throw new Error(abort.signal.aborted ? `No answer from ${url} within ${TIMEOUT_MS / 1000} s.` : `Can't reach ${url}: ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

async function problemText(res: Response): Promise<string> {
  try {
    const p = (await res.json()) as { detail?: string; title?: string };
    return p.detail ?? p.title ?? `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/** Trades a pairing code from the web app for this phone's own token. */
export async function pair(code: string, deviceName = "phone") {
  const { serverUrl } = await loadSyncSettings();
  if (!serverUrl) throw new Error("Save the server address first.");
  const res = await request(`${serverUrl}/pairings/claim`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, device_name: deviceName }),
  });
  if (res.status !== 201) throw new Error(await problemText(res));
  const body = (await res.json()) as { token: string };
  await setSetting("token", body.token);
  // A new pairing usually follows a server reset: take everything again.
  await setSetting("pull_cursor", null);
}

export async function unpair() {
  await setSetting("token", null);
}

type OutboxRow = {
  seq: number;
  op_id: string;
  op: string;
  record_type: string;
  record_id: string;
  base_revision: number | null;
  payload: string;
};

/** sent/failed/pending: this phone's changes. pulled/kept: changes from the server, applied or not
 * (kept = the phone's own unsent version was kept, or local-only records still refer to it).
 * uploaded: files sent this run. uploadErrors: files that couldn't be sent, with why. */
export type SyncRun = {
  sent: number;
  failed: number;
  pending: number;
  pulled: number;
  kept: number;
  uploaded: number;
  uploadErrors: string[];
};

const IN_PROGRESS: readonly BlobState[] = ["received", "verified", "preserved"];

async function serverBlob(serverUrl: string, token: string, sha: string): Promise<{ state: BlobState | null; retryAfter: number }> {
  const res = await request(`${serverUrl}/blobs/${sha}`, { headers: { authorization: `Bearer ${token}` } });
  if (res.status === 404) return { state: null, retryAfter: 0 };
  if (!res.ok) throw new Error(await problemText(res));
  return { state: ((await res.json()) as { state: BlobState }).state, retryAfter: Number(res.headers.get("retry-after") ?? 0) };
}

async function moveLocal(sha: string, from: LocalUploadState[], to: LocalUploadState) {
  const db = await openDb();
  await db.runAsync(
    `UPDATE evidence SET local_state = ? WHERE sha256 = ? AND local_state IN (${from.map(() => "?").join(", ")})`,
    to,
    sha,
    ...from,
  );
}

async function setServerState(sha: string, state: BlobState | null) {
  const db = await openDb();
  await db.runAsync("UPDATE evidence SET local_server_state = ? WHERE sha256 = ?", state, sha);
}

/**
 * Sends the bytes of files on this phone whose records the server already has
 * (their outbox ops are sent). The server answers at once and processes the
 * file afterwards; it's polled for a short while so the badge can catch up.
 */
async function uploadFiles(serverUrl: string, token: string): Promise<{ uploaded: number; errors: string[] }> {
  const db = await openDb();
  const rows = await db.getAllAsync<{ sha256: string; local_path: string; mime_type: string | null; original_filename: string | null; local_state: LocalUploadState; local_server_state: BlobState | null }>(
    `SELECT e.sha256, e.local_path, e.mime_type, e.original_filename, e.local_state, e.local_server_state FROM evidence e
      WHERE e.local_path IS NOT NULL
        AND (e.local_state IN ('imported_local', 'awaiting_upload', 'uploading') OR (e.local_state = 'uploaded' AND e.local_server_state = 'failed'))
        AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.record_type = 'evidence' AND o.record_id = e.id AND o.state <> 'sent')
      GROUP BY e.sha256`,
  );
  let uploaded = 0;
  const errors: string[] = [];
  for (const r of rows) {
    const name = r.original_filename ?? r.sha256.slice(0, 12);
    // Queued; an upload cut off earlier (still `uploading`) or failed on the server starts over.
    await moveLocal(r.sha256, ["imported_local", "uploading", "uploaded"], "awaiting_upload");
    try {
      const held = await serverBlob(serverUrl, token, r.sha256);
      if (held.state && held.state !== "failed") {
        await moveLocal(r.sha256, ["awaiting_upload"], "uploaded");
        await setServerState(r.sha256, held.state);
        continue;
      }
      await moveLocal(r.sha256, ["awaiting_upload"], "uploading");
      const res = await uploadAsync(`${serverUrl}/blobs/${r.sha256}`, r.local_path, {
        httpMethod: "PUT",
        uploadType: FileSystemUploadType.BINARY_CONTENT,
        headers: { authorization: `Bearer ${token}`, "content-type": r.mime_type ?? "application/octet-stream" },
      });
      if (res.status !== 202 && res.status !== 200) {
        let reason = `HTTP ${res.status}`;
        try {
          const p = JSON.parse(res.body) as { detail?: string; title?: string };
          reason = p.detail ?? p.title ?? reason;
        } catch {}
        throw new Error(reason);
      }
      await moveLocal(r.sha256, ["uploading"], "uploaded");
      await setServerState(r.sha256, (JSON.parse(res.body) as { state: BlobState }).state);
      uploaded += 1;
    } catch (e) {
      await moveLocal(r.sha256, ["uploading"], "awaiting_upload");
      errors.push(`${name}: ${(e as Error).message}`);
    }
  }
  return { uploaded, errors };
}

/** Asks the server how far it has got with files sent from here or recorded elsewhere. */
async function refreshServerStates(serverUrl: string, token: string) {
  const db = await openDb();
  const shas = (
    await db.getAllAsync<{ sha256: string }>(
      `SELECT DISTINCT sha256 FROM evidence
        WHERE (local_state = 'uploaded' OR local_path IS NULL)
          AND (local_server_state IS NULL OR local_server_state IN ('received', 'verified', 'preserved'))`,
    )
  ).map((r) => r.sha256);
  const deadline = Date.now() + POLL_LIMIT_MS;
  for (const sha of shas) {
    for (;;) {
      const { state, retryAfter } = await serverBlob(serverUrl, token, sha);
      await setServerState(sha, state);
      if (!state || !IN_PROGRESS.includes(state) || Date.now() + retryAfter * 1000 > deadline) break;
      await new Promise((r) => setTimeout(r, Math.max(retryAfter, 1) * 1000));
    }
  }
}

async function pull(serverUrl: string, token: string): Promise<{ pulled: number; kept: number }> {
  const db = await openDb();
  let pulled = 0;
  let kept = 0;
  let after = Number((await getSetting("pull_cursor")) ?? 0);
  // Changes skipped for local reasons are offered again next time, so the
  // saved cursor stops just before the first of them.
  let hold: number | null = null;
  for (;;) {
    const res = await request(`${serverUrl}/sync/pull?after=${after}&limit=500`, { headers: { authorization: `Bearer ${token}` } });
    if (res.status === 401) throw new Error("The server doesn't accept this phone's token. Pair again.");
    if (!res.ok) throw new Error(await problemText(res));
    const page = (await res.json()) as { changes: PulledChange[]; cursor: number; more: boolean };
    const r = await applyPulled(db, page.changes);
    pulled += r.applied;
    kept += r.skipped;
    if (hold === null && r.firstSkipped !== null) hold = r.firstSkipped - 1;
    after = page.cursor;
    if (!page.more) break;
  }
  await setSetting("pull_cursor", String(hold ?? after));
  return { pulled, kept };
}

export async function syncNow(): Promise<SyncRun> {
  const { serverUrl, token } = await loadSyncSettings();
  if (!serverUrl) throw new Error("Save the server address first.");
  if (!token) throw new Error("Pair this phone first.");
  const db = await openDb();
  let sent = 0;
  let failed = 0;

  for (;;) {
    const ops = await db.getAllAsync<OutboxRow>(
      "SELECT seq, op_id, op, record_type, record_id, base_revision, payload FROM outbox WHERE state = 'pending' ORDER BY seq LIMIT ?",
      BATCH,
    );
    if (ops.length === 0) break;
    const res = await request(`${serverUrl}/sync/push`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        ops: ops.map((o) => ({
          op_id: o.op_id,
          op: o.op,
          record_type: o.record_type,
          record_id: o.record_id,
          base_revision: o.base_revision,
          payload: JSON.parse(o.payload),
        })),
      }),
    });
    if (res.status === 401) throw new Error("The server doesn't accept this phone's token. Pair again.");
    if (!res.ok) throw new Error(await problemText(res));
    const body = (await res.json()) as {
      results: { op_id: string; status: "applied" | "duplicate" | "conflict" | "rejected"; problem?: { title: string; detail?: string } }[];
      stopped: boolean;
    };
    await db.withExclusiveTransactionAsync(async (t) => {
      for (const r of body.results) {
        if (r.status === "applied" || r.status === "duplicate") {
          await t.runAsync("UPDATE outbox SET state = 'sent', error = NULL WHERE op_id = ?", r.op_id);
          sent += 1;
        } else {
          const reason = `${r.status === "conflict" ? "Conflict" : "Rejected"}: ${r.problem?.detail ?? r.problem?.title ?? "no reason given"}`;
          await t.runAsync("UPDATE outbox SET state = 'failed', error = ? WHERE op_id = ?", reason, r.op_id);
          failed += 1;
        }
      }
    });
    if (body.stopped || body.results.length < ops.length) break;
  }

  const { uploaded, errors } = await uploadFiles(serverUrl, token);
  const { pulled, kept } = await pull(serverUrl, token);
  await refreshServerStates(serverUrl, token);
  await setSetting("last_sync_at", new Date().toISOString());
  const pending = (await db.getFirstAsync<{ n: number }>("SELECT count(*) AS n FROM outbox WHERE state = 'pending'"))?.n ?? 0;
  return { sent, failed, pending, pulled, kept, uploaded, uploadErrors: errors };
}

export type OutboxSummary = {
  pending: number;
  sent: number;
  failed: { seq: number; op: string; record_type: string; error: string | null }[];
};

export async function outboxSummary(): Promise<OutboxSummary> {
  const db = await openDb();
  const counts = await db.getAllAsync<{ state: string; n: number }>("SELECT state, count(*) AS n FROM outbox GROUP BY state");
  const n = (state: string) => counts.find((c) => c.state === state)?.n ?? 0;
  const failed = await db.getAllAsync<{ seq: number; op: string; record_type: string; error: string | null }>(
    "SELECT seq, op, record_type, error FROM outbox WHERE state = 'failed' ORDER BY seq",
  );
  return { pending: n("pending"), sent: n("sent"), failed };
}

/** Puts a failed op back in the queue for the next sync. */
export async function retryFailed(seq: number) {
  const db = await openDb();
  await db.runAsync("UPDATE outbox SET state = 'pending', error = NULL WHERE seq = ? AND state = 'failed'", seq);
}

/** Drops a failed op: the server will never get that change. */
export async function discardFailed(seq: number) {
  const db = await openDb();
  await db.runAsync("DELETE FROM outbox WHERE seq = ? AND state = 'failed'", seq);
}
