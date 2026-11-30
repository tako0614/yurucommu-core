import type { D1Result } from "@cloudflare/workers-types";
import type { ResultSet } from "@libsql/client";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type { SqliteRemoteResult } from "drizzle-orm/sqlite-proxy";
import type * as schema from "./schema.ts";

/** The common query surface with each supported driver's result metadata. */
export type Database = BaseSQLiteDatabase<
  "async",
  D1Result | ResultSet | SqliteRemoteResult,
  typeof schema
>;
