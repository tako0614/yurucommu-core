// Notifications routes for Yurucommu backend
// AP Native: Notifications are derived from inbox (activities addressed to the actor)
import { Hono } from "hono";
import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  type SQL,
} from "drizzle-orm";
import type { Env, Variables } from "../types.ts";
import {
  formatUsername,
  parseLimit,
  parseOffset,
} from "../federation-helpers.ts";
import {
  activities,
  follows,
  inbox as inboxTable,
  objectRecipients,
  objects,
} from "../../db/index.ts";
import { batchLoadActorInfo } from "./communities/membership-shared.ts";
import { requireActor } from "./actors-helpers.ts";
import { communityReadableApIds } from "../lib/community-visibility.ts";
import {
  archiveAllInboxRows,
  archiveInboxNotifications,
  markAllEligibleNotificationsRead,
  markInboxNotificationsRead,
  MAX_ARCHIVE_BATCH_SIZE,
  MAX_READ_BATCH_SIZE,
  maybeCleanupArchivedNotifications,
  unarchiveInboxNotifications,
} from "../lib/notification-inbox-state.ts";
import {
  NOTIFICATION_ACTIVITY_TYPES,
  notificationEligibilityWhere,
} from "../lib/notification-eligibility.ts";
import {
  emitUnreadSnapshot,
  runRealtimeAfterResponse,
} from "../runtime/realtime-hub.ts";
import { passesPostVisibilitySync } from "../lib/post-visibility.ts";

const notifications = new Hono<{ Bindings: Env; Variables: Variables }>();

type ParsedNotificationIds =
  | { readonly ok: true; readonly ids: string[] }
  | { readonly ok: false; readonly reason: "invalid" | "too_long" };

/**
 * Runtime owner for notification mutation ID lists. JSON generic arguments do
 * not validate input, and passing a string or mixed array to Drizzle's
 * `inArray` can become a 500 or a partially applied write. Normalizing here
 * keeps read, archive, and unarchive on one pre-write contract.
 */
function parseNotificationIds(
  value: unknown,
  maxSize: number,
): ParsedNotificationIds {
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, reason: "invalid" };
  }
  if (value.length > maxSize) {
    return { ok: false, reason: "too_long" };
  }
  if (value.some((id) => typeof id !== "string" || id.trim().length === 0)) {
    return { ok: false, reason: "invalid" };
  }
  return {
    ok: true,
    ids: [...new Set(value.map((id) => (id as string).trim()))],
  };
}

function activityToNotificationType(
  activityType: string,
  hasInReplyTo: boolean,
  followStatus?: string | null,
): string | null {
  switch (activityType) {
    case "Follow":
      return followStatus === "pending" ? "follow_request" : "follow";
    case "Like":
      return "like";
    case "Announce":
      return "announce";
    case "Create":
      return hasInReplyTo ? "reply" : "mention";
    default:
      return null;
  }
}

// Notifications order by createdAt desc, but createdAt is NOT unique — several
// inbox rows can share a millisecond — so an exclusive cursor on createdAt alone
// would skip the rows on either side of a page boundary that share the cursor's
// timestamp. The cursor is therefore a composite of (createdAt, activityApId);
// activityApId is unique within an actor's inbox, so (createdAt desc,
// activityApId desc) is a total order. The two parts are encoded into the opaque
// `before` string with a NUL separator (NUL cannot appear in an ISO timestamp or
// an http(s) ap_id URL). A legacy plain-createdAt cursor (no separator) is still
// accepted — it is never wider than the composite form.
const NOTIF_CURSOR_SEP = "\u0000";

type NotifCursor = { createdAt: string; activityApId?: string };

function decodeNotifCursor(before: string): NotifCursor {
  const idx = before.indexOf(NOTIF_CURSOR_SEP);
  if (idx === -1) return { createdAt: before };
  return {
    createdAt: before.slice(0, idx),
    activityApId: before.slice(idx + 1),
  };
}

function notifCursorPredicate(cursor: NotifCursor): SQL {
  if (cursor.activityApId === undefined) {
    return lt(inboxTable.createdAt, cursor.createdAt);
  }
  return or(
    lt(inboxTable.createdAt, cursor.createdAt),
    and(
      eq(inboxTable.createdAt, cursor.createdAt),
      lt(inboxTable.activityApId, cursor.activityApId),
    ),
  )!;
}

function encodeNotifCursor(row: { created_at: string; id: string }): string {
  return `${row.created_at}${NOTIF_CURSOR_SEP}${row.id}`;
}

function notificationTarget(
  type: string | null,
  activityActorApId: string,
  objectApId: string | null,
  objectType: string | null,
): {
  target_kind: "post" | "story" | "profile" | "notifications";
  target_id: string | null;
  // Same-origin in-app path shaped for the yurucommu web client's routing.
  // Other clients (e.g. yurume's distinct IA) must treat target_kind/target_id
  // as authoritative and build their own path, not follow target_url blindly.
  target_url: string;
} {
  if (type === "follow" || type === "follow_request") {
    return {
      target_kind: "profile",
      target_id: activityActorApId,
      target_url: `/profile/${encodeURIComponent(activityActorApId)}`,
    };
  }
  if (objectApId && objectType === "Story") {
    return {
      target_kind: "story",
      target_id: objectApId,
      target_url: `/?story=${encodeURIComponent(objectApId)}`,
    };
  }
  if (objectApId) {
    return {
      target_kind: "post",
      target_id: objectApId,
      target_url: `/post/${encodeURIComponent(objectApId)}`,
    };
  }
  return {
    target_kind: "notifications",
    target_id: null,
    target_url: "/notifications",
  };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// GET / -- List notifications with type/archive filters
notifications.get("/", async (c) => {
  const actor = requireActor(c);
  if (actor instanceof Response) return actor;

  const db = c.get("db");
  await maybeCleanupArchivedNotifications(db, actor.ap_id);

  // Max 90 (not 100): this page's activityApIds are re-queried via
  // `inArray(inboxTable.activityApId, ...)` for the archived-state join, and
  // Cloudflare D1 allows at most 100 bound parameters per query.
  const limit = parseLimit(c.req.query("limit"), 20, 90);
  const offset = parseOffset(c.req.query("offset"), 0, 10000);
  const before = c.req.query("before");
  const typeFilter = c.req.query("type");
  const showArchived = c.req.query("archived") === "true";

  const typeToActivityType: Record<string, string[]> = {
    follow: ["Follow"],
    like: ["Like"],
    announce: ["Announce"],
    reply: ["Create"],
    mention: ["Create"],
  };

  const activityTypes =
    typeFilter && typeToActivityType[typeFilter]
      ? typeToActivityType[typeFilter]
      : NOTIFICATION_ACTIVITY_TYPES;

  // Build inbox query with JOIN to activities. Shared eligibility predicate
  // (lib/notification-eligibility.ts) — the SAME builder used by the unread
  // badge and push delivery — supplies: not-self, user-facing types, the
  // archive partition (pushed into SQL as a correlated EXISTS/NOT EXISTS so the
  // limit+1 probe counts only rows that belong on the page, not a post-query
  // filter), the direct-DM exclusion (a DM's `Create` inbox row must not
  // double-surface here as a mention), and block/mute suppression. Direct
  // Creates are dropped via LEFT JOIN + NULL-visibility keep (Follow's object
  // is an actor, no `objects` row).
  const conditions = [
    eq(inboxTable.actorApId, actor.ap_id),
    ...notificationEligibilityWhere(db, actor.ap_id, {
      direct: "exclude",
      archived: showArchived ? "only" : "exclude",
      activityTypes,
    }),
  ];
  // reply vs mention both map to a Create; the split is whether the Create's
  // object is a reply (`inReplyTo` set). Pushed into SQL too so a type-filtered
  // page can't under-report has_more for the same reason as the archive split.
  if (typeFilter === "reply") {
    conditions.push(isNotNull(objects.inReplyTo));
  } else if (typeFilter === "mention") {
    conditions.push(isNull(objects.inReplyTo));
  }
  if (before) {
    conditions.push(notifCursorPredicate(decodeNotifCursor(before)));
  }

  const inboxEntries = await db
    .select({
      actorApId: inboxTable.actorApId,
      activityApId: inboxTable.activityApId,
      read: inboxTable.read,
      createdAt: inboxTable.createdAt,
      activityType: activities.type,
      activityActorApId: activities.actorApId,
      activityObjectApId: activities.objectApId,
    })
    .from(inboxTable)
    .innerJoin(activities, eq(inboxTable.activityApId, activities.apId))
    .leftJoin(objects, eq(activities.objectApId, objects.apId))
    .where(and(...conditions))
    .orderBy(desc(inboxTable.createdAt), desc(inboxTable.activityApId))
    .limit(limit + 1);

  // Batch fetch related data
  const actorApIds = [...new Set(inboxEntries.map((i) => i.activityActorApId))];
  const objectApIds = [
    ...new Set(
      inboxEntries
        .map((i) => i.activityObjectApId)
        .filter((id): id is string => id !== null),
    ),
  ];
  const activityApIdsArr = [
    ...new Set(inboxEntries.map((i) => i.activityApId)),
  ];

  const [actorMap, objectRows, followRows] = await Promise.all([
    batchLoadActorInfo(db, actorApIds),
    objectApIds.length > 0
      ? db
          .select({
            apId: objects.apId,
            type: objects.type,
            content: objects.content,
            inReplyTo: objects.inReplyTo,
            audienceJson: objects.audienceJson,
            communityApId: objects.communityApId,
            visibility: objects.visibility,
            attributedTo: objects.attributedTo,
            toJson: objects.toJson,
            ccJson: objects.ccJson,
            endTime: objects.endTime,
          })
          .from(objects)
          .where(inArray(objects.apId, objectApIds))
      : Promise.resolve([]),
    activityApIdsArr.length > 0
      ? db
          .select({
            activityApId: follows.activityApId,
            status: follows.status,
          })
          .from(follows)
          .where(inArray(follows.activityApId, activityApIdsArr))
      : Promise.resolve([]),
  ]);

  // Content read-gate. A restricted object can land in a NON-entitled inbox: a
  // private-community post via an @-mention Create, or — since a local reply
  // creates a notification for the parent author regardless of the reply's
  // visibility (post-helpers.ts) — a FOLLOWERS-ONLY reply by someone the
  // recipient neither follows nor authored. Projecting the body verbatim would
  // leak it. Gate each object's content against the recipient (actor.ap_id):
  // the community membership gate AND the followers-only gate (mirrors the
  // post-detail / replies gate: own post or an accepted follow to the author).
  // Direct posts are already dropped from the query above.
  const followerGateAuthors = [
    ...new Set(
      objectRows
        .filter(
          (o) =>
            o.attributedTo !== actor.ap_id &&
            ((o.type === "Story" && !o.communityApId) ||
              (o.type !== "Story" && o.visibility === "followers")),
        )
        .map((o) => o.attributedTo),
    ),
  ];
  const followedAuthors =
    followerGateAuthors.length > 0
      ? new Set(
          (
            await db
              .select({ followingApId: follows.followingApId })
              .from(follows)
              .where(
                and(
                  eq(follows.followerApId, actor.ap_id),
                  inArray(follows.followingApId, followerGateAuthors),
                  eq(follows.status, "accepted"),
                ),
              )
          ).map((r) => r.followingApId),
        )
      : new Set<string>();

  const projectionCandidates = objectRows
    .filter(
      (o) =>
        o.attributedTo !== actor.ap_id &&
        (o.visibility === "followers" || o.visibility === "direct"),
    )
    .map((o) => o.apId);
  const projectedRecipientIds =
    projectionCandidates.length > 0
      ? new Set(
          (
            await db
              .select({ objectApId: objectRecipients.objectApId })
              .from(objectRecipients)
              .where(
                and(
                  eq(objectRecipients.recipientApId, actor.ap_id),
                  eq(objectRecipients.type, "to"),
                  inArray(objectRecipients.objectApId, projectionCandidates),
                ),
              )
          ).map((row) => row.objectApId),
        )
      : new Set<string>();

  const visibilityReadableRows = objectRows.filter((object) =>
    passesPostVisibilitySync(
      object,
      actor.ap_id,
      (authorApId) => followedAuthors.has(authorApId),
      (objectApId) => projectedRecipientIds.has(objectApId),
    ),
  );

  // Apply the synchronous followers-gate first, then resolve the community
  // read-gate for all survivors in ONE batched call (2 queries) rather than
  // 1-2 queries per row.
  const readableObjectIds = await communityReadableApIds(
    db,
    visibilityReadableRows,
    actor.ap_id,
  );

  const objectMap = new Map(
    objectRows.map((o) => [
      o.apId,
      {
        type: o.type,
        content: readableObjectIds.has(o.apId) ? o.content : "",
        inReplyTo: o.inReplyTo,
      },
    ]),
  );
  const followMap = new Map(
    followRows
      .filter((f) => f.activityApId)
      .map((f) => [f.activityApId!, f.status]),
  );

  // Filter and transform inbox entries into notifications in a single pass
  const notifications_list: Array<{
    id: string;
    type: string;
    object_ap_id: string | null;
    read: boolean;
    created_at: string;
    actor: {
      ap_id: string;
      username: string;
      preferred_username: string | null;
      name: string | null;
      icon_url: string | null;
    };
    object_content: string;
    target_kind: "post" | "story" | "profile" | "notifications";
    target_id: string | null;
    target_url: string;
  }> = [];

  for (const entry of inboxEntries) {
    if (notifications_list.length > limit) break;

    // Archive partition and reply/mention split are now enforced in SQL (see the
    // conditions above), so this pass is a pure transform — no row is dropped
    // here, which is what keeps `has_more` honest.
    const objectData = entry.activityObjectApId
      ? objectMap.get(entry.activityObjectApId)
      : null;
    const inReplyTo = objectData?.inReplyTo ?? null;

    const followStatus = followMap.get(entry.activityApId) ?? null;
    const notifType = activityToNotificationType(
      entry.activityType,
      !!inReplyTo,
      followStatus,
    );
    const actorInfo = actorMap.get(entry.activityActorApId);
    const target = notificationTarget(
      notifType,
      entry.activityActorApId,
      entry.activityObjectApId,
      objectData?.type ?? null,
    );

    notifications_list.push({
      id: entry.activityApId,
      type: notifType || entry.activityType.toLowerCase(),
      object_ap_id: entry.activityObjectApId,
      read: !!entry.read,
      created_at: entry.createdAt,
      actor: {
        ap_id: entry.activityActorApId,
        username: formatUsername(
          entry.activityActorApId,
          actorInfo?.preferredUsername,
        ),
        preferred_username: actorInfo?.preferredUsername ?? null,
        name: actorInfo?.name ?? null,
        icon_url: actorInfo?.iconUrl ?? null,
      },
      object_content: objectData?.content ?? "",
      ...target,
    });
  }

  const has_more = notifications_list.length > limit;
  if (has_more) notifications_list.length = limit;

  // Composite keyset cursor for the next page — resume strictly after the last
  // returned row. The client should prefer this over a bare created_at so
  // same-millisecond rows straddling the page boundary are not skipped.
  const last = notifications_list[notifications_list.length - 1];
  const next_cursor = has_more && last ? encodeNotifCursor(last) : null;

  return c.json({
    notifications: notifications_list,
    limit,
    offset,
    has_more,
    next_cursor,
  });
});

// GET /unread/count
notifications.get("/unread/count", async (c) => {
  const actor = requireActor(c);
  if (actor instanceof Response) return actor;

  const db = c.get("db");
  await maybeCleanupArchivedNotifications(db, actor.ap_id);

  // SAME shared eligibility builder as the list and push delivery: not-self,
  // user-facing types, archive exclusion (an archived UNREAD notification must
  // not leave a phantom count the client can never clear), the direct-DM
  // exclusion (a DM has its own badge), and block/mute suppression.
  const result = await db
    .select({ count: count() })
    .from(inboxTable)
    .innerJoin(activities, eq(inboxTable.activityApId, activities.apId))
    .leftJoin(objects, eq(activities.objectApId, objects.apId))
    .where(
      and(
        eq(inboxTable.actorApId, actor.ap_id),
        eq(inboxTable.read, 0),
        ...notificationEligibilityWhere(db, actor.ap_id, { direct: "exclude" }),
      ),
    )
    .get();

  return c.json({ count: result?.count ?? 0 });
});

// POST /read -- Mark notifications as read
notifications.post("/read", async (c) => {
  const actor = requireActor(c);
  if (actor instanceof Response) return actor;

  const db = c.get("db");
  // JSON's static type parameter is not runtime validation. Accept exactly one
  // operation and validate every value before any write, so truthy strings or
  // mixed arrays cannot trigger a broad or partially applied update.
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  const hasReadAll = Object.hasOwn(body, "read_all");
  const hasIds = Object.hasOwn(body, "ids");
  if (hasReadAll === hasIds) {
    return c.json({ error: "Exactly one of ids or read_all is required" }, 400);
  }

  if (hasReadAll) {
    if (body.read_all !== true) {
      return c.json({ error: "read_all must be true" }, 400);
    }
    await markAllEligibleNotificationsRead(db, actor.ap_id);
  } else {
    const parsedIds = parseNotificationIds(body.ids, MAX_READ_BATCH_SIZE);
    if (!parsedIds.ok && parsedIds.reason === "invalid") {
      return c.json({ error: "ids must be a non-empty array of strings" }, 400);
    }
    if (!parsedIds.ok) {
      return c.json(
        {
          error: "array_too_long",
          message: `Batch size exceeds maximum of ${MAX_READ_BATCH_SIZE}`,
        },
        400,
      );
    }
    await markInboxNotificationsRead(db, actor.ap_id, parsedIds.ids);
  }

  // Sync the reader's OTHER tabs/devices: push the fresh authoritative badge.
  await runRealtimeAfterResponse(c, () =>
    emitUnreadSnapshot(c.env, actor.ap_id),
  );

  return c.json({ success: true });
});

// POST /archive -- Archive specific notifications
notifications.post("/archive", async (c) => {
  const actor = requireActor(c);
  if (actor instanceof Response) return actor;

  const db = c.get("db");
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  const parsedIds = parseNotificationIds(body.ids, MAX_ARCHIVE_BATCH_SIZE);
  if (!parsedIds.ok && parsedIds.reason === "invalid") {
    return c.json({ error: "ids array is required" }, 400);
  }
  if (!parsedIds.ok) {
    return c.json(
      {
        error: `Batch size exceeds maximum of ${MAX_ARCHIVE_BATCH_SIZE}`,
      },
      400,
    );
  }

  const archived_count = await archiveInboxNotifications(
    db,
    actor.ap_id,
    parsedIds.ids,
  );

  // Archiving an unread notification removes it from the badge count.
  await runRealtimeAfterResponse(c, () =>
    emitUnreadSnapshot(c.env, actor.ap_id),
  );

  return c.json({ success: true, archived_count });
});

// DELETE /archive -- Unarchive notifications
notifications.delete("/archive", async (c) => {
  const actor = requireActor(c);
  if (actor instanceof Response) return actor;

  const db = c.get("db");
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  const parsedIds = parseNotificationIds(body.ids, MAX_ARCHIVE_BATCH_SIZE);
  if (!parsedIds.ok && parsedIds.reason === "invalid") {
    return c.json({ error: "ids array is required" }, 400);
  }
  if (!parsedIds.ok) {
    return c.json(
      {
        error: "array_too_long",
        message: `Batch size exceeds maximum of ${MAX_ARCHIVE_BATCH_SIZE}`,
      },
      400,
    );
  }

  await unarchiveInboxNotifications(db, actor.ap_id, parsedIds.ids);

  // Unarchiving can resurface unread rows into the badge count.
  await runRealtimeAfterResponse(c, () =>
    emitUnreadSnapshot(c.env, actor.ap_id),
  );

  return c.json({ success: true });
});

// POST /archive/all -- Archive all notifications
notifications.post("/archive/all", async (c) => {
  const actor = requireActor(c);
  if (actor instanceof Response) return actor;

  const db = c.get("db");
  const archived_count = await archiveAllInboxRows(db, actor.ap_id);

  // Archive-all clears the whole badge; sync the reader's other tabs/devices.
  await runRealtimeAfterResponse(c, () =>
    emitUnreadSnapshot(c.env, actor.ap_id),
  );

  return c.json({ success: true, archived_count });
});

export { __archivedCleanupInternals } from "../lib/notification-inbox-state.ts";
export default notifications;
