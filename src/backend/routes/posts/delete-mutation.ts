import { and, eq, gt, sql } from "drizzle-orm";
import {
  actors,
  objects,
  runBatch,
  type D1Statement,
  type Database,
} from "../../../db/index.ts";
import {
  prepareObjectDeleteCascade,
  purgeMediaBlobDeletionJobs,
} from "../../lib/object-delete-cascade.ts";
import type { Env } from "../../types.ts";
import {
  prepareDeletedPostFederation,
  type DeletedPostFederationInput,
  type PreparedDeletedPostFederation,
} from "./federation.ts";

type DeletionPost = DeletedPostFederationInput["post"];
type DeletionActor = { readonly ap_id: string };
type DeleteCascade = Awaited<ReturnType<typeof prepareObjectDeleteCascade>>;

/** Commit an authorized deletion before purging media and completing delivery. */
export async function deleteAuthorizedPost(
  db: Database,
  request: { readonly env: Env },
  actor: DeletionActor,
  post: DeletionPost,
  descriptorTiming: "eager" | "deferred",
): Promise<void> {
  const [cascade, federation] = await Promise.all([
    prepareObjectDeleteCascade(db, post.apId, request.env.MEDIA),
    prepareDeletedPostFederation({
      db,
      env: request.env,
      actorApId: actor.ap_id,
      post,
    }),
  ]);
  const statements = buildPostDeletionBatch(
    db,
    actor,
    post,
    cascade,
    federation,
    descriptorTiming,
  );
  await runBatch(db, statements);

  // Read the purge binding only after the database has committed the removal.
  await purgeMediaBlobDeletionJobs(db, request.env.MEDIA, cascade.mediaKeys);
  await federation.complete();
}

/** Co-commit the cascade, delivery intents, post removal and counter repair. */
function buildPostDeletionBatch(
  db: Database,
  actor: DeletionActor,
  post: DeletionPost,
  cascade: DeleteCascade,
  federation: PreparedDeletedPostFederation,
  descriptorTiming: "eager" | "deferred",
): [D1Statement, ...D1Statement[]] {
  const objectExists = sql`EXISTS (SELECT 1 FROM ${objects} WHERE ${objects.apId} = ${post.apId})`;
  // EXISTS guards concurrent or retried deletes, while gt protects underflow.
  const decrementPostCount = () =>
    db
      .update(actors)
      .set({ postCount: sql`${actors.postCount} - 1` })
      .where(
        and(
          eq(actors.apId, actor.ap_id),
          gt(actors.postCount, 0),
          objectExists,
        ),
      ) as D1Statement;
  const deleteObject = () =>
    db.delete(objects).where(eq(objects.apId, post.apId)) as D1Statement;
  // HTTP eagerly builds both descriptors. Tools builds each at insertion time.
  const eager =
    descriptorTiming === "eager"
      ? { decrement: decrementPostCount(), delete: deleteObject() }
      : undefined;
  const statements: [D1Statement, ...D1Statement[]] = [...cascade.statements];
  // Direct messages never increment the author's post count.
  if (post.visibility !== "direct") {
    statements.push(eager ? eager.decrement : decrementPostCount());
  }
  statements.push(...federation.statements);
  statements.push(eager ? eager.delete : deleteObject());
  if (post.inReplyTo) {
    const parentId = post.inReplyTo;
    statements.push(
      db
        .update(objects)
        .set({
          replyCount: sql`(SELECT COUNT(*) FROM ${objects} WHERE ${objects.inReplyTo} = ${parentId})`,
        })
        .where(eq(objects.apId, parentId)) as D1Statement,
    );
  }
  return statements;
}
