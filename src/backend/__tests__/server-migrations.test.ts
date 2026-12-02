import { expect, test } from "bun:test";
import { createClient } from "@libsql/client";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  openBunMigrationDatabase,
  runMigrations,
} from "../runtime/bun-migrations.ts";
import { buildLocalRuntimeEnvPassthrough } from "../server.ts";

test("Bun migrations share committed changes with libsql and skip applied scripts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yurucommu-migrations-"));
  try {
    const databasePath = join(dir, "fixture.sqlite");
    using db = openBunMigrationDatabase(databasePath);
    const applicationDb = createClient({ url: `file:${databasePath}` });
    try {
      const firstMigration = join(dir, "001_semicolons.sql");
      await writeFile(
        firstMigration,
        `CREATE TABLE demo (value TEXT);
           CREATE TRIGGER demo_ai AFTER INSERT ON demo
           BEGIN
             UPDATE demo SET value = value || ';trigger';
           END;
           INSERT INTO demo (value) VALUES ('literal; semicolon');`,
      );
      await writeFile(
        join(dir, "002_fts.sql"),
        `BEGIN IMMEDIATE;
           CREATE VIRTUAL TABLE messages USING fts5(body);
           INSERT INTO messages (body) VALUES ('reopened');
           COMMIT;`,
      );

      expect(db.query("PRAGMA journal_mode").get()).toEqual({
        journal_mode: "wal",
      });
      expect(db.query("PRAGMA synchronous").get()).toEqual({
        synchronous: 1,
      });
      await runMigrations(db, dir);
      await writeFile(firstMigration, "invalid SQL");
      await runMigrations(db, dir);

      const demo = await applicationDb.execute("SELECT value FROM demo");
      expect(demo.rows.map((row) => row.value)).toEqual([
        "literal; semicolon;trigger",
      ]);
      const messages = await applicationDb.execute(
        "SELECT body FROM messages WHERE messages MATCH 'reopened'",
      );
      expect(messages.rows.map((row) => row.body)).toEqual(["reopened"]);
      const ledger = await applicationDb.execute(
        "SELECT name FROM yurucommu_migrations ORDER BY id",
      );
      expect(ledger.rows.map((row) => row.name)).toEqual([
        "001_semicolons.sql",
        "002_fts.sql",
      ]);
    } finally {
      applicationDb.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Bun migrations roll back a failing script without recording it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yurucommu-migrations-"));
  try {
    using db = openBunMigrationDatabase(":memory:");
    await writeFile(
      join(dir, "001_fails.sql"),
      "CREATE TABLE draft (value TEXT); INSERT INTO missing_table VALUES ('value');",
    );
    await expect(runMigrations(db, dir)).rejects.toThrow(
      "no such table: missing_table",
    );
    expect(
      db.query("SELECT name FROM sqlite_master WHERE name = 'draft'").get(),
    ).toBeNull();
    expect(db.query("SELECT name FROM yurucommu_migrations").all()).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("local server forwards single-user OIDC authority configuration", () => {
  const source = {
    OIDC_OWNER_SUB: "takos:owner",
    TAKOSUMI_ACCOUNTS_OWNER_SUB: "takos:fallback-owner",
    ALLOW_UNPINNED_OWNER_CLAIM: "false",
    OIDC_ALLOWED_SUBS: "takos:member",
    YURUCOMMU_SESSION_HASH_SALT: "local-test-salt",
    YURUCOMMU_STRICT_READINESS: "true",
  };

  expect(buildLocalRuntimeEnvPassthrough(source)).toMatchObject(source);
});
