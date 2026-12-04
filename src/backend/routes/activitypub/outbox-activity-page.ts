import { and, count, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import type { Database } from "../../../db/index.ts";
import { activities, objects, outboxRevocations } from "../../../db/index.ts";
import { NO_AUDIENCE_PREDICATE } from "../../lib/community-visibility.ts";
import { operatorActorNotBlockedSql } from "../../lib/blocklist.ts";

import { safeJsonParse } from "../../lib/ap-ids.ts";
import { encodeCursor, type Cursor } from "./collection-cursor.ts";

// ---------------------------------------------------------------------------
// Outbox visibility gate
// ---------------------------------------------------------------------------
//
// An actor's public outbox is fetchable by ANY (typically unauthenticated)
// caller, so it MUST NOT leak the bodies of non-public activities. We mirror
// the gate that `GET /ap/objects/:id` applies: only ever surface `Create` /
// `Announce` activities that are publicly shareable. For `Create` (and any
// `Announce` whose referenced object lives in our local `objects` table) the
// gate reads the stored object `visibility` (`public` / `unlisted`).
//
// However an `Announce` of a *remote* post has no local `objects` row, so an
// INNER JOIN would silently drop legitimate public boosts. We therefore use a
// LEFT JOIN and additionally admit an `Announce` with no local object when its
// own addressing (read from `activities.rawJson`) is public-addressed. The
// count query shares the identical join + gate so `totalItems` matches the
// items actually returned. Followers-only / direct (DM) Creates and bookkeeping
// activities (Follow/Like/Undo) are never emitted to the unauthenticated outbox.

/** Object visibilities that are safe to surface in a public outbox. */
const PUBLIC_OUTBOX_VISIBILITIES = ["public", "unlisted"] as const;

/** Activity types that carry an authored object and may appear in an outbox. */
const PUBLIC_OUTBOX_ACTIVITY_TYPES = ["Create", "Announce"] as const;

const PUBLIC_COLLECTION = "https://www.w3.org/ns/activitystreams#Public";

/**
 * SQL predicate (over `activities.rawJson`) admitting an `Announce` whose
 * referenced object is NOT present in the local `objects` table (LEFT JOIN
 * produced a NULL `objects.apId`) but whose own addressing is public — i.e. a
 * boost of a remote post. Only exact string IRIs in root `to` / `cc` (scalar
 * or array) count as addressing. Invalid JSON and duplicate addressing keys
 * are excluded before pagination/counting: JSON1 and JSON.parse otherwise
 * disagree about which duplicate property supplies the emitted audience.
 */
function remotePublicAnnounceGate() {
  return and(
    eq(activities.type, "Announce"),
    sql`${objects.apId} IS NULL`,
    sql`EXISTS (
      WITH addressing AS (
        SELECT key, type, value
        FROM json_each(CASE WHEN json_valid(${activities.rawJson})
          THEN ${activities.rawJson} ELSE '{}' END)
        WHERE key IN ('to', 'cc')
      )
      SELECT 1 FROM addressing AS address
      WHERE NOT EXISTS (
        SELECT 1 FROM addressing GROUP BY key HAVING count(*) > 1
      ) AND (
        (address.type = 'text' AND address.value = ${PUBLIC_COLLECTION})
        OR (address.type = 'array' AND EXISTS (
          SELECT 1
          FROM json_each(CASE WHEN address.type = 'array'
            THEN address.value ELSE '[]' END) AS recipient
          WHERE recipient.type = 'text' AND recipient.value = ${PUBLIC_COLLECTION}
        ))
      )
    )`,
  );
}

/**
 * Predicate restricting outbound activities to the publicly-shareable subset:
 * `Create` / `Announce` whose locally-joined object is `public` / `unlisted`
 * AND carries no extra audience (i.e. is NOT community-addressed),
 * OR an `Announce` of a non-local object whose own addressing is public.
 * Used in both the row query and the count query so `totalItems` matches the
 * items actually returned.
 *
 * The `NO_AUDIENCE_PREDICATE` (`objects.audienceJson = "[]"`) is essential: a
 * community-scoped Note is stored with `visibility = "public"` but carries a
 * non-empty `audienceJson = [communityApId]`. Without this guard the full
 * Create envelope (including `object.content`) of a private-community post would
 * leak to any unauthenticated outbox caller — exactly the gate that
 * `GET /ap/objects/:id` applies via `canViewerReadObject`. We exclude ALL
 * community/addressed activities from the public outbox (we cannot cheaply
 * resolve per-community visibility in this list query, and a non-empty audience
 * already keeps the post out of public feeds), so `totalItems` matches the
 * emitted items. The remote-`Announce` branch joins to a NULL `objects` row
 * (so it has no local audience to leak) and is intentionally unaffected.
 */
function publicOutboxGate() {
  return and(
    inArray(activities.type, [...PUBLIC_OUTBOX_ACTIVITY_TYPES]),
    or(
      and(
        NO_AUDIENCE_PREDICATE,
        // Outbox = the actor's permanent POSTS. Stories (type='Story') are
        // ephemeral, followers-reach content stored with visibility='public';
        // without this they pass the visibility gate and surface in the public
        // outbox (readable by non-followers, and lingering after they expire).
        eq(objects.type, "Note"),
        inArray(objects.visibility, [...PUBLIC_OUTBOX_VISIBILITIES]),
        // Retained objects must obey the canonical object read's operator
        // block boundary, even when a purge is incomplete. Keep this in SQL
        // so blocked rows cannot consume a page or inflate totalItems.
        operatorActorNotBlockedSql(sql`${objects.attributedTo}`),
      ),
      remotePublicAnnounceGate(),
    ),
  );
}

/**
 * Gate for a COMMUNITY's own outbox. A community authors only `Announce`s of
 * its members' posts; the personal `publicOutboxGate` deliberately excludes
 * community-addressed activities (so they don't leak from a USER's outbox), but
 * here the community IS the audience and is PUBLIC (the route gates on
 * loadFederatedCommunity), so its Announces of public Notes belong in its own
 * outbox. Admit `Announce` whose locally-joined object is public/unlisted.
 */
function communityOutboxGate() {
  return and(
    eq(activities.type, "Announce"),
    eq(objects.type, "Note"),
    inArray(objects.visibility, [...PUBLIC_OUTBOX_VISIBILITIES]),
    operatorActorNotBlockedSql(sql`${objects.attributedTo}`),
  );
}

type OutboxRow = { rawJson: string; createdAt: string; apId: string };

export function outboxPageNextCursor(
  rows: OutboxRow[],
  hasMore: boolean,
): string | null {
  const last = hasMore ? rows[rows.length - 1] : null;
  return last
    ? encodeCursor({ createdAt: last.createdAt, id: last.apId })
    : null;
}

export function parseOrderedItems(rows: Array<{ rawJson: string }>): unknown[] {
  return rows
    .map((row) => safeJsonParse<unknown | null>(row.rawJson, null))
    .filter((item): item is NonNullable<typeof item> => item !== null);
}

/** Read the raw public activity page using the owner-specific gate. */
export async function fetchPublicOutbox(args: {
  db: Database;
  actorApId: string;
  cursor: Cursor | null;
  limit: number;
  kind: "actor" | "community";
}): Promise<{
  rows: OutboxRow[];
  total: number;
  hasMore: boolean;
}> {
  const { db, actorApId: ownerApId, cursor, limit, kind } = args;
  const gate = kind === "community" ? communityOutboxGate() : undefined;

  const baseWhere = and(
    eq(activities.actorApId, ownerApId),
    eq(activities.direction, "outbound"),
    // Stored envelopes must be JSON records. Exclude malformed/null/scalar/
    // array roots before both count and pagination; dropping them only while
    // serializing the selected page inflates totals and leaves empty pages.
    // CASE guards json_type from evaluating malformed retained JSON.
    sql`CASE WHEN json_valid(${activities.rawJson})
      THEN json_type(${activities.rawJson}) ELSE NULL END = 'object'`,
    // Object deletion retains the ledger, but atomically withdraws its old
    // public references. Apply the same gate to rows/counts before the cursor
    // and limit; a missing or re-created target must not republish that history.
    sql`NOT EXISTS (SELECT 1 FROM ${outboxRevocations}
      WHERE ${outboxRevocations.activityApId} = ${activities.apId})`,
    gate ?? publicOutboxGate(),
  );

  const cursorPredicate = cursor
    ? or(
        lt(activities.createdAt, cursor.createdAt),
        and(
          eq(activities.createdAt, cursor.createdAt),
          lt(activities.apId, cursor.id),
        ),
      )
    : undefined;
  const whereClause = cursorPredicate
    ? and(baseWhere, cursorPredicate)
    : baseWhere;

  const [scanned, totalCount] = await Promise.all([
    db
      .select({
        rawJson: activities.rawJson,
        createdAt: activities.createdAt,
        apId: activities.apId,
      })
      .from(activities)
      .leftJoin(objects, eq(activities.objectApId, objects.apId))
      .where(whereClause)
      .orderBy(desc(activities.createdAt), desc(activities.apId))
      // Probe one extra row so a full final page does not advertise a `next`
      // cursor to an empty terminal page (rows.length === limit off-by-one).
      .limit(limit + 1),
    db
      .select({ count: count() })
      .from(activities)
      .leftJoin(objects, eq(activities.objectApId, objects.apId))
      .where(baseWhere)
      .get(),
  ]);

  const hasMore = scanned.length > limit;
  const rows = hasMore ? scanned.slice(0, limit) : scanned;
  return { rows, total: totalCount?.count ?? 0, hasMore };
}
