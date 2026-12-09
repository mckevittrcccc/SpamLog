import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";
import { openDatabase } from "./db.js";

export const OPENAPI_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "openapi.json");

/** The OpenAPI document as committed: generated from the live route schemas. */
export async function renderOpenApi(): Promise<string> {
  const db = await openDatabase();
  const app = await buildApp({ db });
  await app.ready();
  const doc = JSON.stringify(app.swagger(), null, 2) + "\n";
  await app.close();
  await db.close();
  return doc;
}
