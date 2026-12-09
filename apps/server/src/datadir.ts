import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_DATA_DIR } from "./db.js";

// The development database is an embedded Postgres in a folder. Only one
// process may open it at a time, so the server holds a pid file and the CLI
// commands refuse to run while it is alive.

export const dataDir = () => process.env.SPAMLOG_DATA_DIR ?? DEFAULT_DATA_DIR;
/** Uploaded files live beside the database; the backup folder can be moved (e.g. to another drive). */
export const blobDirs = () => ({
  root: join(dirname(dataDir()), "blobs"),
  backup: process.env.SPAMLOG_BACKUP_DIR ?? join(dirname(dataDir()), "backup"),
});
const pidFile = () => join(dirname(dataDir()), "server.pid");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function assertServerStopped(): void {
  const file = pidFile();
  if (!existsSync(file)) return;
  const pid = Number(readFileSync(file, "utf8"));
  if (Number.isInteger(pid) && alive(pid) && pid !== process.pid) {
    throw new Error(`The dev server (pid ${pid}) has the database open. Stop it first.`);
  }
  rmSync(file, { force: true });
}

export function holdDataDir(): () => void {
  assertServerStopped();
  mkdirSync(dirname(pidFile()), { recursive: true });
  writeFileSync(pidFile(), String(process.pid));
  return () => rmSync(pidFile(), { force: true });
}
