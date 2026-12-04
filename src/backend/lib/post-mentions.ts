import { inArray } from "drizzle-orm";
import {
  activities,
  actorCache,
  actors,
  inbox as inboxTable,
  insertMany,
  runBatch,
  type D1Statement,
  type Database,
} from "../../db/index.ts";
import { activityApId, formatUsername, generateId, isLocal } from "./ap-ids.ts";
import { chunkForInClause } from "./chunk.ts";
import { extractHashtags } from "./hashtags.ts";
import { logger } from "./logger.ts";
import type { PostTag } from "./post-content-types.ts";

const log = logger.child({ component: "posts.helpers" });

export type MentionFailure = {
  mention: string;
  stage: "resolve" | "persist_activity" | "persist_inbox";
  reason: string;
};

/**
 * Result of resolving the @mentions in a post: per-mention failures, the
 * `Mention` tag array to attach to the outbound Note/Create, and the resolved
 * actor IRIs (local + remote) that must be added to `cc` and — for remote
 * actors — delivered to.
 */
export type ProcessMentionsResult = {
  failures: MentionFailure[];
  tags: PostTag[];
  /** All resolved mentioned actor IRIs (local + remote), de-duplicated. */
  mentionedActorApIds: string[];
  /** Resolved remote mentioned actor IRIs that need direct inbox delivery. */
  remoteMentionedActorApIds: string[];
};

const MENTION_REGEX = /@([a-zA-Z0-9_]+(?:@[a-zA-Z0-9.-]+)?)/g;

function extractMentions(content: string): string[] {
  const matches = Array.from(content.matchAll(MENTION_REGEX), (m) => m[1]);
  return [...new Set(matches)];
}

// ---------------------------------------------------------------------------
// Mention processing
// ---------------------------------------------------------------------------

/**
 * Extract @mentions from content, resolve them to actor AP IDs (local AND
 * remote), build the `Mention` tag array for the outbound Note/Create, create
 * notification activities for LOCAL mentioned actors, and return the resolved
 * actor IRIs so the caller can address (`cc`) and deliver (remote inbox) the
 * Create to every mentioned actor.
 *
 * Remote mentioned actors do not get a local inbox row — they are reached by
 * federated delivery, which the caller enqueues via `enqueueDeliveryToActor`.
 */

// Match a cached actor's apId HOST against a mention's `@domain`. A substring
// test (`apId.includes(domain)`) would resolve a `@user@host.com` mention to a
// hostile actor whose apId merely CONTAINS the host (e.g.
// `https://host.com.attacker.test/users/user`), misdirecting the cc + the
// federated delivery (and, for a followers-only/direct post, handing read access
// to the wrong actor via isExplicitRecipient). Compare the parsed host exactly.
function actorHostMatches(apId: string, domain: string): boolean {
  try {
    return new URL(apId).host.toLowerCase() === domain.toLowerCase();
  } catch {
    return false;
  }
}

type MentionActorRow = { apId: string; preferredUsername: string | null };

/**
 * Resolve the local (`actors`) and cached-remote (`actor_cache`) rows for the
 * mention tokens of a post. Both lookups are CHUNKED via chunkForInClause: post
 * content allows >100 distinct `@token`s within MAX_POST_CONTENT_LENGTH, and an
 * unchunked `inArray` over that list binds >100 params, exceeding Cloudflare
 * D1's 100-bound-parameter ceiling ("too many SQL variables") — a prod-only
 * failure invisible to the libsql/better-sqlite3 test driver. `remoteMentions`
 * are `user@host` tokens; only their username part is matched here (the caller
 * disambiguates the host).
 */
async function resolveMentionActorRows(
  db: Database,
  localMentions: string[],
  remoteMentions: string[],
): Promise<{
  localActors: MentionActorRow[];
  cachedActors: MentionActorRow[];
}> {
  const remoteUsernames = remoteMentions.map((m) => m.split("@")[0]);
  const [localActors, cachedActors] = await Promise.all([
    localMentions.length > 0
      ? Promise.all(
          chunkForInClause(localMentions).map((chunk) =>
            db
              .select({
                apId: actors.apId,
                preferredUsername: actors.preferredUsername,
              })
              .from(actors)
              .where(inArray(actors.preferredUsername, chunk)),
          ),
        ).then((rows) => rows.flat())
      : [],
    remoteUsernames.length > 0
      ? Promise.all(
          chunkForInClause(remoteUsernames).map((chunk) =>
            db
              .select({
                apId: actorCache.apId,
                preferredUsername: actorCache.preferredUsername,
              })
              .from(actorCache)
              .where(inArray(actorCache.preferredUsername, chunk)),
          ),
        ).then((rows) => rows.flat())
      : [],
  ]);
  return { localActors, cachedActors };
}

// Create and edit must resolve the same explicit handle to the same tag.
function partitionMentions(mentions: string[], baseUrl: string) {
  const localHost = new URL(baseUrl).host.toLowerCase();
  const localNames = new Map<string, string>();
  for (const mention of mentions) {
    const [username, host] = mention.split("@");
    if (host === undefined || host.toLowerCase() === localHost)
      localNames.set(mention, username!);
  }
  return {
    localNames,
    localMentions: [...new Set(localNames.values())],
    remoteMentions: mentions.filter((mention) => !localNames.has(mention)),
  };
}

export async function resolvePostMentions(
  db: Database,
  params: {
    content: string;
    actorApId: string;
    baseUrl: string;
  },
): Promise<ProcessMentionsResult> {
  const mentions = extractMentions(params.content);
  const mentionFailures: MentionFailure[] = [];
  const tags: PostTag[] = [];
  const mentionedActorApIds: string[] = [];
  const remoteMentionedActorApIds: string[] = [];
  const seenMentioned = new Set<string>();

  // Hashtags federate as standard AS2 `Hashtag` tags (independent of mention
  // resolution) so remote servers can index the post. `href` points at this
  // instance's tag search page (the same destination the web client links to).
  const baseHref = params.baseUrl.replace(/\/+$/, "");
  for (const tag of extractHashtags(params.content)) {
    tags.push({
      type: "Hashtag",
      href: `${baseHref}/search?search=${encodeURIComponent(`#${tag}`)}`,
      name: `#${tag}`,
    });
  }

  const result: ProcessMentionsResult = {
    failures: mentionFailures,
    tags,
    mentionedActorApIds,
    remoteMentionedActorApIds,
  };

  if (mentions.length === 0) return result;

  const { localNames, localMentions, remoteMentions } = partitionMentions(
    mentions,
    params.baseUrl,
  );

  const { localActors, cachedActors } = await resolveMentionActorRows(
    db,
    localMentions,
    remoteMentions,
  );
  const localActorMap = new Map(
    localActors.map((a) => [a.preferredUsername, a.apId]),
  );

  const remoteActorMap = new Map<string, string>();
  for (const mention of remoteMentions) {
    const [username, domain] = mention.split("@");
    const matching = cachedActors.find(
      (a) =>
        a.preferredUsername === username && actorHostMatches(a.apId, domain),
    );
    if (matching) {
      remoteActorMap.set(mention, matching.apId);
    }
  }

  for (const mention of mentions) {
    try {
      const mentionedActorApId = localNames.has(mention)
        ? localActorMap.get(localNames.get(mention)!) || null
        : remoteActorMap.get(mention) || null;

      if (!mentionedActorApId || mentionedActorApId === params.actorApId) {
        continue;
      }

      const remote = !isLocal(mentionedActorApId, params.baseUrl);

      // Every resolved mention (local + remote) gets a `Mention` tag and is
      // recorded as a recipient so the caller can address (`cc`) and — for
      // remote actors — deliver the Create to it. `name` uses the canonical
      // `@user@host` acct form so receiving servers can render/notify.
      if (!seenMentioned.has(mentionedActorApId)) {
        seenMentioned.add(mentionedActorApId);
        tags.push({
          type: "Mention",
          href: mentionedActorApId,
          name: `@${formatUsername(mentionedActorApId)}`,
        });
        mentionedActorApIds.push(mentionedActorApId);
        if (remote) remoteMentionedActorApIds.push(mentionedActorApId);
      }
    } catch (e) {
      log.error("Failed to process mention", {
        event: "posts.mention.processing_failed",
        mention,
        error: e,
      });
      mentionFailures.push({
        mention,
        stage: "resolve",
        reason: "mention_processing_failed",
      });
    }
  }

  return result;
}

/**
 * Persist the local-notification projections for an already resolved post.
 * The canonical Note, tags, Activity, and fanout intent are committed by the
 * caller first; notification failures are reported without invalidating that
 * durable federation mutation.
 */
export async function persistPostMentionProjections(
  db: Database,
  params: {
    result: ProcessMentionsResult;
    postApId: string;
    actorApId: string;
    parentAuthor: string | null;
    baseUrl: string;
    now: string;
  },
): Promise<MentionFailure[]> {
  const failures: MentionFailure[] = [];
  const remoteActors = new Set(params.result.remoteMentionedActorApIds);
  const localNotificationTargets = params.result.mentionedActorApIds.filter(
    (actorApId) =>
      actorApId !== params.parentAuthor && !remoteActors.has(actorApId),
  );

  const activitiesToCreate = localNotificationTargets.map((actorApId) => {
    const mentionActivityId = activityApId(params.baseUrl, generateId());
    return {
      activity: {
        apId: mentionActivityId,
        type: "Create",
        actorApId: params.actorApId,
        objectApId: params.postApId,
        rawJson: JSON.stringify({
          "@context": "https://www.w3.org/ns/activitystreams",
          id: mentionActivityId,
          type: "Create",
          actor: params.actorApId,
          object: params.postApId,
        }),
        createdAt: params.now,
      },
      inbox: {
        actorApId,
        activityApId: mentionActivityId,
        read: 0,
        createdAt: params.now,
      },
    };
  });

  if (activitiesToCreate.length > 0) {
    // A mention notification is one invariant: its activity and inbox edge
    // either both exist or neither does. Build D1-safe chunked INSERT
    // statements, then commit each bounded page as one atomic batch. This
    // avoids both the 100-bind ceiling and the old activity-without-inbox
    // partial state when the second independent INSERT failed.
    const MENTION_NOTIFICATION_PAGE_SIZE = 200;
    try {
      for (
        let offset = 0;
        offset < activitiesToCreate.length;
        offset += MENTION_NOTIFICATION_PAGE_SIZE
      ) {
        const page = activitiesToCreate.slice(
          offset,
          offset + MENTION_NOTIFICATION_PAGE_SIZE,
        );
        const statements = [
          ...insertMany(
            db,
            activities,
            page.map((entry) => entry.activity),
          ),
          ...insertMany(
            db,
            inboxTable,
            page.map((entry) => entry.inbox),
          ),
        ];
        await runBatch(db, statements as [D1Statement, ...D1Statement[]]);
      }
    } catch (e) {
      log.error("Failed to atomically persist mention notifications", {
        event: "posts.mention.notification_persist_failed",
        error: e,
      });
      failures.push(
        {
          mention: "__batch__",
          stage: "persist_activity",
          reason: "mention_activity_persist_failed",
        },
        {
          mention: "__batch__",
          stage: "persist_inbox",
          reason: "mention_inbox_persist_failed",
        },
      );
    }
  }

  return failures;
}

/**
 * Derive the AS2 `tag` array (Hashtag + Mention) for a post's content WITHOUT
 * any notification / activity side effects. The EDIT path uses this so an
 * edited post's served object + Update(Note) carry the SAME tags a fresh post
 * would — re-running notification projection on every edit would re-notify
 * every mention. Mirrors resolvePostMentions' tag-building.
 */
export async function deriveContentTags(
  db: Database,
  content: string,
  baseUrl: string,
  actorApId: string,
): Promise<PostTag[]> {
  const tags: PostTag[] = [];

  const baseHref = baseUrl.replace(/\/+$/, "");
  for (const tag of extractHashtags(content)) {
    tags.push({
      type: "Hashtag",
      href: `${baseHref}/search?search=${encodeURIComponent(`#${tag}`)}`,
      name: `#${tag}`,
    });
  }

  const mentions = extractMentions(content);
  if (mentions.length === 0) return tags;

  const { localNames, localMentions, remoteMentions } = partitionMentions(
    mentions,
    baseUrl,
  );

  const { localActors, cachedActors } = await resolveMentionActorRows(
    db,
    localMentions,
    remoteMentions,
  );
  const localActorMap = new Map(
    localActors.map((a) => [a.preferredUsername, a.apId]),
  );
  const remoteActorMap = new Map<string, string>();
  for (const mention of remoteMentions) {
    const [username, domain] = mention.split("@");
    const matching = cachedActors.find(
      (a) =>
        a.preferredUsername === username && actorHostMatches(a.apId, domain),
    );
    if (matching) remoteActorMap.set(mention, matching.apId);
  }

  const seen = new Set<string>();
  for (const mention of mentions) {
    const apId = localNames.has(mention)
      ? localActorMap.get(localNames.get(mention)!) || null
      : remoteActorMap.get(mention) || null;
    if (!apId || apId === actorApId || seen.has(apId)) continue;
    seen.add(apId);
    tags.push({
      type: "Mention",
      href: apId,
      name: `@${formatUsername(apId)}`,
    });
  }
  return tags;
}
