import type { Hono } from "hono";
import { count, desc, eq } from "drizzle-orm";
import { blocks, mutes, type Database } from "../../db/index.ts";
import { parseLimit, parseOffset } from "../lib/ap-ids.ts";
import { blockActorAndSeverFollowPair } from "../lib/follow-edge-mutations.ts";
import {
  canonicalPersonalModerationActorId,
  deletePersonalActorBlock,
  deletePersonalActorMute,
  personalActorIsBlockedBy,
  resolveRetainedPersonalMuteTarget,
} from "../lib/personal-actor-moderation.ts";
import type { Env, Variables } from "../types.ts";
import {
  type AppContext,
  formatActorSummary,
  loadActorInfoMap,
  requireActor,
} from "./actors-helpers.ts";

/**
 * Generic list handler for relation lists (blocked, muted).
 * Fetches paginated relations, batch-loads actor info, and returns formatted summaries.
 */
async function listRelation<
  T extends { [K in ApIdKey]: string },
  ApIdKey extends string,
>(
  c: AppContext,
  findMany: (
    db: Database,
    actorApIdVal: string,
    limit: number,
    offset: number,
  ) => Promise<T[]>,
  apIdKey: ApIdKey,
  responseKey: string,
): Promise<Response> {
  const result = requireActor(c);
  if (result instanceof Response) return result;
  const actor = result;

  const db = c.get("db");
  const limit = parseLimit(c.req.query("limit"), 100, 500);
  const offset = parseOffset(c.req.query("offset"), 0, 10000);

  const rows = await findMany(db, actor.ap_id, limit, offset);
  const targetApIds = rows.map((r) => r[apIdKey]);
  const infoMap = await loadActorInfoMap(db, targetApIds);

  return c.json({
    [responseKey]: rows.map((r) =>
      formatActorSummary(r[apIdKey], infoMap.get(r[apIdKey])),
    ),
  });
}

// Per-actor cap on block / mute rows. The target ap_id is an arbitrary string
// (no FK, no existence check — a remote actor need not be resolvable), so
// without a cap one account could loop POST with distinct synthetic ids and grow
// the blocks/mutes table without bound. 5000 is far above any real user's set.
export const MAX_RELATIONS_PER_ACTOR = 5000;

/**
 * Generic create handler for relation upserts (block, mute).
 */
async function createRelation(
  c: AppContext,
  verb: string,
  upsert: (
    db: Database,
    actorApIdVal: string,
    targetApId: string,
  ) => Promise<unknown>,
  countExisting: (db: Database, actorApIdVal: string) => Promise<number>,
  relationExists: (
    db: Database,
    actorApIdVal: string,
    targetApId: string,
  ) => Promise<boolean>,
): Promise<Response> {
  const result = requireActor(c);
  if (result instanceof Response) return result;
  const actor = result;

  const body = await c.req.json<{ ap_id: string }>();
  if (!body.ap_id) return c.json({ error: "ap_id required" }, 400);
  const canonicalTargetApId = canonicalPersonalModerationActorId(body.ap_id);
  if (canonicalTargetApId === canonicalPersonalModerationActorId(actor.ap_id)) {
    return c.json({ error: `Cannot ${verb} yourself` }, 400);
  }

  const db = c.get("db");
  // Bound the per-actor relation set (soft cap; a small concurrent overshoot is
  // harmless). Existing identities remain idempotent at the cap, including a
  // legacy raw spelling that is cosmetically equivalent to the presented ID.
  // Check identity only on the full-cap path so ordinary creates retain the
  // existing one-count + one-upsert query shape.
  if (
    (await countExisting(db, actor.ap_id)) >= MAX_RELATIONS_PER_ACTOR &&
    !(await relationExists(db, actor.ap_id, body.ap_id))
  ) {
    return c.json({ error: `${verb} limit reached` }, 429);
  }
  // Retain the exact actor spelling the user acted on. Feed queries expand
  // this one row to raw + canonical identity, so historical content under the
  // presented spelling and future canonical content are both suppressed
  // without storing duplicate moderation rows or consuming the relation quota.
  await upsert(db, actor.ap_id, body.ap_id);

  return c.json({ success: true });
}

/**
 * Generic delete handler for relation removals (unblock, unmute).
 */
async function deleteRelation(
  c: AppContext,
  label: string,
  remove: (
    db: Database,
    actorApIdVal: string,
    targetApId: string,
  ) => Promise<unknown>,
): Promise<Response> {
  const result = requireActor(c);
  if (result instanceof Response) return result;
  const actor = result;

  const body = await c.req.json<{ ap_id: string }>();
  if (!body.ap_id) return c.json({ error: "ap_id required" }, 400);
  const targetApId = canonicalPersonalModerationActorId(body.ap_id);

  const db = c.get("db");
  await remove(db, actor.ap_id, targetApId);

  return c.json({ success: true });
}

export function registerActorPersonalModerationRoutes(
  actorsRoute: Hono<{ Bindings: Env; Variables: Variables }>,
): void {
  // Get blocked users for current actor
  actorsRoute.get("/me/blocked", async (c) => {
    return listRelation(
      c,
      (db, actorId, limit, offset) =>
        db
          .select({
            blockedApId: blocks.blockedApId,
            createdAt: blocks.createdAt,
          })
          .from(blocks)
          .where(eq(blocks.blockerApId, actorId))
          // createdAt is non-unique millisecond text; add the PK discriminator
          // (blockedApId) so OFFSET paging is deterministic and same-ms ties are
          // never skipped/duplicated across a page boundary.
          .orderBy(desc(blocks.createdAt), desc(blocks.blockedApId))
          .limit(limit)
          .offset(offset),
      "blockedApId",
      "blocked",
    );
  });

  // Block a user
  actorsRoute.post("/me/blocked", async (c) => {
    return createRelation(
      c,
      "block",
      async (db, actorId, targetId) => {
        // The block row, both follow-edge removals, and all four counter
        // reconciliations are one D1 commit. Without that boundary a failure
        // between the two directions can leave follower-only delivery authority
        // half alive even though the API reports failure.
        await blockActorAndSeverFollowPair(db, actorId, targetId);
      },
      async (db, actorId) =>
        (
          await db
            .select({ n: count() })
            .from(blocks)
            .where(eq(blocks.blockerApId, actorId))
            .get()
        )?.n ?? 0,
      (db, actorId, targetId) =>
        personalActorIsBlockedBy(db, actorId, targetId),
    );
  });

  // Unblock a user
  actorsRoute.delete("/me/blocked", async (c) => {
    return deleteRelation(c, "block", (db, actorId, targetId) =>
      deletePersonalActorBlock(db, actorId, targetId),
    );
  });

  // Get muted users for current actor
  actorsRoute.get("/me/muted", async (c) => {
    return listRelation(
      c,
      (db, actorId, limit, offset) =>
        db
          .select({
            mutedApId: mutes.mutedApId,
            createdAt: mutes.createdAt,
          })
          .from(mutes)
          .where(eq(mutes.muterApId, actorId))
          // Deterministic tiebreaker on the PK discriminator (mutedApId); see the
          // blocked list above.
          .orderBy(desc(mutes.createdAt), desc(mutes.mutedApId))
          .limit(limit)
          .offset(offset),
      "mutedApId",
      "muted",
    );
  });

  // Mute a user
  actorsRoute.post("/me/muted", async (c) => {
    return createRelation(
      c,
      "mute",
      async (db, actorId, targetId) => {
        const retainedTarget = await resolveRetainedPersonalMuteTarget(
          db,
          actorId,
          targetId,
        );
        await db
          .insert(mutes)
          .values({
            muterApId: actorId,
            mutedApId: retainedTarget ?? targetId,
          })
          .onConflictDoNothing();
      },
      async (db, actorId) =>
        (
          await db
            .select({ n: count() })
            .from(mutes)
            .where(eq(mutes.muterApId, actorId))
            .get()
        )?.n ?? 0,
      async (db, actorId, targetId) =>
        Boolean(await resolveRetainedPersonalMuteTarget(db, actorId, targetId)),
    );
  });

  // Unmute a user
  actorsRoute.delete("/me/muted", async (c) => {
    return deleteRelation(c, "mute", (db, actorId, targetId) =>
      deletePersonalActorMute(db, actorId, targetId),
    );
  });
}
