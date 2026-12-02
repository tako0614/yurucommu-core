import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import {
  and,
  eq,
  gt,
  inArray,
  isNotNull,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import {
  actorCache,
  actors,
  announces,
  bookmarks,
  deliveryEndpointRecipients,
  deliveryQueue,
  deliveryResolutions,
  follows,
  likes,
  objectRecipients,
  objects,
  remoteActorFetchFailures,
  remoteActorTombstones,
  storyShares,
  storyViews,
  storyVotes,
  type Database,
} from "../../../../db/index.ts";
import { runBatch } from "../../../../db/d1-write.ts";
import { normalizeActivityPubActorId } from "../../../lib/activitypub-actor-identity.ts";
import { activityPubActorIdentityMatchesSql } from "../../../lib/activitypub-actor-identity-sql.ts";
import type { Logger } from "../../../lib/logger.ts";

function retainedRemoteActorAliasesSql(column: SQLiteColumn, actorId: string) {
  return activityPubActorIdentityMatchesSql(
    sql`SELECT ${column} FROM ${column.table}`,
    actorId,
  );
}

function retainedRemoteActorWhere(column: SQLiteColumn, actorId: string) {
  return sql`${column} IN (${retainedRemoteActorAliasesSql(column, actorId)})`;
}

/**
 * Tombstone a remote actor locally in response to a verified inbound
 * Delete(Actor). Mirrors the local /me/delete teardown for the federation-facing
 * state we hold about a remote: reconcile LOCAL counterparts' follower/following
 * counts, drop the follow edges in both directions, purge the actor cache, and
 * cascade-delete the remote's cached content. All deletes are subquery-scoped
 * (no spliced ids → D1-param-safe) and remote objects carry no R2 blobs (their
 * media are remote URLs, not local uploads), so no media purge is needed.
 */
export async function handleRemoteActorDelete(
  db: Database,
  actorId: string,
  deleteActivityApId: string,
  log: Pick<Logger, "info">,
): Promise<void> {
  const canonicalActorId = normalizeActivityPubActorId(actorId) ?? actorId;

  // A Delete(actor) is one authority transition: the remote identity, its
  // relationship authority, cached content, and every denormalized counter
  // must disappear together. Keeping these as independent commits made retry
  // unsafe: a failure after one counterpart counter decrement but before the
  // follow delete let the retry observe the same edge and decrement again.
  // D1 batch is the only atomic multi-statement primitive available here.
  const remoteObjectIds = () =>
    db
      .select({ id: objects.apId })
      .from(objects)
      .where(retainedRemoteActorWhere(objects.attributedTo, actorId));

  // Counterpart count reconcile BEFORE dropping edges (mirrors actors.ts):
  // everyone the deleted remote followed loses a follower; everyone who followed
  // it loses a following. The subquery naturally scopes to LOCAL actors (remote
  // actors have no `actors` row); gt(...,0) guards underflow.
  await runBatch(db, [
    // Establish deletion authority in the SAME batch that tears down retained
    // state. A concurrent actor fetch must see either no tombstone before this
    // batch (and be deleted by it) or the tombstone after it (and refuse its
    // cache write); it can never commit between these effects.
    db
      .insert(remoteActorTombstones)
      .values({
        actorApId: canonicalActorId,
        deleteActivityApId,
      })
      .onConflictDoNothing(),
    db
      .update(actors)
      .set({
        followerCount: sql`MAX(0, ${actors.followerCount} - (SELECT COUNT(*) FROM ${follows} WHERE ${follows.followingApId} = ${actors.apId} AND ${retainedRemoteActorWhere(follows.followerApId, actorId)} AND ${follows.status} = 'accepted'))`,
      })
      .where(
        and(
          inArray(
            actors.apId,
            db
              .select({ id: follows.followingApId })
              .from(follows)
              .where(
                and(
                  retainedRemoteActorWhere(follows.followerApId, actorId),
                  eq(follows.status, "accepted"),
                ),
              ),
          ),
          gt(actors.followerCount, 0),
        ),
      ),
    db
      .update(actors)
      .set({
        followingCount: sql`MAX(0, ${actors.followingCount} - (SELECT COUNT(*) FROM ${follows} WHERE ${follows.followerApId} = ${actors.apId} AND ${retainedRemoteActorWhere(follows.followingApId, actorId)} AND ${follows.status} = 'accepted'))`,
      })
      .where(
        and(
          inArray(
            actors.apId,
            db
              .select({ id: follows.followerApId })
              .from(follows)
              .where(
                and(
                  retainedRemoteActorWhere(follows.followingApId, actorId),
                  eq(follows.status, "accepted"),
                ),
              ),
          ),
          gt(actors.followingCount, 0),
        ),
      ),
    db
      .delete(follows)
      .where(
        or(
          retainedRemoteActorWhere(follows.followerApId, actorId),
          retainedRemoteActorWhere(follows.followingApId, actorId),
        ),
      ),
    // Cancel recipient-addressed first-hop work while it still has actor
    // identity. Endpoint-aggregated work is handled by its separate recipient
    // attribution immediately below.
    db
      .delete(deliveryResolutions)
      .where(
        retainedRemoteActorWhere(
          deliveryResolutions.recipientActorApId,
          actorId,
        ),
      ),
    // Endpoint jobs created after 0029 retain every actor identity they
    // represent. Remove only this deleted actor's attribution first, then
    // cancel a recipient-aware job only if no co-recipient remains. Legacy
    // jobs stay fail-safe because their attribution-complete flag is 0.
    db
      .delete(deliveryEndpointRecipients)
      .where(
        retainedRemoteActorWhere(
          deliveryEndpointRecipients.recipientActorApId,
          actorId,
        ),
      ),
    db.delete(deliveryQueue).where(
      and(
        eq(deliveryQueue.recipientAttributionComplete, 1),
        notExists(
          db
            .select({
              deliveryJobId: deliveryEndpointRecipients.deliveryJobId,
            })
            .from(deliveryEndpointRecipients)
            .where(
              eq(deliveryEndpointRecipients.deliveryJobId, deliveryQueue.id),
            ),
        ),
      ),
    ),

    // Recompute the replyCount of any LOCAL parent the remote's cached objects
    // replied to, counting only replies that will remain after this batch.
    db
      .update(objects)
      .set({
        replyCount: sql`(SELECT COUNT(*) FROM objects AS child WHERE child.in_reply_to = ${objects.apId} AND child.attributed_to NOT IN (${retainedRemoteActorAliasesSql(objects.attributedTo, actorId)}))`,
      })
      .where(
        inArray(
          objects.apId,
          db
            .select({ id: objects.inReplyTo })
            .from(objects)
            .where(
              and(
                retainedRemoteActorWhere(objects.attributedTo, actorId),
                isNotNull(objects.inReplyTo),
              ),
            ),
        ),
      ),

    // Reconcile counters on OTHER objects the remote interacted with before
    // dropping those edges. The subqueries stay bounded and D1-param-safe.
    db
      .update(objects)
      .set({
        likeCount: sql`MAX(0, ${objects.likeCount} - (SELECT COUNT(*) FROM ${likes} WHERE ${likes.objectApId} = ${objects.apId} AND ${retainedRemoteActorWhere(likes.actorApId, actorId)}))`,
      })
      .where(
        and(
          inArray(
            objects.apId,
            db
              .select({ id: likes.objectApId })
              .from(likes)
              .where(retainedRemoteActorWhere(likes.actorApId, actorId)),
          ),
          gt(objects.likeCount, 0),
        ),
      ),
    db
      .update(objects)
      .set({
        announceCount: sql`MAX(0, ${objects.announceCount} - (SELECT COUNT(*) FROM ${announces} WHERE ${announces.objectApId} = ${objects.apId} AND ${retainedRemoteActorWhere(announces.actorApId, actorId)}))`,
      })
      .where(
        and(
          inArray(
            objects.apId,
            db
              .select({ id: announces.objectApId })
              .from(announces)
              .where(retainedRemoteActorWhere(announces.actorApId, actorId)),
          ),
          gt(objects.announceCount, 0),
        ),
      ),
    db
      .update(objects)
      .set({
        shareCount: sql`MAX(0, ${objects.shareCount} - (SELECT COUNT(*) FROM ${storyShares} WHERE ${storyShares.storyApId} = ${objects.apId} AND ${retainedRemoteActorWhere(storyShares.actorApId, actorId)}))`,
      })
      .where(
        and(
          inArray(
            objects.apId,
            db
              .select({ id: storyShares.storyApId })
              .from(storyShares)
              .where(retainedRemoteActorWhere(storyShares.actorApId, actorId)),
          ),
          gt(objects.shareCount, 0),
        ),
      ),

    // Delete interaction edges the remote authored on other objects.
    db.delete(likes).where(retainedRemoteActorWhere(likes.actorApId, actorId)),
    db
      .delete(announces)
      .where(retainedRemoteActorWhere(announces.actorApId, actorId)),
    db
      .delete(bookmarks)
      .where(retainedRemoteActorWhere(bookmarks.actorApId, actorId)),
    db
      .delete(storyShares)
      .where(retainedRemoteActorWhere(storyShares.actorApId, actorId)),
    db
      .delete(storyVotes)
      .where(retainedRemoteActorWhere(storyVotes.actorApId, actorId)),
    db
      .delete(storyViews)
      .where(retainedRemoteActorWhere(storyViews.actorApId, actorId)),

    // Cascade child rows keyed by the remote's authored objects (no FK cascade
    // is assumed), then remove the objects and cached identity itself. A fresh
    // subquery per statement avoids shared-AST reuse.
    db.delete(likes).where(inArray(likes.objectApId, remoteObjectIds())),
    db
      .delete(announces)
      .where(inArray(announces.objectApId, remoteObjectIds())),
    db
      .delete(bookmarks)
      .where(inArray(bookmarks.objectApId, remoteObjectIds())),
    db
      .delete(objectRecipients)
      .where(inArray(objectRecipients.objectApId, remoteObjectIds())),
    db
      .delete(storyVotes)
      .where(inArray(storyVotes.storyApId, remoteObjectIds())),
    db
      .delete(storyViews)
      .where(inArray(storyViews.storyApId, remoteObjectIds())),
    db
      .delete(storyShares)
      .where(inArray(storyShares.storyApId, remoteObjectIds())),
    db
      .delete(objects)
      .where(retainedRemoteActorWhere(objects.attributedTo, actorId)),
    db
      .delete(actorCache)
      .where(retainedRemoteActorWhere(actorCache.apId, actorId)),
    db
      .delete(remoteActorFetchFailures)
      .where(
        retainedRemoteActorWhere(remoteActorFetchFailures.actorApId, actorId),
      ),
  ]);

  log.info("Processed inbound Delete(actor)", {
    event: "ap.delete.actor",
    actor: actorId,
  });
}
