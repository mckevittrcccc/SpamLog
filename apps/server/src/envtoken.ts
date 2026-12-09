import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { newId } from "@spamlog/domain";
import { sha256, type Queryable } from "./db.js";

// One token for this machine's own use (web app, curl), kept in the repo's
// .env so it survives database resets. The server accepts it as the device
// named "env". Phones still get their own token by pairing.

export const ENV_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".env");
export const ENV_DEVICE = "env";

/** Reads SPAMLOG_TOKEN from .env, adding a new one to the file if it has none. */
export function envToken(file = ENV_FILE): string {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const found = /^SPAMLOG_TOKEN=(\S+)\s*$/m.exec(text)?.[1];
  if (found) return found;
  const token = `slt_${randomBytes(32).toString("base64url")}`;
  appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}SPAMLOG_TOKEN=${token}\n`);
  return token;
}

/**
 * Makes the token valid as device "env", revoking an "env" token it replaced.
 * A token that was revoked stays revoked: returns false.
 */
export async function acceptEnvToken(db: Queryable, token: string): Promise<boolean> {
  const hash = sha256(token);
  const known = (await db.query<{ revoked_at: Date | null }>("SELECT revoked_at FROM devices WHERE token_sha256 = $1", [hash])).rows[0];
  if (known) return known.revoked_at === null;
  await db.query("UPDATE devices SET revoked_at = now() WHERE name = $1 AND revoked_at IS NULL", [ENV_DEVICE]);
  await db.query("INSERT INTO devices (id, name, token_sha256) VALUES ($1, $2, $3)", [newId(), ENV_DEVICE, hash]);
  return true;
}
