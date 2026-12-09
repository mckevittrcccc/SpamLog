// Generates the SQL that must mirror packages/domain: enum types, assertion
// rule functions and state-machine triggers. Run `pnpm gen:sql`; a test fails
// if the committed files are stale.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { generateSql } from "../src/generated-sql.js";

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "..", "migrations");
const { types, triggers } = generateSql();
writeFileSync(join(dir, "0001_generated_types.sql"), types);
writeFileSync(join(dir, "0003_generated_triggers.sql"), triggers);
console.log("wrote 0001_generated_types.sql, 0003_generated_triggers.sql");
