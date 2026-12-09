import { networkInterfaces } from "node:os";
import { buildApp } from "./app.js";
import { blobDirs, dataDir, holdDataDir } from "./datadir.js";
import { openDatabase } from "./db.js";
import { acceptEnvToken, envToken } from "./envtoken.js";

const port = Number(process.env.PORT ?? 3000);
// Loopback by default. HOST=0.0.0.0 makes it reachable from the phone on the same network.
const host = process.env.HOST ?? "127.0.0.1";

// Addresses other devices on the network can use; none when listening on loopback only.
const lan =
  host === "0.0.0.0"
    ? Object.values(networkInterfaces())
        .flat()
        .filter((i) => i && i.family === "IPv4" && !i.internal)
        .map((i) => `http://${i!.address}:${port}`)
    : [];

const release = holdDataDir();
const db = await openDatabase(dataDir());
const envAccepted = await acceptEnvToken(db, envToken());
const app = await buildApp({
  db,
  logger: { level: process.env.LOG_LEVEL ?? "info" },
  serverUrls: lan,
  blobs: blobDirs(),
  // SPAMLOG_BLOB_DELAY_MS pauses before each processing step, to watch an upload go through its states.
  blobStepDelayMs: Number(process.env.SPAMLOG_BLOB_DELAY_MS ?? 0),
});

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await app.close();
  await db.close();
  release();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ port, host });
app.log.info(`docs at http://${host === "0.0.0.0" ? "localhost" : host}:${port}/docs`);
for (const url of lan) app.log.info(`reachable from the phone at ${url}`);
if (!envAccepted) app.log.warn("SPAMLOG_TOKEN in .env was revoked; delete that line and restart for a new one");
