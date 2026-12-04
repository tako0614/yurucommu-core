import { and, eq, exists, inArray, ne, sql } from "drizzle-orm";

import {
  activities,
  communityMembers,
  inbox,
  objectRecipients,
  objects,
  type Database,
} from "../../db/index.ts";
import type { SocialNotificationProduct } from "./notification-pusher-contract.ts";
import { excludeModeratedActors } from "./feed-exclude.ts";
import {
  NOTIFICATION_ACTIVITY_TYPES,
  notificationEligibilityWhere,
} from "./notification-eligibility.ts";
import { yurumeUnreadCounts } from "./unread-counts.ts";

export { loadPushEvent, unreadCountForProduct };

async function loadPushEvent(
  db: Database,
  actorApId: string,
  activityApId: string,
  explicitProduct: SocialNotificationProduct | null,
) {
  const selectEvent = () =>
    db.select({
      activityApId: activities.apId,
      type: activities.type,
      actorApId: activities.actorApId,
      objectApId: activities.objectApId,
      objectType: objects.type,
      visibility: objects.visibility,
      conversation: objects.conversation,
    });

  if (explicitProduct !== null) {
    // Explicit jobs currently represent community talk, which intentionally
    // has no social-inbox row. It still observes per-recipient block/mute and
    // self-notification rules at delivery time.
    const currentCommunityMembership = db
      .select({ actorApId: communityMembers.actorApId })
      .from(objectRecipients)
      .innerJoin(
        communityMembers,
        eq(communityMembers.communityApId, objectRecipients.recipientApId),
      )
      .where(
        and(
          eq(objectRecipients.objectApId, activities.objectApId),
          eq(objectRecipients.type, "audience"),
          eq(communityMembers.actorApId, actorApId),
        ),
      );
    return selectEvent()
      .from(activities)
      .leftJoin(objects, eq(activities.objectApId, objects.apId))
      .where(
        and(
          eq(activities.apId, activityApId),
          ne(activities.actorApId, actorApId),
          inArray(activities.type, [...NOTIFICATION_ACTIVITY_TYPES]),
          exists(currentCommunityMembership),
          excludeModeratedActors(actorApId, activities.actorApId),
        ),
      )
      .get();
  }

  // The inbox trigger intentionally captures every unread insert so it cannot
  // lose a notification in a route-specific crash window. Eligibility is
  // therefore re-checked here immediately before external delivery, using the
  // SAME shared predicate builder as the notification list/count. Direct
  // Creates remain eligible (archived DMs excepted) and route to Yurume below.
  return selectEvent()
    .from(inbox)
    .innerJoin(activities, eq(inbox.activityApId, activities.apId))
    .leftJoin(objects, eq(activities.objectApId, objects.apId))
    .where(
      and(
        eq(inbox.actorApId, actorApId),
        eq(inbox.activityApId, activityApId),
        ...notificationEligibilityWhere(db, actorApId, {
          direct: "unless-dm-archived",
        }),
      ),
    )
    .get();
}

/** Product-specific unread badge included in the event-id-only push payload. */
async function unreadCountForProduct(
  db: Database,
  actorApId: string,
  product: SocialNotificationProduct,
): Promise<number> {
  if (product === "yurume") {
    // Reuse the SAME helper as GET /api/dm/unread/count so the badge a push
    // sets can never drift from the badge the client computes on open.
    return (await yurumeUnreadCounts(db, actorApId)).total;
  }

  // Reuse the SAME eligibility predicate as the notification list/badge. A
  // Yurume DM row must never inflate the Yurucommu app badge (direct: exclude).
  const row = await db
    .select({ count: sql<number>`COUNT(*)` })
    .from(inbox)
    .innerJoin(activities, eq(inbox.activityApId, activities.apId))
    .leftJoin(objects, eq(activities.objectApId, objects.apId))
    .where(
      and(
        eq(inbox.actorApId, actorApId),
        eq(inbox.read, 0),
        ...notificationEligibilityWhere(db, actorApId, { direct: "exclude" }),
      ),
    )
    .get();
  return Number(row?.count ?? 0);
}
