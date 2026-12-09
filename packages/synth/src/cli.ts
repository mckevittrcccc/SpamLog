// Writes the synthetic scenario to packages/synth/out/dataset.json.
// Usage: pnpm synth [seed]

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateScenario } from "./dataset";

const seed = Number(process.argv[2] ?? 50);
if (!Number.isInteger(seed)) throw new Error(`seed must be an integer, got ${process.argv[2]}`);

const { dataset, truth } = generateScenario({ seed });
const outDir = join(dirname(fileURLToPath(import.meta.url)), "..", "out");
mkdirSync(outDir, { recursive: true });
const file = join(outDir, "dataset.json");
writeFileSync(file, JSON.stringify({ seed, truth, dataset }, null, 2));

const counts = Object.entries(dataset).map(([k, v]) => `${k}=${v.length}`).join(" ");
console.log(`${file}\n${counts}`);
