import { v7 } from "uuid";

/**
 * Client-generated, time-ordered IDs. Records created offline keep their
 * identity through sync, and op IDs double as idempotency keys.
 */
export function newId(): string {
  return v7();
}

/** Deterministic variant for fixtures: same inputs, same ID. */
export function idFrom(msecs: number, random: Uint8Array): string {
  return v7({ msecs, random });
}
