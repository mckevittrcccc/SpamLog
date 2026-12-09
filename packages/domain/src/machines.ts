import type { BlobState, LocalUploadState, OutboxState } from "./enums";

/**
 * A state machine is a plain table of allowed transitions. The same tables are
 * enforced in TypeScript (`canTransition`) and compiled into Postgres trigger
 * functions by the SQL generator, so both sides reject the same moves.
 */
export type Machine<S extends string> = {
  readonly name: string;
  readonly transitions: { readonly [From in S]: readonly S[] };
};

function machine<S extends string>(name: string, transitions: { [From in S]: readonly S[] }): Machine<S> {
  return { name, transitions };
}

export function canTransition<S extends string>(m: Machine<S>, from: S, to: S): boolean {
  if (from === to) return true;
  return m.transitions[from].includes(to);
}

export class TransitionError extends Error {
  constructor(machineName: string, from: string, to: string) {
    super(`${machineName}: transition ${from} → ${to} is not allowed`);
    this.name = "TransitionError";
  }
}

export function assertTransition<S extends string>(m: Machine<S>, from: S, to: S): void {
  if (!canTransition(m, from, to)) throw new TransitionError(m.name, from, to);
}

/** Phone side of an import. `awaiting_upload → uploaded` is the dedup shortcut. */
export const localUploadMachine = machine<LocalUploadState>("local_upload", {
  imported_local: ["awaiting_upload", "failed"],
  awaiting_upload: ["uploading", "uploaded", "failed"],
  uploading: ["uploaded", "awaiting_upload", "failed"],
  // The server failed the bytes it was sent; the phone sends them again.
  uploaded: ["awaiting_upload"],
  failed: ["awaiting_upload"],
});

/** Phone outbox. A failed op is retried (back to pending) or discarded (row deleted). */
export const outboxMachine = machine<OutboxState>("outbox", {
  pending: ["sent", "failed"],
  sent: [],
  failed: ["pending"],
});

/**
 * Server side of stored bytes. Each step requires its own check:
 * received → verified (server re-hash matches), verified → preserved (moved,
 * fsynced, read back), preserved → backed_up (snapshot confirmed to contain it).
 * A failed integrity check can demote preserved/backed_up to failed; recovery
 * restarts at received (re-upload or restore) and climbs again.
 */
export const blobMachine = machine<BlobState>("blob", {
  received: ["verified", "failed"],
  verified: ["preserved", "failed"],
  preserved: ["backed_up", "failed"],
  backed_up: ["failed"],
  failed: ["received"],
});

/** Machines compiled into SQL: table.column → machine. */
export const SQL_MACHINES = [
  { table: "blobs", column: "state", machine: blobMachine },
] as const;

/** Machines compiled into phone SQLite triggers: table.column → machine. */
export const SQLITE_MACHINES = [
  { table: "outbox", column: "state", machine: outboxMachine },
  { table: "evidence", column: "local_state", machine: localUploadMachine },
] as const;

function sqlLit(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** SQLite triggers that reject unknown states on insert and disallowed transitions on update. */
export function sqliteMachineTriggers(table: string, column: string, m: Machine<string>): string {
  const states = Object.keys(m.transitions).map(sqlLit).join(", ");
  const allowed = Object.entries(m.transitions)
    .filter(([, tos]) => tos.length > 0)
    .map(([from, tos]) => `(OLD.${column} = ${sqlLit(from)} AND NEW.${column} IN (${tos.map(sqlLit).join(", ")}))`);
  const ok = allowed.length > 0 ? allowed.join(" OR ") : "0";
  return [
    `CREATE TRIGGER ${table}_${column}_valid BEFORE INSERT ON ${table}`,
    `  WHEN NEW.${column} NOT IN (${states})`,
    `  BEGIN SELECT RAISE(ABORT, '${m.name}: unknown state'); END;`,
    `CREATE TRIGGER ${table}_${column}_transition BEFORE UPDATE OF ${column} ON ${table}`,
    `  WHEN NEW.${column} IS NOT OLD.${column} AND NOT (${ok})`,
    `  BEGIN SELECT RAISE(ABORT, '${m.name}: transition not allowed'); END;`,
  ].join("\n");
}
