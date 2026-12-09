import * as SQLite from "expo-sqlite";
import { LOCAL_MIGRATIONS } from "./schema";

export type Db = SQLite.SQLiteDatabase;

let opening: Promise<Db> | null = null;

/** Opens the local database once and applies pending migrations (PRAGMA user_version). */
export function openDb(): Promise<Db> {
  opening ??= (async () => {
    const db = await SQLite.openDatabaseAsync("spamlog.db");
    await db.execAsync("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    const row = await db.getFirstAsync<{ user_version: number }>("PRAGMA user_version");
    const current = row?.user_version ?? 0;
    for (let v = current; v < LOCAL_MIGRATIONS.length; v++) {
      await db.withExclusiveTransactionAsync(async (txn) => {
        await txn.execAsync(LOCAL_MIGRATIONS[v]!);
        await txn.execAsync(`PRAGMA user_version = ${v + 1}`);
      });
    }
    return db;
  })();
  return opening;
}
