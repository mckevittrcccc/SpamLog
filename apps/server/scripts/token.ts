// Usage: pnpm run token create <name> | pnpm run token revoke <name> | pnpm run token list

import { createDevice, listDevices, revokeDevice } from "../src/auth.js";
import { assertServerStopped, dataDir } from "../src/datadir.js";
import { openDatabase } from "../src/db.js";

const [command, name] = process.argv.slice(2);
const usage = "Usage: pnpm run token create <name> | pnpm run token revoke <name> | pnpm run token list";
if (!command || (command !== "list" && !name)) {
  console.error(usage);
  process.exit(1);
}

try {
  assertServerStopped();
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
const db = await openDatabase(dataDir());
try {
  if (command === "create") {
    const { token } = await createDevice(db, name!);
    console.log(`Token for "${name}" (shown once):\n${token}`);
  } else if (command === "revoke") {
    if (!(await revokeDevice(db, name!))) {
      console.error(`No active token named "${name}".`);
      process.exitCode = 1;
    }
  } else if (command === "list") {
    for (const d of await listDevices(db)) {
      console.log(`${d.name}\tcreated ${d.created_at.toISOString()}${d.revoked_at ? `\trevoked ${d.revoked_at.toISOString()}` : ""}`);
    }
  } else {
    console.error(usage);
    process.exitCode = 1;
  }
} finally {
  await db.close();
}
