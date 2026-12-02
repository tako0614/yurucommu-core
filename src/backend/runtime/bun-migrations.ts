import type { Database as BunSQLiteDatabase } from "bun:sqlite";
import { readdir, readFile } from "node:fs/promises";
import { logger } from "../lib/logger.ts";

const log = logger.child({ component: "server.bootstrap" });

/** Open the native SQLite connection used by the Bun migration runner. */
export function openBunMigrationDatabase(filename: string): BunSQLiteDatabase {
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
  const db = new Database(filename);
  db.exec("PRAGMA journal_mode = WAL");
  // With WAL this connection can commit each migration without a per-statement fsync.
  db.exec("PRAGMA synchronous = NORMAL");
  return db;
}

export async function runMigrations(
  db: BunSQLiteDatabase,
  migrationsDir: string,
): Promise<void> {
  const entries: string[] = [];
  for (const entry of await readdir(migrationsDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".sql")) {
      entries.push(entry.name);
    }
  }
  entries.sort();

  db.exec(`
    CREATE TABLE IF NOT EXISTS yurucommu_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      applied_at TEXT DEFAULT (datetime('now'))
    )
  `);

  const appliedStmt = db.prepare<{ name: string }, []>(
    "SELECT name FROM yurucommu_migrations",
  );
  let applied: Array<{ name: string }>;
  try {
    applied = appliedStmt.all();
  } finally {
    appliedStmt.finalize();
  }
  const appliedSet = new Set(applied.map((r) => r.name));

  for (const file of entries) {
    if (appliedSet.has(file)) {
      log.debug("Migration already applied, skipping", {
        event: "server.migration.skipped",
        migration: file,
      });
      continue;
    }

    log.info("Applying migration", {
      event: "server.migration.applying",
      migration: file,
    });
    const sql = await readFile(`${migrationsDir}/${file}`, "utf8");

    // If a migration file manages its own transaction, do not wrap it again —
    // nesting BEGIN inside an open transaction is a SQLite error. Detect a
    // leading BEGIN [IMMEDIATE|DEFERRED|EXCLUSIVE|TRANSACTION] anywhere in the
    // file (ignoring SQL line comments / leading whitespace).
    const ownsTransaction =
      /(^|\n)\s*BEGIN(\s+(IMMEDIATE|DEFERRED|EXCLUSIVE|TRANSACTION))?\s*;/i.test(
        sql,
      );

    // Wrap the schema change AND its migration ledger bookkeeping in one
    // transaction so the whole file commits with a single fsync, and so a
    // failure rolls back both the schema and the tracking record together.
    // Use the driver's transaction() wrapper (BEGIN/COMMIT/ROLLBACK handled
    // internally, committing with one fsync) rather than issuing BEGIN/COMMIT
    // as separate exec scripts. If the migration file manages its own
    // transaction, run it directly to avoid nesting BEGIN inside an open
    // transaction (a SQLite error).
    const applyMigration = () => {
      db.exec(sql);

      const markAppliedStmt = db.prepare(
        "INSERT INTO yurucommu_migrations (name) VALUES (?)",
      );
      try {
        markAppliedStmt.run(file);
      } finally {
        markAppliedStmt.finalize();
      }
    };

    try {
      if (ownsTransaction) {
        applyMigration();
      } else {
        db.transaction(applyMigration)();
      }
    } catch (e) {
      log.error("Error executing migration", {
        event: "server.migration.error",
        migration: file,
        error: e,
      });
      throw e;
    }

    log.info("Migration applied successfully", {
      event: "server.migration.applied",
      migration: file,
    });
  }
}
