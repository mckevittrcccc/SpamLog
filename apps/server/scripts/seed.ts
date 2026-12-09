// Loads the synthetic scenario. The server accepts the token in .env when it starts.
// Usage: pnpm seed [--calls N] [--reset]   (N defaults to 50)

import { rmSync } from "node:fs";
import { newId } from "@spamlog/domain";
import { DEFAULT_SCENARIO, generateScenario, scenarioOfSize, TABLE_ORDER } from "@spamlog/synth";
import { assertServerStopped, blobDirs, dataDir } from "../src/datadir.js";
import { openDatabase } from "../src/db.js";
import { insertDataset } from "../src/load-dataset.js";
import { uploadSyntheticFiles } from "../src/mock.js";
import type { SqlExecutor } from "../src/migrations.js";

try {
  assertServerStopped();
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
const args = process.argv.slice(2);
const at = args.findIndex((a) => a === "--calls" || a.startsWith("--calls="));
const countText = at === -1 ? "50" : args[at]!.includes("=") ? args[at]!.split("=")[1] : args[at + 1];
const count = Number(countText);
if (!Number.isInteger(count) || count < 1 || count > 10_000) {
  console.error(`--calls must be a whole number from 1 to 10000, got ${countText}`);
  process.exit(1);
}

const dir = dataDir();
if (process.argv.includes("--reset")) {
  rmSync(dir, { recursive: true, force: true });
  rmSync(blobDirs().root, { recursive: true, force: true });
}

const db = await openDatabase(dir);
const existing = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM calls")).rows[0]!.n;
if (existing > 0) {
  await db.close();
  console.error(`${dir} already has ${existing} calls. Run \`pnpm seed --reset\` to start over.`);
  process.exit(1);
}

const { dataset, files } = generateScenario(scenarioOfSize(count));
// A registration 28 days before the synthetic week, so its first three days
// fall in the 31-day waiting period and the rest after it.
const registeredAt = new Date(DEFAULT_SCENARIO.weekStartUtcMs - 28 * 86_400_000).toISOString();
await db.transaction(async (tx) => {
  // The bytes are stored as uploaded; the server checks and backs them up when it starts.
  const rows = await uploadSyntheticFiles(tx, blobDirs(), dataset as unknown as Record<string, readonly unknown[]>, files);
  await insertDataset(tx as unknown as SqlExecutor, rows as never, TABLE_ORDER);
  // Seeded calls and companies are mock data: the web app's "Flush mock data" removes them.
  for (const [type, rows] of [["calls", dataset.calls], ["entities", dataset.entities]] as const) {
    for (const r of rows) await tx.query("INSERT INTO mock_records (record_type, record_id) VALUES ($1, $2)", [type, r.id]);
  }
  await tx.query("INSERT INTO dnc_registrations (id, phone_display, registered_at) VALUES ($1, $2, $3)", [
    newId(),
    "(214) 555-0100",
    registeredAt,
  ]);
});
await db.close();

console.log(`Seeded ${dataset.calls.length} calls and ${dataset.entities.length} entities into ${dir}`);
