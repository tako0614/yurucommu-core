import {
  and,
  desc,
  eq,
  sql,
  type GetColumnData,
  type SQLWrapper,
} from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import {
  actors,
  follows,
  mediaUploads,
  notDeleted,
  objects,
  type Database,
} from "../../db/index.ts";
import { formatUsername, safeJsonParse } from "../lib/ap-ids.ts";
import {
  requireActor,
  sanitizeProfileFields,
  type AppContext,
} from "./actors-helpers.ts";

// The response budget covers the complete encoded JSON, including metadata,
// punctuation and UTF-8/JSON escaping. Never send a partial successful archive.
export const MAX_EXPORT_BYTES = 8 * 1024 * 1024;
// Bound round trips as well as response bytes. At the existing row caps this
// is <=32 collection reads plus the profile read, leaving room for auth on D1.
const MAX_EXPORT_PAGES_PER_COLLECTION = 8;
// Personal-portability row caps, in addition to the encoded response budget.
const MAX_EXPORT_POSTS = 5000;
const MAX_EXPORT_RELATIONS = 10000;
const MAX_EXPORT_MEDIA = 10000;

export function exportByteLimit(configured: string | undefined): number | null {
  if (configured === undefined) return MAX_EXPORT_BYTES;
  if (!/^[1-9][0-9]*$/.test(configured)) return null;
  const value = Number(configured);
  return Number.isSafeInteger(value) && value <= MAX_EXPORT_BYTES
    ? value
    : null;
}

export class ExportTooLarge extends Error {}
export class ExportInputTooLarge extends ExportTooLarge {}

// Separate from the encoded archive budget: stored JSON may contain whitespace
// that disappears during parsing. Share one input allowance across all pages.
export class ExportReadBudget {
  constructor(public remainingBytes: number) {}

  consume(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new Error("Invalid export input byte measurement");
    }
    if (bytes > this.remainingBytes) throw new ExportInputTooLarge();
    this.remainingBytes -= bytes;
  }
}

type ExportFields = Record<string, AnySQLiteColumn>;
type ExportRow<Fields extends ExportFields> = {
  [Key in keyof Fields]: GetColumnData<Fields[Key]>;
};

// Only the route's explicit, direct-column projections are accepted. Measure
// the original filtered/ordered/limited query and return its payload in ONE
// SQL snapshot. A separate preflight followed by an unconstrained read races
// concurrent writes. MATERIALIZED keeps cost evaluation inside the database;
// this bounds transfer/decoding, not database CPU or internal page storage.
export async function readExportPage<Fields extends ExportFields>(
  db: Database,
  budget: ExportReadBudget,
  fields: Fields,
  query: SQLWrapper,
  descendingKeys: readonly (keyof Fields & string)[] = [],
): Promise<ExportRow<Fields>[]> {
  const entries = Object.entries(fields);
  const column = (field: AnySQLiteColumn) =>
    sql`export_page.${sql.identifier(field.name)}`;
  const cost = sql.join(
    entries.map(
      ([, field]) => sql`coalesce(length(cast(${column(field)} as blob)), 0)`,
    ),
    sql` + `,
  );
  const payload = sql.join(
    entries.map(
      ([key, field]) => sql`${column(field)} as ${sql.identifier(key)}`,
    ),
    sql`, `,
  );
  const emptyPayload = sql.join(
    entries.map(([key]) => sql`null as ${sql.identifier(key)}`),
    sql`, `,
  );
  const order = descendingKeys.length
    ? sql`order by ${sql.join(
        descendingKeys.map((key) => sql`${sql.identifier(key)} desc`),
        sql`, `,
      )}`
    : sql``;
  // Authenticated requests use a read/write facade that accepts raw SELECT,
  // not a top-level WITH. Keep the guard intact and the CTE inside this read.
  const rows = await db.all<Record<string, unknown>>(sql`
    select * from (
    with export_page as materialized (${query.getSQL()}),
    export_budget as materialized (
      select coalesce(sum(${cost}), 0) as input_bytes,
             ${budget.remainingBytes} as max_bytes from export_page
    )
    select ${payload}, input_bytes as __export_input_bytes
    from export_page cross join export_budget where input_bytes <= max_bytes
    union all
    select ${emptyPayload}, input_bytes as __export_input_bytes
    from export_budget where input_bytes > max_bytes
    )
    ${order}
  `);
  budget.consume(rows.length ? Number(rows[0].__export_input_bytes) : 0);
  // db.all is raw across both adapters. Preserve the original projection's
  // schema column decoders and SQL nulls, rather than returning raw values.
  return rows.map(
    (row) =>
      Object.fromEntries(
        entries.map(([key, field]) => [
          key,
          row[key] === null ? null : field.mapFromDriverValue(row[key]),
        ]),
      ) as ExportRow<Fields>,
  );
}

export class ExportJsonWriter {
  private readonly chunks: string[] = [];
  private readonly encoder = new TextEncoder();
  private bytes = 0;

  constructor(private readonly maxBytes: number) {}

  append(json: string): void {
    const bytes = this.encoder.encode(json).byteLength;
    if (bytes > this.maxBytes - this.bytes) throw new ExportTooLarge();
    this.bytes += bytes;
    this.chunks.push(json);
  }

  value(value: unknown): void {
    this.append(JSON.stringify(value));
  }

  finish(): string {
    return this.chunks.join("");
  }
}

export async function writeExportCollection<T>(
  writer: ExportJsonWriter,
  readPage: (limit: number, offset: number) => PromiseLike<T[]>,
  rowLimit: number,
  toItem: (row: T) => unknown,
  ordered = false,
): Promise<void> {
  writer.append(
    ordered ? '{"type":"OrderedCollection","ordered_items":[' : '{"items":[',
  );
  const readPageSize = Math.ceil(rowLimit / MAX_EXPORT_PAGES_PER_COLLECTION);
  let total = 0;
  while (total < rowLimit) {
    const pageSize = Math.min(readPageSize, rowLimit - total);
    const rows = await readPage(pageSize, total);
    for (const row of rows) {
      if (total > 0) writer.append(",");
      writer.value(toItem(row));
      total++;
    }
    if (rows.length < pageSize) break;
  }
  // Keep the original row-cap/truncated semantics, including exact-cap cases.
  writer.append(`],"total_items":${total},"truncated":${total >= rowLimit}}`);
}

// Personal-portability JSON export, bounded by both rows and encoded bytes.
// This is a synchronous portability aid, not a streaming full backup.
export async function exportActorArchive(c: AppContext): Promise<Response> {
  const result = requireActor(c);
  if (result instanceof Response) return result;
  const maxBytes = exportByteLimit(c.env.YURUCOMMU_EXPORT_MAX_BYTES);
  if (maxBytes === null) {
    return c.json(
      {
        error: "Invalid export byte limit configuration",
        code: "EXPORT_LIMIT_INVALID",
      },
      503,
    );
  }
  const db = c.get("db");
  const actorApIdVal = result.ap_id;
  const inputBudget = new ExportReadBudget(maxBytes);
  const writer = new ExportJsonWriter(maxBytes);
  try {
    const profileFields = {
      apId: actors.apId,
      type: actors.type,
      preferredUsername: actors.preferredUsername,
      name: actors.name,
      summary: actors.summary,
      iconUrl: actors.iconUrl,
      headerUrl: actors.headerUrl,
      isPrivate: actors.isPrivate,
      role: actors.role,
      createdAt: actors.createdAt,
      fieldsJson: actors.fieldsJson,
      alsoKnownAsJson: actors.alsoKnownAsJson,
      movedTo: actors.movedTo,
    };
    const [profileRow] = await readExportPage(
      db,
      inputBudget,
      profileFields,
      db
        .select(profileFields)
        .from(actors)
        .where(eq(actors.apId, actorApIdVal))
        .limit(1),
    );
    if (!profileRow) return c.json({ error: "Actor not found" }, 404);

    writer.append(
      '{"@context":"https://www.w3.org/ns/activitystreams","exported_at":',
    );
    writer.value(new Date().toISOString());
    writer.append(',"actor":');
    writer.value({
      ap_id: profileRow.apId,
      type: profileRow.type,
      preferred_username: profileRow.preferredUsername,
      name: profileRow.name,
      summary: profileRow.summary,
      icon_url: profileRow.iconUrl,
      header_url: profileRow.headerUrl,
      is_private: profileRow.isPrivate,
      role: profileRow.role,
      created_at: profileRow.createdAt,
      fields: sanitizeProfileFields(safeJsonParse(profileRow.fieldsJson, [])),
      also_known_as: safeJsonParse<string[]>(profileRow.alsoKnownAsJson, []),
      moved_to: profileRow.movedTo,
      username: formatUsername(profileRow.apId, profileRow.preferredUsername),
    });
    const outboxFields = {
      apId: objects.apId,
      type: objects.type,
      content: objects.content,
      summary: objects.summary,
      attachmentsJson: objects.attachmentsJson,
      inReplyTo: objects.inReplyTo,
      visibility: objects.visibility,
      communityApId: objects.communityApId,
      published: objects.published,
      updated: objects.updated,
    };
    writer.append(',"outbox":');
    await writeExportCollection(
      writer,
      (limit, offset) =>
        readExportPage(
          db,
          inputBudget,
          outboxFields,
          db
            .select(outboxFields)
            .from(objects)
            .where(
              and(eq(objects.attributedTo, actorApIdVal), notDeleted(objects)),
            )
            .orderBy(desc(objects.published), desc(objects.apId))
            .limit(limit)
            .offset(offset),
          ["published", "apId"],
        ),
      MAX_EXPORT_POSTS,
      (p) => ({
        ap_id: p.apId,
        type: p.type,
        content: p.content,
        summary: p.summary,
        attachments: safeJsonParse(p.attachmentsJson, []),
        in_reply_to: p.inReplyTo,
        visibility: p.visibility,
        community_ap_id: p.communityApId,
        published: p.published,
        updated: p.updated,
      }),
      true,
    );
    const followingFields = {
      followingApId: follows.followingApId,
      status: follows.status,
      createdAt: follows.createdAt,
    };
    writer.append(',"following":');
    await writeExportCollection(
      writer,
      (limit, offset) =>
        readExportPage(
          db,
          inputBudget,
          followingFields,
          db
            .select(followingFields)
            .from(follows)
            .where(eq(follows.followerApId, actorApIdVal))
            .orderBy(desc(follows.createdAt), desc(follows.followingApId))
            .limit(limit)
            .offset(offset),
          ["createdAt", "followingApId"],
        ),
      MAX_EXPORT_RELATIONS,
      (f) => ({
        ap_id: f.followingApId,
        status: f.status,
        created_at: f.createdAt,
      }),
    );
    const followersFields = {
      followerApId: follows.followerApId,
      status: follows.status,
      createdAt: follows.createdAt,
    };
    writer.append(',"followers":');
    await writeExportCollection(
      writer,
      (limit, offset) =>
        readExportPage(
          db,
          inputBudget,
          followersFields,
          db
            .select(followersFields)
            .from(follows)
            .where(eq(follows.followingApId, actorApIdVal))
            .orderBy(desc(follows.createdAt), desc(follows.followerApId))
            .limit(limit)
            .offset(offset),
          ["createdAt", "followerApId"],
        ),
      MAX_EXPORT_RELATIONS,
      (f) => ({
        ap_id: f.followerApId,
        status: f.status,
        created_at: f.createdAt,
      }),
    );
    const mediaFields = {
      id: mediaUploads.id,
      r2Key: mediaUploads.r2Key,
      contentType: mediaUploads.contentType,
      size: mediaUploads.size,
      createdAt: mediaUploads.createdAt,
    };
    writer.append(',"media":');
    await writeExportCollection(
      writer,
      (limit, offset) =>
        readExportPage(
          db,
          inputBudget,
          mediaFields,
          db
            .select(mediaFields)
            .from(mediaUploads)
            .where(eq(mediaUploads.uploaderApId, actorApIdVal))
            .orderBy(desc(mediaUploads.createdAt), desc(mediaUploads.id))
            .limit(limit)
            .offset(offset),
          ["createdAt", "id"],
        ),
      MAX_EXPORT_MEDIA,
      (m) => ({
        id: m.id,
        key: m.r2Key,
        content_type: m.contentType,
        size: m.size,
        created_at: m.createdAt,
      }),
    );
    writer.append("}");
    c.header(
      "Content-Disposition",
      `attachment; filename="${profileRow.preferredUsername}-export.json"`,
    );
    return c.body(writer.finish(), 200, {
      "Content-Type": "application/json; charset=UTF-8",
    });
  } catch (error) {
    if (!(error instanceof ExportTooLarge)) throw error;
    const inputTooLarge = error instanceof ExportInputTooLarge;
    return c.json(
      {
        error: inputTooLarge
          ? "Export exceeds the synchronous input byte limit"
          : "Export exceeds the synchronous byte limit",
        code: inputTooLarge ? "EXPORT_INPUT_TOO_LARGE" : "EXPORT_TOO_LARGE",
        max_bytes: maxBytes,
      },
      413,
    );
  }
}
