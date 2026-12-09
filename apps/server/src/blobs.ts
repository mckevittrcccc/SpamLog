import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { newId, type BlobState } from "@spamlog/domain";
import type { BlobStatus } from "@spamlog/api";
import { iso, type Db, type Queryable } from "./db.js";
import { ApiError } from "./errors.js";

// Uploaded files. An upload is only written to disk and recorded as
// `received`; the worker then takes each file through the blob machine:
//   received  → verified   the bytes on disk hash to the name they were sent under
//   verified  → preserved  copied into primary storage, synced, read back
//   preserved → backed_up  copied to the backup folder, synced, read back
// Every step adds a custody event. Unfinished files are picked up again when
// the server starts. Files no record refers to any more are deleted.

export const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

const HEX64 = /^[0-9a-f]{64}$/;
const IN_PROGRESS: readonly BlobState[] = ["received", "verified", "preserved"];

export type BlobDirs = { root: string; backup: string };

const incomingPath = (dirs: BlobDirs, sha: string) => join(dirs.root, "incoming", sha);
const primaryPath = (dirs: BlobDirs, sha: string) => join(dirs.root, "primary", sha.slice(0, 2), sha);
const backupPath = (dirs: BlobDirs, sha: string) => join(dirs.backup, sha.slice(0, 2), sha);

async function hashFile(path: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { sha256: hash.digest("hex"), size };
}

async function syncPath(path: string) {
  const fh = await open(path, "r");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Copies, syncs, then renames into place, so `dest` is never half written. */
async function durableCopy(src: string, dest: string) {
  await mkdir(join(dest, ".."), { recursive: true });
  const tmp = `${dest}.${randomBytes(4).toString("hex")}.part`;
  await copyFile(src, tmp);
  await syncPath(tmp);
  await rename(tmp, dest);
}

async function custody(q: Queryable, sha: string, kind: string, actor: string, detail: Record<string, unknown> = {}) {
  await q.query("INSERT INTO custody_events (id, blob_sha256, kind, actor, detail) VALUES ($1, $2, $3, $4, $5)", [
    newId(),
    sha,
    kind,
    actor,
    JSON.stringify(detail),
  ]);
}

type BlobRow = {
  sha256: string;
  size_bytes: number | string;
  state: BlobState;
  failure_reason: string | null;
  received_at: Date;
  verified_at: Date | null;
  preserved_at: Date | null;
  backed_up_at: Date | null;
};

export async function blobStatus(q: Queryable, sha: string): Promise<BlobStatus | null> {
  const row = (await q.query<BlobRow>("SELECT * FROM blobs WHERE sha256 = $1", [sha])).rows[0];
  if (!row) return null;
  const events = await q.query<{ kind: BlobStatus["custody"][number]["kind"]; actor: string; occurred_at: Date; detail: Record<string, unknown> }>(
    "SELECT kind, actor, occurred_at, detail FROM custody_events WHERE blob_sha256 = $1 ORDER BY occurred_at, id",
    [sha],
  );
  return {
    sha256: row.sha256,
    size_bytes: Number(row.size_bytes),
    state: row.state,
    failure_reason: row.failure_reason,
    received_at: iso(row.received_at),
    verified_at: iso(row.verified_at),
    preserved_at: iso(row.preserved_at),
    backed_up_at: iso(row.backed_up_at),
    custody: events.rows.map((e) => ({ ...e, occurred_at: iso(e.occurred_at) })),
  };
}

export const inProgress = (state: BlobState) => IN_PROGRESS.includes(state);

/**
 * Records bytes already written to `incoming/<sha>` as received. Call inside
 * the transaction that makes the file visible, so a sweep can't see the file
 * without its row. A failed blob is reset to received; any other existing blob
 * is left alone (returns false).
 */
export async function recordReceived(tx: Queryable, sha: string, size: number, actor: string): Promise<boolean> {
  const current = (await tx.query<{ state: BlobState }>("SELECT state FROM blobs WHERE sha256 = $1", [sha])).rows[0];
  const storage = join("incoming", sha);
  if (!current) {
    await tx.query("INSERT INTO blobs (sha256, size_bytes, state, storage_path) VALUES ($1, $2, 'received', $3)", [sha, size, storage]);
  } else if (current.state === "failed") {
    await tx.query(
      `UPDATE blobs SET state = 'received', failure_reason = NULL, size_bytes = $2, storage_path = $3, received_at = now(),
              verified_at = NULL, preserved_at = NULL, backed_up_at = NULL WHERE sha256 = $1`,
      [sha, size, storage],
    );
  } else {
    return false;
  }
  await custody(tx, sha, "upload_completed", actor, { size_bytes: size });
  return true;
}

/** Writes bytes for mock data and seeding (in the caller's transaction). */
export async function storeBytes(tx: Queryable, dirs: BlobDirs, sha: string, bytes: Uint8Array, actor: string) {
  await mkdir(join(dirs.root, "incoming"), { recursive: true });
  const exists = (await tx.query("SELECT 1 FROM blobs WHERE sha256 = $1 AND state <> 'failed'", [sha])).rows.length > 0;
  if (exists) return;
  await writeFile(incomingPath(dirs, sha), bytes);
  await recordReceived(tx, sha, bytes.length, actor);
}

export class BlobStore {
  private running: Promise<void> | null = null;
  private again = false;

  constructor(
    private readonly db: Db,
    readonly dirs: BlobDirs,
    private readonly opts: { stepDelayMs?: number; log?: (msg: string, err?: unknown) => void } = {},
  ) {}

  primaryPath(sha: string) {
    return primaryPath(this.dirs, sha);
  }

  /** Removes uploads cut off by a restart, then resumes unfinished files. */
  async start() {
    await mkdir(join(this.dirs.root, "incoming"), { recursive: true });
    for (const name of await readdir(join(this.dirs.root, "incoming"))) {
      if (name.endsWith(".part")) await rm(join(this.dirs.root, "incoming", name), { force: true });
    }
    this.kick();
  }

  /** Streams an upload to disk and records it as received. Returns false if the server already had it. */
  async receive(sha: string, body: Readable, actor: string): Promise<boolean> {
    const dir = join(this.dirs.root, "incoming");
    await mkdir(dir, { recursive: true });
    const part = join(dir, `${sha}.${randomBytes(4).toString("hex")}.part`);
    let size = 0;
    try {
      await pipeline(
        body,
        async function* (source) {
          for await (const chunk of source) {
            size += (chunk as Buffer).length;
            if (size > MAX_UPLOAD_BYTES) throw new ApiError("payload_too_large", `Files over ${MAX_UPLOAD_BYTES} bytes aren't accepted.`);
            yield chunk;
          }
        },
        createWriteStream(part),
      );
      await syncPath(part);
      return await this.db.transaction(async (tx) => {
        const fresh = await recordReceived(tx, sha, size, actor);
        if (fresh) await rename(part, incomingPath(this.dirs, sha));
        return fresh;
      });
    } finally {
      await rm(part, { force: true });
    }
  }

  /** Runs the worker soon. Safe to call often. */
  kick() {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = (async () => {
      do {
        this.again = false;
        try {
          await this.sweep();
          await this.advanceAll();
        } catch (err) {
          this.opts.log?.("blob worker pass failed", err);
        }
      } while (this.again);
    })().finally(() => {
      this.running = null;
    });
  }

  /** Resolves when the worker has nothing left to do. */
  async idle() {
    while (this.running) await this.running;
  }

  private async advanceAll() {
    const rows = await this.db.query<{ sha256: string }>(
      "SELECT sha256 FROM blobs WHERE state IN ('received', 'verified', 'preserved') ORDER BY received_at, sha256",
    );
    for (const { sha256 } of rows.rows) {
      try {
        while (await this.step(sha256));
      } catch (err) {
        // Left where it is; tried again on the next pass or restart.
        this.opts.log?.(`blob ${sha256} not advanced`, err);
      }
    }
  }

  private async fail(sha: string, from: BlobState, reason: string) {
    await this.db.transaction(async (tx) => {
      const r = await tx.query("UPDATE blobs SET state = 'failed', failure_reason = $3 WHERE sha256 = $1 AND state = $2", [sha, from, reason]);
      if ((r.affectedRows ?? 0) > 0) await custody(tx, sha, "integrity_check_failed", "server", { reason });
    });
  }

  /** Moves one blob one step. Returns true if it moved and may move again. */
  private async step(sha: string): Promise<boolean> {
    const row = (await this.db.query<{ state: BlobState; size_bytes: number | string }>("SELECT state, size_bytes FROM blobs WHERE sha256 = $1", [sha]))
      .rows[0];
    if (!row || !inProgress(row.state)) return false;
    if (this.opts.stepDelayMs) await new Promise((r) => setTimeout(r, this.opts.stepDelayMs));
    const size = Number(row.size_bytes);
    const advance = async (to: BlobState, set: string, kind: string, detail: Record<string, unknown>, params: unknown[] = []) =>
      this.db.transaction(async (tx) => {
        const r = await tx.query(`UPDATE blobs SET state = '${to}', ${set} WHERE sha256 = $1 AND state = $2`, [sha, row.state, ...params]);
        if ((r.affectedRows ?? 0) === 0) return false;
        await custody(tx, sha, kind, "server", detail);
        return true;
      });

    if (row.state === "received") {
      const got = await hashFile(incomingPath(this.dirs, sha)).catch(() => null);
      if (!got) {
        await this.fail(sha, "received", "The uploaded file is missing.");
        return false;
      }
      if (got.sha256 !== sha || got.size !== size) {
        await rm(incomingPath(this.dirs, sha), { force: true });
        await this.fail(sha, "received", `The bytes hash to ${got.sha256} (${got.size} bytes), not the name they were uploaded under.`);
        return false;
      }
      return advance("verified", "verified_at = now()", "server_verified", { sha256: got.sha256, size_bytes: got.size });
    }

    if (row.state === "verified") {
      const dest = primaryPath(this.dirs, sha);
      await durableCopy(incomingPath(this.dirs, sha), dest);
      const back = await hashFile(dest);
      if (back.sha256 !== sha) {
        await this.fail(sha, "verified", "The stored copy did not read back the same.");
        return false;
      }
      const moved = await advance("preserved", "preserved_at = now(), storage_path = $3", "preserved", { path: join("primary", sha.slice(0, 2), sha) }, [
        join("primary", sha.slice(0, 2), sha),
      ]);
      if (moved) await rm(incomingPath(this.dirs, sha), { force: true });
      return moved;
    }

    // preserved
    const dest = backupPath(this.dirs, sha);
    await durableCopy(primaryPath(this.dirs, sha), dest);
    const back = await hashFile(dest);
    if (back.sha256 !== sha) {
      await this.fail(sha, "preserved", "The backup copy did not read back the same.");
      return false;
    }
    await advance("backed_up", "backed_up_at = now(), last_integrity_check_at = now()", "backed_up", { folder: "backup" });
    return false;
  }

  /** Deletes blobs no file record names any more, then files no blob owns. */
  private async sweep() {
    // Files are listed before rows are read: a file that appears later isn't
    // listed, and one listed already has its row committed (a file is made
    // visible inside the transaction that records it).
    const files: { sha: string; path: string }[] = [];
    const collect = async (dir: string, nested: boolean) => {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        return;
      }
      for (const name of names) {
        if (nested && /^[0-9a-f]{2}$/.test(name)) await collect(join(dir, name), false);
        else if (HEX64.test(name)) files.push({ sha: name, path: join(dir, name) });
      }
    };
    await collect(join(this.dirs.root, "incoming"), false);
    await collect(join(this.dirs.root, "primary"), true);
    await collect(this.dirs.backup, true);

    await this.db.transaction(async (tx) => {
      const orphans = (
        await tx.query<{ sha256: string }>("SELECT sha256 FROM blobs b WHERE NOT EXISTS (SELECT 1 FROM evidence e WHERE e.sha256 = b.sha256)")
      ).rows.map((r) => r.sha256);
      if (orphans.length === 0) return;
      await tx.query("SET LOCAL spamlog.purge = 'on'");
      await tx.query("DELETE FROM custody_events WHERE blob_sha256 = ANY($1)", [orphans]);
      await tx.query("DELETE FROM blobs WHERE sha256 = ANY($1)", [orphans]);
    });
    const owned = new Set((await this.db.query<{ sha256: string }>("SELECT sha256 FROM blobs")).rows.map((r) => r.sha256));
    for (const f of files) if (!owned.has(f.sha)) await rm(f.path, { force: true });
  }
}
