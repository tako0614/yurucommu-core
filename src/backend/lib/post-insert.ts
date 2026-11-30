import { and, eq, sql } from "drizzle-orm";
import {
  activities,
  actors,
  inbox as inboxTable,
  objects,
  type D1Statement,
  type Database,
} from "../../db/index.ts";
import { activityApId, generateId, isLocal } from "../federation-helpers.ts";
import type { PostAttachment, PostTag } from "../routes/posts/queries.ts";
import { admissionGuard } from "./account-deletion-admission.ts";

/**
 * Prepare every local statement owned by post creation without executing it.
 * The route composes these statements with the outbound Create Activity and
 * durable fanout intent in one D1 batch.
 */
export function preparePostInsertStatements(
  db: Database,
  params: {
    apId: string;
    actorApId: string;
    content: string;
    summary: string | null;
    attachments: PostAttachment[] | undefined;
    inReplyTo: string | null;
    visibility: string;
    communityId: string | null;
    to: string[];
    cc: string[];
    audience: string[];
    tags: PostTag[];
    parentAuthor: string | null;
    baseUrl: string;
    now: string;
  },
): [D1Statement, ...D1Statement[]] {
  // Co-commit the object insert + author postCount++ + parent replyCount recompute
  // in ONE batch (mirrors the federated handleCreate): a crash between separate
  // autocommits would otherwise leave the object inserted with an un-bumped
  // postCount (permanent under-count). postCount++ is guarded NOT EXISTS(object)
  // so a retry can't double-count; the parent replyCount is RECOMPUTED from
  // COUNT(*) of the reply edge set — exact and idempotent.
  const objectAbsent = sql`NOT EXISTS (SELECT 1 FROM ${objects} WHERE ${objects.apId} = ${params.apId})`;
  const insertObject = db.insert(objects).values({
    apId: params.apId,
    type: "Note",
    attributedTo: params.actorApId,
    content: params.content,
    summary: params.summary,
    attachmentsJson: JSON.stringify(params.attachments || []),
    inReplyTo: params.inReplyTo,
    visibility: params.visibility,
    communityApId: params.communityId,
    toJson: JSON.stringify(params.to),
    ccJson: JSON.stringify(params.cc),
    audienceJson: JSON.stringify(params.audience),
    tagsJson: JSON.stringify(params.tags),
    published: params.now,
    isLocal: 1,
  }) as D1Statement;
  const bumpPostCount = db
    .update(actors)
    .set({ postCount: sql`${actors.postCount} + 1` })
    .where(and(eq(actors.apId, params.actorApId), objectAbsent)) as D1Statement;

  // Direct (DM) posts do NOT count toward postCount: the dedicated DM send path
  // (createDmNote) never bumps it, and the generic DELETE skips the decrement for
  // visibility==='direct'. A direct post created through the generic POST /posts
  // must therefore skip the bump too — otherwise create/delete are asymmetric and
  // postCount over-counts permanently.
  const countStmts = params.visibility === "direct" ? [] : [bumpPostCount];

  const statements: D1Statement[] = [...countStmts, insertObject];
  if (params.inReplyTo) {
    const parentId = params.inReplyTo;
    statements.push(
      db
        .update(objects)
        .set({
          replyCount: sql`(SELECT COUNT(*) FROM ${objects} WHERE ${objects.inReplyTo} = ${parentId})`,
        })
        .where(eq(objects.apId, parentId)) as D1Statement,
    );
  }

  if (params.inReplyTo && params.parentAuthor) {
    if (
      params.parentAuthor !== params.actorApId &&
      isLocal(params.parentAuthor, params.baseUrl)
    ) {
      const replyActivityId = activityApId(params.baseUrl, generateId());
      statements.push(
        db.insert(activities).values({
          apId: replyActivityId,
          type: "Create",
          actorApId: params.actorApId,
          objectApId: params.apId,
          rawJson: JSON.stringify({
            "@context": "https://www.w3.org/ns/activitystreams",
            id: replyActivityId,
            type: "Create",
            actor: params.actorApId,
            object: params.apId,
          }),
          createdAt: params.now,
        }) as D1Statement,
        db.insert(inboxTable).values({
          actorApId: params.parentAuthor,
          activityApId: replyActivityId,
          read: 0,
          createdAt: params.now,
        }) as D1Statement,
      );
    }
  }

  if (params.inReplyTo && isLocal(params.inReplyTo, params.baseUrl)) {
    const guard = admissionGuard(
      db,
      sql`EXISTS (
      SELECT 1 FROM objects WHERE ap_id = ${params.inReplyTo}
        AND deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM account_deletion_targets
          WHERE actor_ap_id = objects.attributed_to)
    )`,
    );
    return [guard.before, ...statements, guard.after];
  }
  return statements as [D1Statement, ...D1Statement[]];
}
