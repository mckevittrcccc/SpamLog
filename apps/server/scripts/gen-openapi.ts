// Writes apps/server/openapi.json from the route schemas. A test fails if the
// committed file is stale.

import { writeFileSync } from "node:fs";
import { OPENAPI_PATH, renderOpenApi } from "../src/openapi.js";

writeFileSync(OPENAPI_PATH, await renderOpenApi());
console.log(`wrote ${OPENAPI_PATH}`);
