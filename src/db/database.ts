import type { D1Result } from "@cloudflare/workers-types";
import type { ResultSet } from "@libsql/client";
import type { BatchItem } from "drizzle-orm/batch";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type { SqliteRemoteResult } from "drizzle-orm/sqlite-proxy";
import type * as schema from "./schema.ts";

/** The common query surface with each supported driver's result metadata. */
export type Database = BaseSQLiteDatabase<
  "async",
  D1Result | ResultSet | SqliteRemoteResult,
  typeof schema
>;

/** A driver-executable statement, as accepted by `db.batch([...])`. */
export type D1Statement = BatchItem<"sqlite">;

export type D1Batch = [D1Statement, ...D1Statement[]];

/** The atomic batch capability of the concrete database adapters. */
export type BatchDatabase = Database & {
  batch(statements: Readonly<D1Batch>): Promise<unknown>;
};
