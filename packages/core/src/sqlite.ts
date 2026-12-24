import { Database } from "bun:sqlite";

/** Open a SQLite file that another LM process may open at the same moment, and bring its tables up to date.
 *  The busy timeout comes first, so that every later step waits for the lock. When two connections want the
 *  one-time switch to WAL together, SQLite refuses one of them without waiting, so that step is tried again.
 *  `setup` runs in one write transaction, so two processes never both add the same column. */
export function openShared(path: string, setup: (db: Database) => void, options: { strict?: boolean } = {}): Database {
  const db = new Database(path, { create: true, ...options });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    for (let tries = 1; ; tries++)
      try {
        db.exec("PRAGMA journal_mode = WAL");
        break;
      } catch (error) {
        if (tries === 100 || !String((error as { code?: string }).code).startsWith("SQLITE_BUSY")) throw error;
        Bun.sleepSync(20);
      }
    db.transaction(() => setup(db)).immediate();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
