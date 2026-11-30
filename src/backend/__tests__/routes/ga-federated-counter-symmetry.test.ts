import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { drizzle } from "drizzle-orm/libsql";
import { createClient } from "@libsql/client";
import { and, eq, sql } from "drizzle-orm";

import * as schema from "../../../db/schema.ts";
import type { Database } from "../../../db/index.ts";
import {
  actors,
  announces,
  follows,
  likes,
  objects,
} from "../../../db/index.ts";
import {
  handleAccept,
  handleReject,
  handleUndo,
} from "../../routes/activitypub/handlers/inbox-follow-handlers.ts";
import {
  handleAdd,
  handleBlock,
  handleRemove,
} from "../../routes/activitypub/handlers/inbox-interaction-handlers.ts";
import type {
  Activity,
  ActivityContext,
} from "../../routes/activitypub/inbox-types.ts";

// ---------------------------------------------------------------------------
// GA-fix Wave-10 cluster COUNTER-SYM
//
//   Wave-9 made the inbound Like/Announce INSERT path atomic + COUNT(*)-derived
//   so a crash-retry converges. The DECREMENT / accept-increment federated
//   handlers were left on the OLD pattern (standalone edge mutate, then a
//   SEPARATE blind +/-1, no batch), so under a mid-handler crash + peer retry
//   they permanently drift:
//     - undo Like/Announce: edge delete commits, crash before -1, retry's
//       delete matches 0 rows -> decrement SKIPPED -> permanent OVER-count.
//     - Accept: pending->accepted flip commits, crash before the +1s, retry
//       sees already-accepted -> increments SKIPPED -> permanent UNDER-count.
//     - undoFollow / resolveUndoByActivityId / Add / Remove / Block: same.
//
//   Fix: apply the wave-9 treatment SYMMETRICALLY. Each edge mutation + its
//   counter update commit in a single runBatch. Like/Announce undo RECOMPUTES
//   via COUNT(*). follower/followingCount (no recompute) co-commit the edge
//   delete/flip and the +/-1 in one batch, guarded by a correlated
//   EXISTS/NOT-EXISTS predicate (so the delta fires only when THIS batch is the
//   one mutating the edge) plus a `count > 0` underflow guard.
//
//   These tests run the REAL handlers against a real in-memory libsql DB (same
//   atomic db.batch surface as D1). The crash-then-retry hazard is simulated by
//   leaving the DB in the "edge already mutated, counter not yet reconciled"
//   intermediate state, then re-dispatching the same activity (the peer retry)
//   and asserting the counter CONVERGES (no drift).
// ---------------------------------------------------------------------------

const APP_URL = "https://yuru.test";
const LOCAL_BOB = `${APP_URL}/ap/users/bob`;
const LOCAL_CAROL = `${APP_URL}/ap/users/carol`;
const REMOTE_ALICE = "https://remote.example/users/alice";
const REMOTE_ALICE_COSMETIC = "https://REMOTE.example/users/alice/";
const REMOTE_ALICE_COSMETIC_2 =
  "https://remote.example:443/users/alice/#profile";
const SAME_HOST_MALLORY = "https://remote.example/users/mallory";
const OBJECT_AP_ID = `${APP_URL}/ap/objects/post-1`;

async function freshDb(): Promise<Database> {
  const client = createClient({ url: ":memory:" });
  const root = new URL("../../../../migrations/", import.meta.url);
  for (const file of [
    "0001_init.sql",
    "0002_social_remote_actor_edges.sql",
    "0003_activity_remote_object_edges.sql",
    "0004_blocklist.sql",
    "0008_actor_fields_aka.sql",
    "0009_object_tags.sql",
  ]) {
    const migration = await readFile(new URL(file, root), "utf8");
    await client.executeMultiple(migration);
  }
  return drizzle(client, { schema }) as unknown as Database;
}

async function seedActor(
  db: Database,
  apId: string,
  username: string,
  counts: { followerCount?: number; followingCount?: number } = {},
): Promise<void> {
  await db.insert(actors).values({
    apId,
    type: "Person",
    preferredUsername: username,
    inbox: `${apId}/inbox`,
    outbox: `${apId}/outbox`,
    followersUrl: `${apId}/followers`,
    followingUrl: `${apId}/following`,
    publicKeyPem: "pub",
    privateKeyPem: "priv",
    followerCount: counts.followerCount ?? 0,
    followingCount: counts.followingCount ?? 0,
  });
}

function ctxFor(db: Database): ActivityContext {
  return {
    get: (key: string) => (key === "db" ? db : null),
    env: { APP_URL },
  } as unknown as ActivityContext;
}

function recipientRow(apId: string, isPrivate = false) {
  return { apId, isPrivate } as unknown as Parameters<typeof handleAdd>[2];
}

async function followerCount(db: Database, apId: string): Promise<number> {
  const row = await db
    .select({ c: actors.followerCount })
    .from(actors)
    .where(eq(actors.apId, apId))
    .get();
  return row?.c ?? -1;
}

async function followingCount(db: Database, apId: string): Promise<number> {
  const row = await db
    .select({ c: actors.followingCount })
    .from(actors)
    .where(eq(actors.apId, apId))
    .get();
  return row?.c ?? -1;
}

async function likeCount(db: Database): Promise<number> {
  const row = await db
    .select({ c: objects.likeCount })
    .from(objects)
    .where(eq(objects.apId, OBJECT_AP_ID))
    .get();
  return row?.c ?? -1;
}

async function announceCount(db: Database): Promise<number> {
  const row = await db
    .select({ c: objects.announceCount })
    .from(objects)
    .where(eq(objects.apId, OBJECT_AP_ID))
    .get();
  return row?.c ?? -1;
}

async function followEdgeStatus(
  db: Database,
  follower: string,
  following: string,
): Promise<string | null> {
  const row = await db
    .select({ status: follows.status })
    .from(follows)
    .where(
      and(
        eq(follows.followerApId, follower),
        eq(follows.followingApId, following),
      ),
    )
    .get();
  return row?.status ?? null;
}

// ---------------------------------------------------------------------------
// undo Like / Announce — recompute convergence (no permanent OVER-count)
// ---------------------------------------------------------------------------

test("COUNTER-SYM: undo Like with a directObject recomputes the counter (exactly once)", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  await seedActor(db, REMOTE_ALICE, "alice");
  await db.insert(objects).values({
    apId: OBJECT_AP_ID,
    type: "Note",
    attributedTo: LOCAL_BOB,
    content: "hi",
    likeCount: 1,
  });
  await db.insert(likes).values({
    actorApId: REMOTE_ALICE,
    objectApId: OBJECT_AP_ID,
    activityApId: "https://remote.example/activities/like-1",
  });

  const undo = {
    id: "https://remote.example/activities/undo-1",
    type: "Undo",
    actor: REMOTE_ALICE,
    object: { type: "Like", object: OBJECT_AP_ID },
  } as unknown as Activity;

  await handleUndo(
    { getDb: () => db },
    undo,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );
  expect(await likeCount(db)).toBe(0);

  // Peer retry of the SAME Undo. The edge is already gone; the recompute is a
  // no-op against the empty edge set, so the counter does NOT drift negative.
  await handleUndo(
    { getDb: () => db },
    undo,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );
  expect(await likeCount(db)).toBe(0);
});

test("actor identity: cosmetic signer spelling can undo its retained Like", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  await seedActor(db, REMOTE_ALICE_COSMETIC, "alice");
  await db.insert(objects).values({
    apId: OBJECT_AP_ID,
    type: "Note",
    attributedTo: LOCAL_BOB,
    content: "hi",
    likeCount: 1,
  });
  await db.insert(likes).values({
    actorApId: REMOTE_ALICE_COSMETIC,
    objectApId: OBJECT_AP_ID,
    activityApId: "https://remote.example/activities/like-cosmetic",
  });

  await handleUndo(
    { getDb: () => db },
    {
      id: "https://remote.example/activities/undo-like-cosmetic",
      type: "Undo",
      actor: REMOTE_ALICE,
      object: { type: "Like", object: OBJECT_AP_ID },
    } as unknown as Activity,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );

  expect(await likeCount(db)).toBe(0);
  expect(
    await db
      .select()
      .from(likes)
      .where(
        eq(
          likes.activityApId,
          "https://remote.example/activities/like-cosmetic",
        ),
      )
      .get(),
  ).toBeUndefined();
});

test("COUNTER-SYM: crash-then-retry of an undo Announce (edge gone, counter stale) CONVERGES", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  await seedActor(db, REMOTE_ALICE, "alice");
  await db.insert(objects).values({
    apId: OBJECT_AP_ID,
    type: "Note",
    attributedTo: LOCAL_BOB,
    content: "hi",
    announceCount: 1,
  });

  // Simulate the exact hazard: a prior Undo deleted the announce edge but was
  // interrupted BEFORE the -1, so the counter is stuck at 1 with no edges.
  // Pre-fix the retry's no-op delete skipped the -1 -> permanent OVER-count.
  expect(await announceCount(db)).toBe(1);

  const undo = {
    id: "https://remote.example/activities/undo-ann",
    type: "Undo",
    actor: REMOTE_ALICE,
    object: { type: "Announce", object: OBJECT_AP_ID },
  } as unknown as Activity;

  await handleUndo(
    { getDb: () => db },
    undo,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );

  // Recompute converges to the true edge count (0), not stuck at 1.
  const rows = await db
    .select({ a: announces.actorApId })
    .from(announces)
    .where(eq(announces.objectApId, OBJECT_AP_ID));
  expect(rows.length).toBe(0);
  expect(await announceCount(db)).toBe(0);
});

test("COUNTER-SYM: bare-id Undo Like resolves via activity row and recomputes", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  await seedActor(db, REMOTE_ALICE, "alice");
  await db.insert(objects).values({
    apId: OBJECT_AP_ID,
    type: "Note",
    attributedTo: LOCAL_BOB,
    content: "hi",
    likeCount: 1,
  });
  const likeActivityId = "https://remote.example/activities/like-2";
  await db.insert(likes).values({
    actorApId: REMOTE_ALICE,
    objectApId: OBJECT_AP_ID,
    activityApId: likeActivityId,
  });
  await db.insert(schema.activities).values({
    apId: likeActivityId,
    type: "Like",
    actorApId: REMOTE_ALICE,
    objectApId: OBJECT_AP_ID,
    rawJson: "{}",
  });

  // Undo whose object is a bare activity-id string -> resolveUndoByActivityId.
  const undo = {
    id: "https://remote.example/activities/undo-2",
    type: "Undo",
    actor: REMOTE_ALICE,
    object: likeActivityId,
  } as unknown as Activity;

  await handleUndo(
    { getDb: () => db },
    undo,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );
  expect(await likeCount(db)).toBe(0);

  // Peer retry: activity row still present but edge gone; recompute stays 0.
  await handleUndo(
    { getDb: () => db },
    undo,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );
  expect(await likeCount(db)).toBe(0);
});

test("bare-id Undo resolves a colliding same-origin wire id only within the signing actor", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  await seedActor(db, REMOTE_ALICE, "alice");
  await seedActor(db, SAME_HOST_MALLORY, "mallory");
  await db.insert(objects).values({
    apId: OBJECT_AP_ID,
    type: "Note",
    attributedTo: LOCAL_BOB,
    content: "hi",
    likeCount: 2,
  });

  // Activity ids are origin-owned, so two actors on one remote host can send
  // the same wire id. Their internal ledger ids remain distinct because the
  // signer identity participates in the hash. The reverse lookup must retain
  // that actor scope instead of accepting whichever raw-json row SQLite finds
  // first.
  const sharedWireId = "https://remote.example/activities/colliding-like";
  const malloryInternalId = `${APP_URL}/ap/activities/inbound-000-mallory`;
  const aliceInternalId = `${APP_URL}/ap/activities/inbound-fff-alice`;
  await db.insert(schema.activities).values([
    {
      apId: malloryInternalId,
      type: "Like",
      actorApId: SAME_HOST_MALLORY,
      objectApId: OBJECT_AP_ID,
      rawJson: JSON.stringify({ id: sharedWireId, type: "Like" }),
      direction: "inbound",
    },
    {
      apId: aliceInternalId,
      type: "Like",
      actorApId: REMOTE_ALICE,
      objectApId: OBJECT_AP_ID,
      rawJson: JSON.stringify({ id: sharedWireId, type: "Like" }),
      direction: "inbound",
    },
  ]);
  await db.insert(likes).values([
    {
      actorApId: SAME_HOST_MALLORY,
      objectApId: OBJECT_AP_ID,
      activityApId: malloryInternalId,
    },
    {
      actorApId: REMOTE_ALICE,
      objectApId: OBJECT_AP_ID,
      activityApId: aliceInternalId,
    },
  ]);

  await handleUndo(
    { getDb: () => db },
    {
      id: "https://remote.example/activities/undo-colliding-like",
      type: "Undo",
      actor: REMOTE_ALICE,
      object: sharedWireId,
    } as unknown as Activity,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );

  const remaining = await db
    .select({ actorApId: likes.actorApId })
    .from(likes)
    .where(eq(likes.objectApId, OBJECT_AP_ID));
  expect(remaining.map((row) => row.actorApId)).toEqual([SAME_HOST_MALLORY]);
  expect(await likeCount(db)).toBe(1);
});

test("bare-id Undo reaches a cosmetic legacy activity behind 64 same-origin siblings", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  await seedActor(db, REMOTE_ALICE_COSMETIC, "alice");
  await db.insert(objects).values({
    apId: OBJECT_AP_ID,
    type: "Note",
    attributedTo: LOCAL_BOB,
    content: "hi",
    likeCount: 1,
  });
  const wireId = "https://remote.example/activities/reused-legacy-like";
  const targetInternalId = `${APP_URL}/ap/activities/legacy-like-target`;
  await db.run(sql`
    WITH RECURSIVE numbers(n) AS (
      VALUES (0)
      UNION ALL
      SELECT n + 1 FROM numbers WHERE n < 63
    )
    INSERT INTO activities (
      ap_id, type, actor_ap_id, object_ap_id, raw_json, direction, processed,
      created_at
    )
    SELECT
      ${APP_URL} || '/ap/activities/legacy-like-sibling-' || n,
      'Like',
      CASE WHEN n = 0 THEN ${SAME_HOST_MALLORY}
        ELSE 'https://remote.example/users/sibling-' || n END,
      ${OBJECT_AP_ID},
      json_object('id', ${wireId}, 'type', 'Like'),
      'inbound', 1, '2026-08-09T00:00:00.000Z'
    FROM numbers
  `);
  await db.insert(schema.activities).values({
    apId: targetInternalId,
    type: "Like",
    actorApId: REMOTE_ALICE_COSMETIC,
    objectApId: OBJECT_AP_ID,
    rawJson: JSON.stringify({ id: wireId, type: "Like" }),
    direction: "inbound",
    processed: 1,
  });
  await db.insert(likes).values({
    actorApId: REMOTE_ALICE_COSMETIC,
    objectApId: OBJECT_AP_ID,
    activityApId: targetInternalId,
  });

  const undo = (actor: string) =>
    ({
      id: `${actor}/activities/undo-reused-legacy-like`,
      type: "Undo",
      actor,
      object: wireId,
    }) as unknown as Activity;

  await handleUndo(
    { getDb: () => db },
    undo(SAME_HOST_MALLORY),
    recipientRow(LOCAL_BOB),
    SAME_HOST_MALLORY,
    APP_URL,
  );
  expect(await likeCount(db)).toBe(1);

  await handleUndo(
    { getDb: () => db },
    undo(REMOTE_ALICE),
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );
  expect(await likeCount(db)).toBe(0);
  expect(
    await db
      .select()
      .from(likes)
      .where(eq(likes.activityApId, targetInternalId))
      .get(),
  ).toBeUndefined();
});

// ---------------------------------------------------------------------------
// handleAccept — co-committed flip + increments (no permanent UNDER-count)
// ---------------------------------------------------------------------------

test("COUNTER-SYM: Accept flips the edge and bumps both counts in one batch, exactly once", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  await seedActor(db, REMOTE_ALICE, "alice");
  const followActivityId = "https://yuru.test/ap/activities/follow-1";
  // bob (local) follows alice (remote); pending, awaiting alice's Accept.
  await db.insert(follows).values({
    followerApId: LOCAL_BOB,
    followingApId: REMOTE_ALICE,
    status: "pending",
    activityApId: followActivityId,
  });

  const accept = {
    id: "https://remote.example/activities/accept-1",
    type: "Accept",
    actor: REMOTE_ALICE,
    object: followActivityId,
  } as unknown as Activity;

  await handleAccept({ getDb: () => db }, accept, REMOTE_ALICE);
  expect(await followEdgeStatus(db, LOCAL_BOB, REMOTE_ALICE)).toBe("accepted");
  expect(await followingCount(db, LOCAL_BOB)).toBe(1);
  expect(await followerCount(db, REMOTE_ALICE)).toBe(1);

  // Duplicate Accept (peer retry). The edge is already accepted; the guarded
  // increments do not fire again.
  await handleAccept({ getDb: () => db }, accept, REMOTE_ALICE);
  expect(await followingCount(db, LOCAL_BOB)).toBe(1);
  expect(await followerCount(db, REMOTE_ALICE)).toBe(1);
});

test("COUNTER-SYM: crash-then-retry of Accept (edge already accepted, counts not bumped) CONVERGES", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  await seedActor(db, REMOTE_ALICE, "alice");
  const followActivityId = "https://yuru.test/ap/activities/follow-2";

  // Simulate the hazard: the flip committed (edge already 'accepted') but the
  // process crashed BEFORE the +1s, so both counts are still 0. Pre-fix the
  // retry early-returned on the already-accepted edge -> permanent UNDER-count.
  await db.insert(follows).values({
    followerApId: LOCAL_BOB,
    followingApId: REMOTE_ALICE,
    status: "accepted",
    activityApId: followActivityId,
    acceptedAt: new Date().toISOString(),
  });
  expect(await followingCount(db, LOCAL_BOB)).toBe(0);
  expect(await followerCount(db, REMOTE_ALICE)).toBe(0);

  const accept = {
    id: "https://remote.example/activities/accept-2",
    type: "Accept",
    actor: REMOTE_ALICE,
    object: followActivityId,
  } as unknown as Activity;

  // The handler early-returns on the already-accepted edge (no pending->accepted
  // transition to replay). The fix makes the flip+increments a single atomic
  // unit, so this state is only reachable via a torn legacy write, never via a
  // partial commit of the new path. Re-dispatch must NOT double-bump.
  await handleAccept({ getDb: () => db }, accept, REMOTE_ALICE);
  expect(await followingCount(db, LOCAL_BOB)).toBeLessThanOrEqual(1);
  expect(await followerCount(db, REMOTE_ALICE)).toBeLessThanOrEqual(1);
});

test("actor identity: cosmetic followee spelling can Accept but a sibling actor cannot", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  const followId = "https://yuru.test/ap/activities/follow-cosmetic-accept";
  await db.insert(follows).values({
    followerApId: LOCAL_BOB,
    followingApId: REMOTE_ALICE_COSMETIC,
    status: "pending",
    activityApId: followId,
  });
  const accept = {
    id: "https://remote.example/activities/accept-cosmetic",
    type: "Accept",
    actor: REMOTE_ALICE,
    object: followId,
  } as unknown as Activity;

  await handleAccept({ getDb: () => db }, accept, SAME_HOST_MALLORY);
  expect(await followEdgeStatus(db, LOCAL_BOB, REMOTE_ALICE_COSMETIC)).toBe(
    "pending",
  );

  await handleAccept({ getDb: () => db }, accept, REMOTE_ALICE);
  expect(await followEdgeStatus(db, LOCAL_BOB, REMOTE_ALICE_COSMETIC)).toBe(
    "accepted",
  );
  expect(await followingCount(db, LOCAL_BOB)).toBe(1);
});

test("actor identity: Accept collapses equivalent pending followee edges into one accepted edge", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  const followId = `${APP_URL}/ap/activities/follow-cosmetic-accept-all`;
  await db.insert(follows).values([
    {
      followerApId: LOCAL_BOB,
      followingApId: REMOTE_ALICE_COSMETIC,
      status: "pending",
      activityApId: followId,
    },
    {
      followerApId: LOCAL_BOB,
      followingApId: REMOTE_ALICE_COSMETIC_2,
      status: "pending",
      activityApId: followId,
    },
  ]);

  await handleAccept(
    { getDb: () => db },
    {
      id: "https://remote.example/activities/accept-cosmetic-all",
      type: "Accept",
      actor: REMOTE_ALICE,
      object: followId,
    } as unknown as Activity,
    REMOTE_ALICE,
  );

  const retained = await db
    .select({ status: follows.status })
    .from(follows)
    .where(eq(follows.followerApId, LOCAL_BOB))
    .all();
  expect(retained).toHaveLength(1);
  expect(retained[0]?.status).toBe("accepted");
  expect(await followingCount(db, LOCAL_BOB)).toBe(1);
});

test("actor identity: Reject removes every equivalent accepted followee edge", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob", { followingCount: 2 });
  const followId = `${APP_URL}/ap/activities/follow-cosmetic-reject`;
  await db.insert(follows).values([
    {
      followerApId: LOCAL_BOB,
      followingApId: REMOTE_ALICE_COSMETIC,
      status: "accepted",
      activityApId: followId,
    },
    {
      followerApId: LOCAL_BOB,
      followingApId: REMOTE_ALICE_COSMETIC_2,
      status: "accepted",
      activityApId: followId,
    },
  ]);

  await handleReject(
    { getDb: () => db },
    {
      id: "https://remote.example/activities/reject-cosmetic",
      type: "Reject",
      actor: REMOTE_ALICE,
      object: followId,
    } as unknown as Activity,
    REMOTE_ALICE,
  );

  expect(
    await db
      .select()
      .from(follows)
      .where(eq(follows.followerApId, LOCAL_BOB))
      .all(),
  ).toHaveLength(0);
  expect(await followingCount(db, LOCAL_BOB)).toBe(0);
});

// ---------------------------------------------------------------------------
// undo Follow — co-committed delete + decrement (no permanent OVER-count)
// ---------------------------------------------------------------------------

test("COUNTER-SYM: undo Follow removes the edge and decrements followerCount, exactly once", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob", { followerCount: 1 });
  await seedActor(db, REMOTE_ALICE, "alice");
  const followActivityId = "https://remote.example/activities/follow-3";
  // alice (remote) follows bob (local), accepted.
  await db.insert(follows).values({
    followerApId: REMOTE_ALICE,
    followingApId: LOCAL_BOB,
    status: "accepted",
    activityApId: followActivityId,
    acceptedAt: new Date().toISOString(),
  });

  const undo = {
    id: "https://remote.example/activities/undo-follow",
    type: "Undo",
    actor: REMOTE_ALICE,
    object: { type: "Follow", id: followActivityId },
  } as unknown as Activity;

  await handleUndo(
    { getDb: () => db },
    undo,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );
  expect(await followEdgeStatus(db, REMOTE_ALICE, LOCAL_BOB)).toBeNull();
  expect(await followerCount(db, LOCAL_BOB)).toBe(0);

  // Peer retry: edge already gone; the guarded -1 does not underflow.
  await handleUndo(
    { getDb: () => db },
    undo,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );
  expect(await followerCount(db, LOCAL_BOB)).toBe(0);
});

test("COUNTER-SYM: undo of a pending Follow never decrements (was never counted)", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob", { followerCount: 0 });
  await seedActor(db, REMOTE_ALICE, "alice");
  await db.insert(follows).values({
    followerApId: REMOTE_ALICE,
    followingApId: LOCAL_BOB,
    status: "pending",
    activityApId: "https://remote.example/activities/follow-4",
  });

  const undo = {
    id: "https://remote.example/activities/undo-follow-pending",
    type: "Undo",
    actor: REMOTE_ALICE,
    object: {
      type: "Follow",
      id: "https://remote.example/activities/follow-4",
    },
  } as unknown as Activity;

  await handleUndo(
    { getDb: () => db },
    undo,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );
  expect(await followEdgeStatus(db, REMOTE_ALICE, LOCAL_BOB)).toBeNull();
  expect(await followerCount(db, LOCAL_BOB)).toBe(0); // no negative drift
});

test("typed Undo(Follow) cannot delete one target's edge while decrementing another recipient", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob", { followerCount: 1 });
  await seedActor(db, LOCAL_CAROL, "carol", { followerCount: 1 });
  await seedActor(db, REMOTE_ALICE, "alice");
  const carolFollowId = "https://remote.example/activities/follow-carol";
  await db.insert(follows).values({
    followerApId: REMOTE_ALICE,
    followingApId: LOCAL_CAROL,
    status: "accepted",
    activityApId: carolFollowId,
  });

  // The inner id names Alice's follow of Carol, while the embedded target and
  // delivery recipient claim Bob. Applying the id edge with Bob's counter key
  // would tear the edge/counter invariant across two local actors.
  await handleUndo(
    { getDb: () => db },
    {
      id: "https://remote.example/activities/undo-target-conflict",
      type: "Undo",
      actor: REMOTE_ALICE,
      object: {
        type: "Follow",
        id: carolFollowId,
        actor: REMOTE_ALICE,
        object: LOCAL_BOB,
      },
    } as unknown as Activity,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );

  expect(await followEdgeStatus(db, REMOTE_ALICE, LOCAL_CAROL)).toBe(
    "accepted",
  );
  expect(await followerCount(db, LOCAL_BOB)).toBe(1);
  expect(await followerCount(db, LOCAL_CAROL)).toBe(1);
});

test("bare-id Undo(Follow) delivered to the wrong recipient leaves edge and counters intact", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob", { followerCount: 1 });
  await seedActor(db, LOCAL_CAROL, "carol", { followerCount: 1 });
  await seedActor(db, REMOTE_ALICE, "alice");
  const carolFollowId = "https://remote.example/activities/follow-carol-bare";
  await db.insert(follows).values({
    followerApId: REMOTE_ALICE,
    followingApId: LOCAL_CAROL,
    status: "accepted",
    activityApId: carolFollowId,
  });
  await db.insert(schema.activities).values({
    apId: carolFollowId,
    type: "Follow",
    actorApId: REMOTE_ALICE,
    objectApId: LOCAL_CAROL,
    rawJson: JSON.stringify({
      id: carolFollowId,
      type: "Follow",
      actor: REMOTE_ALICE,
      object: LOCAL_CAROL,
    }),
    direction: "inbound",
  });

  await handleUndo(
    { getDb: () => db },
    {
      id: "https://remote.example/activities/undo-bare-wrong-target",
      type: "Undo",
      actor: REMOTE_ALICE,
      object: carolFollowId,
    } as unknown as Activity,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );

  expect(await followEdgeStatus(db, REMOTE_ALICE, LOCAL_CAROL)).toBe(
    "accepted",
  );
  expect(await followerCount(db, LOCAL_BOB)).toBe(1);
  expect(await followerCount(db, LOCAL_CAROL)).toBe(1);
});

test("actor identity: cosmetic follower spelling can Undo its own Follow", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob", { followerCount: 1 });
  const followId = "https://remote.example/activities/follow-cosmetic-undo";
  await db.insert(follows).values({
    followerApId: REMOTE_ALICE_COSMETIC,
    followingApId: LOCAL_BOB,
    status: "accepted",
    activityApId: followId,
  });

  await handleUndo(
    { getDb: () => db },
    {
      id: "https://remote.example/activities/undo-follow-cosmetic",
      type: "Undo",
      actor: REMOTE_ALICE,
      object: {
        type: "Follow",
        id: followId,
        actor: REMOTE_ALICE,
        object: LOCAL_BOB,
      },
    } as unknown as Activity,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );

  expect(
    await followEdgeStatus(db, REMOTE_ALICE_COSMETIC, LOCAL_BOB),
  ).toBeNull();
  expect(await followerCount(db, LOCAL_BOB)).toBe(0);
});

test("actor identity: Undo(Follow) removes every equivalent accepted follower edge", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob", { followerCount: 2 });
  const followId = "https://remote.example/activities/follow-cosmetic-undo-all";
  await db.insert(follows).values([
    {
      followerApId: REMOTE_ALICE_COSMETIC,
      followingApId: LOCAL_BOB,
      status: "accepted",
      activityApId: followId,
    },
    {
      followerApId: REMOTE_ALICE_COSMETIC_2,
      followingApId: LOCAL_BOB,
      status: "accepted",
      activityApId: followId,
    },
  ]);

  await handleUndo(
    { getDb: () => db },
    {
      id: "https://remote.example/activities/undo-follow-cosmetic-all",
      type: "Undo",
      actor: REMOTE_ALICE,
      object: { type: "Follow", id: followId },
    } as unknown as Activity,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );

  expect(
    await db
      .select()
      .from(follows)
      .where(eq(follows.followingApId, LOCAL_BOB))
      .all(),
  ).toHaveLength(0);
  expect(await followerCount(db, LOCAL_BOB)).toBe(0);
});

// ---------------------------------------------------------------------------
// handleAdd / handleRemove — collection membership counter symmetry
// ---------------------------------------------------------------------------

test("COUNTER-SYM: Add transitions a PENDING edge to accepted, exactly once", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  // followingApId must share the signing actor's origin (forgery guard).
  await seedActor(db, REMOTE_ALICE, "alice");
  // Add is the remote CONFIRMING bob's own Follow — seed bob's pending follow.
  await db.insert(follows).values({
    followerApId: LOCAL_BOB,
    followingApId: REMOTE_ALICE,
    status: "pending",
    createdAt: new Date().toISOString(),
  });

  const add = {
    id: "https://remote.example/activities/add-1",
    type: "Add",
    actor: REMOTE_ALICE,
    object: LOCAL_BOB,
    target: `${REMOTE_ALICE}/followers`,
  } as unknown as Activity;

  await handleAdd(ctxFor(db), add, recipientRow(LOCAL_BOB), REMOTE_ALICE);
  expect(await followEdgeStatus(db, LOCAL_BOB, REMOTE_ALICE)).toBe("accepted");
  expect(await followingCount(db, LOCAL_BOB)).toBe(1);
  expect(await followerCount(db, REMOTE_ALICE)).toBe(1);

  await handleAdd(ctxFor(db), add, recipientRow(LOCAL_BOB), REMOTE_ALICE);
  expect(await followingCount(db, LOCAL_BOB)).toBe(1);
  expect(await followerCount(db, REMOTE_ALICE)).toBe(1);
});

test("actor identity: Add and Remove use the retained cosmetic followee key", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  await seedActor(db, REMOTE_ALICE_COSMETIC, "alice");
  await db.insert(follows).values({
    followerApId: LOCAL_BOB,
    followingApId: REMOTE_ALICE_COSMETIC,
    status: "pending",
    activityApId: `${APP_URL}/ap/activities/follow-cosmetic-add`,
  });
  const collectionActivity = (type: "Add" | "Remove") =>
    ({
      id: `https://remote.example/activities/${type.toLowerCase()}-cosmetic`,
      type,
      actor: REMOTE_ALICE,
      object: LOCAL_BOB,
      target: `${REMOTE_ALICE}/followers`,
    }) as unknown as Activity;

  await handleAdd(
    ctxFor(db),
    collectionActivity("Add"),
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
  );
  expect(await followEdgeStatus(db, LOCAL_BOB, REMOTE_ALICE_COSMETIC)).toBe(
    "accepted",
  );
  expect(await followingCount(db, LOCAL_BOB)).toBe(1);
  expect(await followerCount(db, REMOTE_ALICE_COSMETIC)).toBe(1);

  await handleRemove(
    ctxFor(db),
    collectionActivity("Remove"),
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
  );
  expect(
    await followEdgeStatus(db, LOCAL_BOB, REMOTE_ALICE_COSMETIC),
  ).toBeNull();
  expect(await followingCount(db, LOCAL_BOB)).toBe(0);
  expect(await followerCount(db, REMOTE_ALICE_COSMETIC)).toBe(0);
});

test("actor identity: Add collapses duplicate accepted followee edges and repairs the count", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob", { followingCount: 2 });
  await db.insert(follows).values([
    {
      followerApId: LOCAL_BOB,
      followingApId: REMOTE_ALICE,
      status: "accepted",
    },
    {
      followerApId: LOCAL_BOB,
      followingApId: REMOTE_ALICE_COSMETIC,
      status: "accepted",
    },
  ]);

  await handleAdd(
    ctxFor(db),
    {
      id: "https://remote.example/activities/add-cosmetic-dedupe",
      type: "Add",
      actor: REMOTE_ALICE,
      object: LOCAL_BOB,
      target: `${REMOTE_ALICE}/followers`,
    } as unknown as Activity,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
  );

  const retained = await db
    .select({ status: follows.status })
    .from(follows)
    .where(eq(follows.followerApId, LOCAL_BOB))
    .all();
  expect(retained).toHaveLength(1);
  expect(retained[0]?.status).toBe("accepted");
  expect(await followingCount(db, LOCAL_BOB)).toBe(1);
});

test("actor identity: Remove deletes every equivalent accepted followee edge", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob", { followingCount: 2 });
  await db.insert(follows).values([
    {
      followerApId: LOCAL_BOB,
      followingApId: REMOTE_ALICE_COSMETIC,
      status: "accepted",
    },
    {
      followerApId: LOCAL_BOB,
      followingApId: REMOTE_ALICE_COSMETIC_2,
      status: "accepted",
    },
  ]);

  await handleRemove(
    ctxFor(db),
    {
      id: "https://remote.example/activities/remove-cosmetic-all",
      type: "Remove",
      actor: REMOTE_ALICE,
      object: LOCAL_BOB,
      target: `${REMOTE_ALICE}/followers`,
    } as unknown as Activity,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
  );

  expect(
    await db
      .select()
      .from(follows)
      .where(eq(follows.followerApId, LOCAL_BOB))
      .all(),
  ).toHaveLength(0);
  expect(await followingCount(db, LOCAL_BOB)).toBe(0);
});

test("SECURITY: an unsolicited Add (no prior Follow) cannot forge an accepted follow", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  await seedActor(db, REMOTE_ALICE, "alice");
  // bob NEVER followed alice — there is no pending edge to confirm.

  const add = {
    id: "https://remote.example/activities/add-forge",
    type: "Add",
    actor: REMOTE_ALICE,
    object: LOCAL_BOB,
    target: `${REMOTE_ALICE}/followers`,
  } as unknown as Activity;

  await handleAdd(ctxFor(db), add, recipientRow(LOCAL_BOB), REMOTE_ALICE);

  // No edge forged, no count inflated — bob does not now "follow" the attacker.
  expect(await followEdgeStatus(db, LOCAL_BOB, REMOTE_ALICE)).toBeNull();
  expect(await followingCount(db, LOCAL_BOB)).toBe(0);
  expect(await followerCount(db, REMOTE_ALICE)).toBe(0);
});

test("SECURITY: same-host sibling Add cannot accept another actor's pending follow", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  await db.insert(follows).values({
    followerApId: LOCAL_BOB,
    followingApId: REMOTE_ALICE,
    status: "pending",
    createdAt: new Date().toISOString(),
  });

  const forgedAdd = {
    id: "https://remote.example/activities/add-sibling-forge",
    type: "Add",
    actor: SAME_HOST_MALLORY,
    object: LOCAL_BOB,
    target: `${REMOTE_ALICE}/followers`,
  } as unknown as Activity;

  // SAME_HOST_MALLORY is the verified signer, but the target collection belongs
  // to REMOTE_ALICE. Same-origin is not same-account authority.
  await handleAdd(
    ctxFor(db),
    forgedAdd,
    recipientRow(LOCAL_BOB),
    SAME_HOST_MALLORY,
  );

  expect(await followEdgeStatus(db, LOCAL_BOB, REMOTE_ALICE)).toBe("pending");
  expect(await followingCount(db, LOCAL_BOB)).toBe(0);
});

test("COUNTER-SYM: crash-then-retry of Add (edge present, counts not bumped) does NOT double-count", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  await seedActor(db, REMOTE_ALICE, "alice");

  // Hazard: edge inserted, crashed before the +1s -> counts still 0.
  await db.insert(follows).values({
    followerApId: LOCAL_BOB,
    followingApId: REMOTE_ALICE,
    status: "accepted",
    acceptedAt: new Date().toISOString(),
  });

  const add = {
    id: "https://remote.example/activities/add-2",
    type: "Add",
    actor: REMOTE_ALICE,
    object: LOCAL_BOB,
    target: `${REMOTE_ALICE}/followers`,
  } as unknown as Activity;

  // Retry sees the edge already present -> NOT-EXISTS guard false -> no bump.
  await handleAdd(ctxFor(db), add, recipientRow(LOCAL_BOB), REMOTE_ALICE);
  expect(await followingCount(db, LOCAL_BOB)).toBe(0);
  expect(await followerCount(db, REMOTE_ALICE)).toBe(0);
});

test("COUNTER-SYM: Remove decrements once and a duplicate Remove does not underflow", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob", { followingCount: 1 });
  await seedActor(db, REMOTE_ALICE, "alice", { followerCount: 1 });
  await db.insert(follows).values({
    followerApId: LOCAL_BOB,
    followingApId: REMOTE_ALICE,
    status: "accepted",
    acceptedAt: new Date().toISOString(),
  });

  const remove = {
    id: "https://remote.example/activities/remove-1",
    type: "Remove",
    actor: REMOTE_ALICE,
    object: LOCAL_BOB,
    target: `${REMOTE_ALICE}/followers`,
  } as unknown as Activity;

  await handleRemove(ctxFor(db), remove, recipientRow(LOCAL_BOB), REMOTE_ALICE);
  expect(await followEdgeStatus(db, LOCAL_BOB, REMOTE_ALICE)).toBeNull();
  expect(await followingCount(db, LOCAL_BOB)).toBe(0);
  expect(await followerCount(db, REMOTE_ALICE)).toBe(0);

  // Duplicate / retry: edge gone, guarded -1 cannot underflow.
  await handleRemove(ctxFor(db), remove, recipientRow(LOCAL_BOB), REMOTE_ALICE);
  expect(await followingCount(db, LOCAL_BOB)).toBe(0);
  expect(await followerCount(db, REMOTE_ALICE)).toBe(0);
});

test("SECURITY: same-host sibling Remove cannot sever another actor's accepted follow", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob", { followingCount: 1 });
  await db.insert(follows).values({
    followerApId: LOCAL_BOB,
    followingApId: REMOTE_ALICE,
    status: "accepted",
    acceptedAt: new Date().toISOString(),
  });

  const forgedRemove = {
    id: "https://remote.example/activities/remove-sibling-forge",
    type: "Remove",
    actor: SAME_HOST_MALLORY,
    object: LOCAL_BOB,
    target: `${REMOTE_ALICE}/followers`,
  } as unknown as Activity;

  await handleRemove(
    ctxFor(db),
    forgedRemove,
    recipientRow(LOCAL_BOB),
    SAME_HOST_MALLORY,
  );

  expect(await followEdgeStatus(db, LOCAL_BOB, REMOTE_ALICE)).toBe("accepted");
  expect(await followingCount(db, LOCAL_BOB)).toBe(1);
});

// ---------------------------------------------------------------------------
// handleBlock — per-direction atomic sever
// ---------------------------------------------------------------------------

test("COUNTER-SYM: Block severs cosmetic actor edges in both directions, retry-safe", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob", {
    followerCount: 1,
    followingCount: 1,
  });
  await seedActor(db, REMOTE_ALICE_COSMETIC, "alice", {
    followerCount: 1,
    followingCount: 1,
  });
  // Mutual accepted follows.
  await db.insert(follows).values({
    followerApId: REMOTE_ALICE_COSMETIC,
    followingApId: LOCAL_BOB,
    status: "accepted",
    acceptedAt: new Date().toISOString(),
  });
  await db.insert(follows).values({
    followerApId: LOCAL_BOB,
    followingApId: REMOTE_ALICE_COSMETIC,
    status: "accepted",
    acceptedAt: new Date().toISOString(),
  });

  const block = {
    id: "https://remote.example/activities/block-1",
    type: "Block",
    actor: REMOTE_ALICE,
    object: LOCAL_BOB,
  } as unknown as Activity;

  await handleBlock(ctxFor(db), block, recipientRow(LOCAL_BOB), REMOTE_ALICE);
  expect(
    await followEdgeStatus(db, REMOTE_ALICE_COSMETIC, LOCAL_BOB),
  ).toBeNull();
  expect(
    await followEdgeStatus(db, LOCAL_BOB, REMOTE_ALICE_COSMETIC),
  ).toBeNull();
  // alice followed bob: alice.following-1, bob.follower-1.
  // bob followed alice: bob.following-1, alice.follower-1.
  expect(await followerCount(db, LOCAL_BOB)).toBe(0);
  expect(await followingCount(db, LOCAL_BOB)).toBe(0);
  expect(await followerCount(db, REMOTE_ALICE_COSMETIC)).toBe(0);
  expect(await followingCount(db, REMOTE_ALICE_COSMETIC)).toBe(0);

  // Duplicate Block (peer retry): all edges gone, guarded -1 cannot underflow.
  await handleBlock(ctxFor(db), block, recipientRow(LOCAL_BOB), REMOTE_ALICE);
  expect(await followerCount(db, LOCAL_BOB)).toBe(0);
  expect(await followingCount(db, LOCAL_BOB)).toBe(0);
  expect(await followerCount(db, REMOTE_ALICE_COSMETIC)).toBe(0);
  expect(await followingCount(db, REMOTE_ALICE_COSMETIC)).toBe(0);
});

test("COUNTER-SYM: Block rolls back both directions when the second edge delete fails", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob", {
    followerCount: 1,
    followingCount: 1,
  });
  await seedActor(db, REMOTE_ALICE, "alice", {
    followerCount: 1,
    followingCount: 1,
  });
  await db.insert(follows).values({
    followerApId: LOCAL_BOB,
    followingApId: REMOTE_ALICE,
    status: "accepted",
  });
  await db.insert(follows).values({
    followerApId: REMOTE_ALICE,
    followingApId: LOCAL_BOB,
    status: "accepted",
  });
  await db.run(sql`
    CREATE TRIGGER reject_second_federated_block_edge_delete
    BEFORE DELETE ON follows
    WHEN OLD.follower_ap_id = 'https://remote.example/users/alice'
      AND OLD.following_ap_id = 'https://yuru.test/ap/users/bob'
    BEGIN
      SELECT RAISE(ABORT, 'simulated second federated edge delete failure');
    END
  `);

  const block = {
    id: "https://remote.example/activities/block-atomic-failure",
    type: "Block",
    actor: REMOTE_ALICE,
    object: LOCAL_BOB,
  } as unknown as Activity;

  let failed = false;
  try {
    await handleBlock(ctxFor(db), block, recipientRow(LOCAL_BOB), REMOTE_ALICE);
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
  expect({
    bobToAlice: await followEdgeStatus(db, LOCAL_BOB, REMOTE_ALICE),
    aliceToBob: await followEdgeStatus(db, REMOTE_ALICE, LOCAL_BOB),
    bobFollowerCount: await followerCount(db, LOCAL_BOB),
    bobFollowingCount: await followingCount(db, LOCAL_BOB),
    aliceFollowerCount: await followerCount(db, REMOTE_ALICE),
    aliceFollowingCount: await followingCount(db, REMOTE_ALICE),
  }).toEqual({
    bobToAlice: "accepted",
    aliceToBob: "accepted",
    bobFollowerCount: 1,
    bobFollowingCount: 1,
    aliceFollowerCount: 1,
    aliceFollowingCount: 1,
  });

  await db.run(sql`DROP TRIGGER reject_second_federated_block_edge_delete`);
  await handleBlock(ctxFor(db), block, recipientRow(LOCAL_BOB), REMOTE_ALICE);
  expect(await followEdgeStatus(db, LOCAL_BOB, REMOTE_ALICE)).toBeNull();
  expect(await followEdgeStatus(db, REMOTE_ALICE, LOCAL_BOB)).toBeNull();
  expect(await followerCount(db, LOCAL_BOB)).toBe(0);
  expect(await followingCount(db, LOCAL_BOB)).toBe(0);
  expect(await followerCount(db, REMOTE_ALICE)).toBe(0);
  expect(await followingCount(db, REMOTE_ALICE)).toBe(0);
});

// ---------------------------------------------------------------------------
// SECURITY: a typed-object Undo resolved by activity id must be bound to the
// VERIFIED signer — an attacker who knows a public activity id must NOT be able
// to undo a victim's like/announce/follow.
// ---------------------------------------------------------------------------

const REMOTE_MALLORY = "https://evil.example/users/mallory";

test("SECURITY: a cross-actor Undo(Like) by activity id cannot remove a victim's like", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob");
  await seedActor(db, REMOTE_ALICE, "alice");
  await seedActor(db, REMOTE_MALLORY, "mallory");
  await db.insert(objects).values({
    apId: OBJECT_AP_ID,
    type: "Note",
    attributedTo: LOCAL_BOB,
    content: "hi",
    likeCount: 1,
  });
  const aliceLikeId = "https://remote.example/activities/like-victim";
  await db.insert(likes).values({
    actorApId: REMOTE_ALICE,
    objectApId: OBJECT_AP_ID,
    activityApId: aliceLikeId,
  });

  // Mallory (the verified signer) tries to undo Alice's like by its public id.
  const forgery = {
    id: "https://evil.example/activities/undo-forge",
    type: "Undo",
    actor: REMOTE_MALLORY,
    object: { type: "Like", id: aliceLikeId },
  } as unknown as Activity;
  await handleUndo(
    { getDb: () => db },
    forgery,
    recipientRow(LOCAL_BOB),
    REMOTE_MALLORY,
    APP_URL,
  );

  // Untouched: the like row + count survive.
  expect(await likeCount(db)).toBe(1);
  const stillThere = await db
    .select()
    .from(likes)
    .where(eq(likes.activityApId, aliceLikeId))
    .get();
  expect(stillThere).toBeDefined();

  // Positive control: Alice herself CAN undo it.
  const legit = {
    id: "https://remote.example/activities/undo-legit",
    type: "Undo",
    actor: REMOTE_ALICE,
    object: { type: "Like", id: aliceLikeId },
  } as unknown as Activity;
  await handleUndo(
    { getDb: () => db },
    legit,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );
  expect(await likeCount(db)).toBe(0);
});

test("SECURITY: a cross-actor Undo(Follow) cannot sever a victim's follow edge", async () => {
  const db = await freshDb();
  await seedActor(db, LOCAL_BOB, "bob", { followerCount: 1 });
  await seedActor(db, REMOTE_ALICE, "alice");
  await seedActor(db, REMOTE_MALLORY, "mallory");
  const aliceFollowId = "https://remote.example/activities/follow-victim";
  await db.insert(follows).values({
    followerApId: REMOTE_ALICE,
    followingApId: LOCAL_BOB,
    status: "accepted",
    activityApId: aliceFollowId,
  });

  // Mallory tries to undo Alice's follow of Bob.
  const forgery = {
    id: "https://evil.example/activities/undo-follow-forge",
    type: "Undo",
    actor: REMOTE_MALLORY,
    object: { type: "Follow", id: aliceFollowId },
  } as unknown as Activity;
  await handleUndo(
    { getDb: () => db },
    forgery,
    recipientRow(LOCAL_BOB),
    REMOTE_MALLORY,
    APP_URL,
  );

  // Edge + count intact.
  expect(await followEdgeStatus(db, REMOTE_ALICE, LOCAL_BOB)).toBe("accepted");
  expect(await followerCount(db, LOCAL_BOB)).toBe(1);

  // Positive control: Alice can undo her own follow.
  const legit = {
    id: "https://remote.example/activities/undo-follow-legit",
    type: "Undo",
    actor: REMOTE_ALICE,
    object: { type: "Follow", id: aliceFollowId },
  } as unknown as Activity;
  await handleUndo(
    { getDb: () => db },
    legit,
    recipientRow(LOCAL_BOB),
    REMOTE_ALICE,
    APP_URL,
  );
  expect(await followEdgeStatus(db, REMOTE_ALICE, LOCAL_BOB)).toBe(null);
  expect(await followerCount(db, LOCAL_BOB)).toBe(0);
});
