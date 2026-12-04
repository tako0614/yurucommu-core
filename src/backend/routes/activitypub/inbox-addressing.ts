/**
 * Shared-inbox addressing: which LOCAL actors is an inbound activity for?
 *
 * The old model was an exception list. Six types were "recipient independent"
 * and dispatched once; everything else fell through to "fan out to every local
 * actor that follows the SENDER". That fallback is a guess, and it is wrong in
 * both directions:
 *
 *   - A DM or a Like from someone the recipient does not follow resolved to
 *     ZERO recipients. The route then committed `processed = 1`, so the
 *     activity was permanently un-redeliverable — a silent drop with a 202.
 *     Our own delivery planner always prefers `endpoints.sharedInbox`, and so
 *     does Mastodon, so this is the NORMAL inbound path, not an edge case.
 *   - `Like` / `Announce` were fanned out once PER LOCAL FOLLOWER even though
 *     their handlers take `_recipient` and resolve the target from the object's
 *     `attributedTo`. Every extra follower was one more redundant whole-row
 *     counter recompute.
 *
 * The replacement is a total function over the handled activity types. Every
 * type declares its addressing class, `satisfies` makes the map exhaustive, and
 * a new handler therefore cannot be added without declaring where it is
 * addressed — the enforcement is `bunx tsc --noEmit`, not a lint script.
 */

import { and, eq, inArray } from "drizzle-orm";
import type { Database } from "../../../db/index.ts";
import { actors, follows, inChunks } from "../../../db/index.ts";
import { isLocal } from "../../lib/ap-ids.ts";
import {
  getActivityObject,
  getActivityObjectId,
  typeIncludes,
  type Activity,
  type InboundDatabaseAccess,
} from "./inbox-types.ts";
import { findFollowByActivityId } from "./handlers/inbox-shared-helpers.ts";
import {
  addressesPublic,
  collectBoundedInboundAddresses,
  type InboundAddressingFailureReason,
  type InboundAddressingResult,
} from "./inbound-addressing.ts";

/** The Drizzle row type for actors table */
export type ActorRow = typeof actors.$inferSelect;

/**
 * How an inbound activity names its recipients.
 *
 * `audience` is never DECLARED — it is only ever the RESULT of resolving an
 * `addressed` activity whose addressing actually contains a Public or
 * followers-collection marker. That distinction is the whole point: the old
 * code performed a follower fan-out because it had found no other recipient,
 * rather than because the activity asked for one.
 */
export type AddressingClass =
  "instance" | "object-actor" | "addressed" | "audience";

export type DeclaredAddressingClass = Exclude<AddressingClass, "audience">;

/** Activity types `dispatchUserActivity` handles. */
export const HANDLED_ACTIVITY_TYPES = [
  "Follow",
  "Accept",
  "Undo",
  "Like",
  "Create",
  "Delete",
  "Announce",
  "Update",
  "Reject",
  "Add",
  "Remove",
  "Block",
  "Flag",
  "Move",
] as const;

export type HandledActivityType = (typeof HANDLED_ACTIVITY_TYPES)[number];

/**
 * The addressing declaration. `satisfies` keeps it total: adding a handler to
 * {@link HANDLED_ACTIVITY_TYPES} without a class here is a type error.
 *
 * `Like` and `Announce` are `instance`: their handlers already ignore the
 * recipient argument and resolve the affected object (and its owner) from
 * `activity.object`, so dispatching them once is not a behaviour change — it
 * only removes the per-follower duplication.
 *
 * `Undo` is declared `object-actor` because Undo(Follow|Block) must reach the
 * followed/blocked actor. Undo(Like|Announce) carries no local actor target and
 * is actor-keyed + idempotent, so the resolver downgrades it to `instance`.
 */
export const ACTIVITY_ADDRESSING = {
  Accept: "instance",
  Delete: "instance",
  Update: "instance",
  Reject: "instance",
  Flag: "instance",
  Move: "instance",
  Like: "instance",
  Announce: "instance",

  Follow: "object-actor",
  Block: "object-actor",
  Undo: "object-actor",

  Create: "addressed",
  Add: "addressed",
  Remove: "addressed",
} satisfies Record<HandledActivityType, DeclaredAddressingClass>;

export function isHandledActivityType(
  type: string,
): type is HandledActivityType {
  return type in ACTIVITY_ADDRESSING;
}

/**
 * Every IRI the activity uses to name an audience, from the ENVELOPE and from
 * an embedded object. The envelope fields used to be discarded by
 * `parseActivity`, which is why a DM's addressing never reached routing.
 *
 * `bto`/`bcc` are included: a peer that strips them before delivery simply
 * contributes nothing, and one that does not must still be honoured.
 */
export function collectAddresses(activity: Activity): InboundAddressingResult {
  const object = typeof activity.object === "string" ? null : activity.object;
  return collectBoundedInboundAddresses(
    object ? [activity, object] : [activity],
  );
}

/**
 * A followers-collection IRI. Matched by suffix, exactly like the visibility
 * classifier in inbox-content-handlers — resolving the sender's real
 * `followers` URL would need a network fetch for a remote actor.
 */
function addressesFollowersCollection(addresses: readonly string[]): boolean {
  return addresses.some((a) => a.endsWith("/followers"));
}

export type AddressingResolution = {
  /** The class actually applied (may be `audience`, which is never declared). */
  readonly cls: AddressingClass;
  readonly recipients: readonly ActorRow[];
  /** Addressing IRIs read off the activity, for logging. */
  readonly addresses: readonly string[];
  /** Invalid projections are undeliverable and must never be truncated. */
  readonly invalidReason?: InboundAddressingFailureReason;
};

/**
 * Local actors explicitly named in the addressing.
 */
async function resolveAddressedLocalActors(
  db: Database,
  addresses: readonly string[],
  baseUrl: string,
): Promise<ActorRow[]> {
  const localIris = addresses.filter(
    (a) => isLocal(a, baseUrl) && !addressesPublic([a]),
  );
  if (localIris.length === 0) return [];
  // Bounded by the shared 64-entry contract, but routed through inChunks so
  // the D1 parameter rule holds if that bound is ever raised.
  return await inChunks(localIris, (chunk) =>
    db.query.actors.findMany({ where: inArray(actors.apId, [...chunk]) }),
  );
}

/**
 * Local actors with an accepted follow of `senderApId`.
 */
async function resolveLocalFollowers(
  db: Database,
  senderApId: string,
  baseUrl: string,
  limit: number,
): Promise<ActorRow[]> {
  const rows = await db
    .select({ followerApId: follows.followerApId })
    .from(follows)
    .where(
      and(
        eq(follows.followingApId, senderApId),
        eq(follows.status, "accepted"),
      ),
    )
    .limit(limit);

  const localFollowerApIds = rows
    .map((row) => row.followerApId)
    .filter((apId) => isLocal(apId, baseUrl));
  if (localFollowerApIds.length === 0) return [];

  return await inChunks(localFollowerApIds, (chunk) =>
    db.query.actors.findMany({ where: inArray(actors.apId, [...chunk]) }),
  );
}

/**
 * Resolve an `addressed` activity's local recipients.
 *
 * A follower fan-out happens ONLY when the activity actually addresses Public
 * or a followers collection (`audience`). An activity that names specific
 * actors resolves to exactly those (`addressed`). An activity that names
 * neither resolves to nothing, and the caller must treat that as UNDELIVERABLE
 * rather than as a completed no-op — the old code's `processed = 1` on that
 * branch is what made non-follower DMs unrecoverable.
 */
export async function resolveAddressedRecipients(
  db: Database,
  activity: Activity,
  senderApId: string,
  baseUrl: string,
  followerFanoutLimit: number,
): Promise<AddressingResolution> {
  const collected = collectAddresses(activity);
  if (!collected.ok) {
    return {
      cls: "addressed",
      recipients: [],
      addresses: collected.addresses,
      invalidReason: collected.reason,
    };
  }
  const addresses = collected.addresses;
  const addressed = await resolveAddressedLocalActors(db, addresses, baseUrl);

  const wantsAudience =
    addressesPublic([...addresses]) || addressesFollowersCollection(addresses);

  if (!wantsAudience) {
    return { cls: "addressed", recipients: addressed, addresses };
  }

  const followers = await resolveLocalFollowers(
    db,
    senderApId,
    baseUrl,
    followerFanoutLimit,
  );
  const byApId = new Map<string, ActorRow>();
  for (const row of [...addressed, ...followers]) byApId.set(row.apId, row);
  return { cls: "audience", recipients: [...byApId.values()], addresses };
}

/**
 * Resolve the LOCAL actor named by `activity.object` (an actor IRI). Used for
 * object-actor-scoped activities (e.g. `Follow`) delivered to the SHARED inbox:
 * their recipient is the actor in `object`, not the followers of the sender, so
 * they must not go through the follower fan-out. Returns null when the object
 * is missing, remote, or not a known local actor.
 */
async function resolveLocalActorFromObject(
  database: InboundDatabaseAccess,
  activity: Activity,
  baseUrl: string,
): Promise<ActorRow | null> {
  const objectId = getActivityObjectId(activity);
  if (!objectId || !isLocal(objectId, baseUrl)) return null;
  const db = database.getDb();
  const row = await db.query.actors.findFirst({
    where: eq(actors.apId, objectId),
  });
  return row ?? null;
}

async function findLocalActorByApId(
  database: InboundDatabaseAccess,
  apId: string,
  baseUrl: string,
): Promise<ActorRow | null> {
  if (!isLocal(apId, baseUrl)) return null;
  const row = await database.getDb().query.actors.findFirst({
    where: eq(actors.apId, apId),
  });
  return row ?? null;
}

/**
 * Classify a shared-inbox activity whose recipient is an ACTOR named by the
 * activity (not the followers of the sender), and resolve that local target:
 *  - `Follow` / `Block`: the target is `activity.object` (the followed/blocked
 *    actor). handleFollow/handleBlock key off `recipient`, so it MUST be that
 *    actor, never a follower of the sender.
 *  - `Undo(Follow|Block)`: undoFollow decrements `recipient`'s followerCount, so
 *    the recipient must be the followed actor. Resolve it from the wrapped
 *    activity's object (typed inner) or by looking up the referenced follow edge
 *    (bare-string inner). Undo(Like|Announce) is actor-keyed + idempotent, so it
 *    is NOT actor-scoped (`scoped: false`) and is dispatched ONCE as an
 *    instance activity.
 * `scoped: true` with `target: null` = an actor-scoped activity that names no
 * known LOCAL actor → an honest no-op (do not fan out to the sender's followers).
 */
type ObjectActorTarget = {
  scoped: boolean;
  target: ActorRow | null;
  /**
   * A scoped activity with no target that is nonetheless COMPLETE — e.g. an
   * Undo(Follow) whose edge is already gone. Distinguished from "named a local
   * actor we do not host", which is undeliverable.
   */
  noop?: boolean;
};

export async function resolveObjectActorTarget(
  database: InboundDatabaseAccess,
  activityType: string,
  activity: Activity,
  baseUrl: string,
): Promise<ObjectActorTarget> {
  if (activityType === "Follow" || activityType === "Block") {
    return {
      scoped: true,
      target: await resolveLocalActorFromObject(database, activity, baseUrl),
    };
  }
  if (activityType === "Undo") {
    const inner = getActivityObject(activity) as {
      type?: string | string[];
      object?: unknown;
    } | null;
    const innerObjectId = inner
      ? typeof inner.object === "string"
        ? inner.object
        : ((inner.object as { id?: string } | undefined)?.id ?? null)
      : null;

    // Undo(Block): the target is the blocked actor named in `inner.object`.
    // Block has no activity-id-keyed edge, so an absent object is a null no-op.
    if (typeIncludes(inner?.type, "Block")) {
      return {
        scoped: true,
        target: innerObjectId
          ? await findLocalActorByApId(database, innerObjectId, baseUrl)
          : null,
      };
    }

    // Undo(Follow): the followed actor — undoFollow keys the followerCount
    // decrement on `recipient`, so the recipient MUST be the followed actor.
    // Resolve it from `inner.object` if present, else from the referenced follow
    // EDGE (a typed inner that carries only its own id, a bare-string activity
    // id, OR a typeless object inner — all mirror the per-user inbox's
    // findFollowByActivityId path). An inner WITHOUT an explicit "Follow" type
    // (bare-string or typeless object) is treated as a POSSIBLE Undo(Follow); if
    // it resolves no local follow edge it is left UNSCOPED, because it may be
    // an Undo(Like|Announce) by id whose actor-keyed handler must still run —
    // as a SINGLE instance dispatch, not a per-follower fan-out.
    if (
      typeIncludes(inner?.type, "Follow") ||
      inner == null ||
      inner.type == null
    ) {
      if (innerObjectId && isLocal(innerObjectId, baseUrl)) {
        return {
          scoped: true,
          target: await findLocalActorByApId(database, innerObjectId, baseUrl),
        };
      }
      const innerId = getActivityObjectId(activity);
      if (innerId) {
        const sourceActor =
          typeof activity.actor === "string" ? activity.actor : null;
        const follow = await findFollowByActivityId(
          database.getDb(),
          innerId,
          sourceActor
            ? { actorApId: sourceActor, localBaseUrl: baseUrl }
            : undefined,
        );
        if (follow && isLocal(follow.followingApId, baseUrl)) {
          return {
            scoped: true,
            target: await findLocalActorByApId(
              database,
              follow.followingApId,
              baseUrl,
            ),
          };
        }
      }
      // A typed Follow inner is object-scoped even with an unresolvable edge
      // (do NOT dispatch it against some other actor). An inner with no
      // explicit Follow type that resolved no follow edge stays unscoped — it
      // may be an Undo(Like|Announce) whose decrement the handler must apply.
      // A typed Follow whose edge is already gone is a DUPLICATE Undo, not a
      // misdirected delivery: nothing is left to undo, so it is a no-op, not
      // an undeliverable (answering 422 to an idempotent retry would be a
      // lie).
      return inner?.type === "Follow"
        ? { scoped: true, target: null, noop: true }
        : { scoped: false, target: null };
    }

    // Undo(Like|Announce|…) — actor-keyed + idempotent; instance-dispatched.
    return { scoped: false, target: null };
  }
  return { scoped: false, target: null };
}
