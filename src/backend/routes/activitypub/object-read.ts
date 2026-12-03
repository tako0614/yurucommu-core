import type { Handler } from "hono";
import { eq } from "drizzle-orm";
import { objects } from "../../../db/index.ts";
import type { Env, Variables } from "../../types.ts";
import { OBJECT_CONTEXT } from "../../lib/ap-context.ts";
import { objectApId, safeJsonParse } from "../../lib/ap-ids.ts";
import { activityJson } from "../../lib/ap-response.ts";
import { toApAttachments } from "../../lib/activitypub-helpers.ts";
import { verifyGetHttpSignature } from "../../lib/ap-verify.ts";
import { canViewerReadObjectFull } from "../../lib/post-visibility.ts";
import { logger } from "../../lib/logger.ts";

const log = logger.child({ component: "activitypub.outbox" });

export const readActivityPubObject: Handler<
  { Bindings: Env; Variables: Variables },
  "/ap/objects/:id"
> = async (c) => {
  const db = c.get("db");
  const id = c.req.param("id");
  const objApId = objectApId(c.env.APP_URL, id);

  const obj = await db.query.objects.findFirst({
    where: eq(objects.apId, objApId),
    columns: {
      apId: true,
      type: true,
      attributedTo: true,
      content: true,
      summary: true,
      attachmentsJson: true,
      inReplyTo: true,
      visibility: true,
      toJson: true,
      ccJson: true,
      audienceJson: true,
      communityApId: true,
      published: true,
      updated: true,
      endTime: true,
      likeCount: true,
      replyCount: true,
      announceCount: true,
      tagsJson: true,
    },
  });
  if (!obj) return c.json({ error: "Object not found" }, 404);

  // One gate owns every dimension: community membership, direct/followers
  // addressing (including explicit cc mentions), Story reach, and Story expiry.
  // First try anonymous access so public/unlisted Notes do not pay signature
  // verification. If that fails, bind the viewer to a valid HTTP signature and
  // run the exact same predicate again. This removes the former hand-written
  // object-route branches that had already drifted from local reads.
  if (!(await canViewerReadObjectFull(db, obj, null))) {
    const signature = await verifyGetHttpSignature(c.req.raw, db);
    const signingActor = signature.valid ? signature.signingActor : undefined;
    if (
      !signingActor ||
      !(await canViewerReadObjectFull(db, obj, signingActor))
    ) {
      log.info("ActivityPub object read denied by canonical gate", {
        event: "ap.object.read_denied",
        objApId,
        visibility: obj.visibility,
        signingActor: signingActor ?? null,
        reason: signature.valid ? "not_authorized" : signature.error,
      });
      return c.json({ error: "Object not found" }, 404);
    }
  }

  const attachments = safeJsonParse<unknown[]>(obj.attachmentsJson, []);

  // Serve the addressing exactly as it was delivered rather than synthesizing a
  // generic `[Public?, .../followers]` pair, so consumers (and any remote cache)
  // see the same `to` / `cc` / `audience` the activity actually carried. Fall
  // back to a derived `to` only when no addressing was persisted (legacy rows).
  const toAddressing = safeJsonParse<unknown[]>(obj.toJson, []);
  const ccAddressing = safeJsonParse<unknown[]>(obj.ccJson, []);
  const audienceAddressing = safeJsonParse<unknown[]>(obj.audienceJson, []);
  // Mention (and other) tags computed at post creation are persisted on the
  // object row so the served object emits the same `tag` the outbound Create
  // carried; legacy rows / tag-less posts have an empty array.
  const tagItems = safeJsonParse<unknown[]>(obj.tagsJson, []);

  const to =
    toAddressing.length > 0
      ? toAddressing
      : [
          obj.visibility === "public"
            ? "https://www.w3.org/ns/activitystreams#Public"
            : undefined,
          `${obj.attributedTo}/followers`,
        ].filter(Boolean);

  // CW (content warning): Mastodon-compatible consumers gate rendering on
  // `sensitive` + show `summary` as the warning text. A non-empty stored
  // summary means the post was published behind a content warning.
  const hasContentWarning =
    typeof obj.summary === "string" && obj.summary.length > 0;

  const objectResponse: Record<string, unknown> = {
    "@context": OBJECT_CONTEXT,
    id: obj.apId,
    type: obj.type,
    attributedTo: obj.attributedTo,
    content: obj.content,
    summary: obj.summary,
    sensitive: hasContentWarning ? true : undefined,
    inReplyTo: obj.inReplyTo,
    published: obj.published,
    updated: obj.updated ?? undefined,
    to,
    cc: ccAddressing.length > 0 ? ccAddressing : undefined,
    audience: audienceAddressing.length > 0 ? audienceAddressing : undefined,
    tag: tagItems.length > 0 ? tagItems : undefined,
    // Media is stored as an app-relative /media path; absolutize so a remote
    // fetcher resolves the attachment against this origin, not its own.
    attachment:
      attachments.length > 0
        ? toApAttachments(attachments, c.env.APP_URL)
        : undefined,
    // NOTE: we intentionally do NOT advertise `replies` / `likes`
    // sub-collection IRIs here. There is no route serving
    // `${obj.apId}/replies` or `${obj.apId}/likes`, so advertising them would
    // hand remote consumers dereferenceable-looking IRIs that 404. Re-add them
    // only alongside real visibility-gated OrderedCollection endpoints.
  };

  for (const key of Object.keys(objectResponse)) {
    if (objectResponse[key] === undefined) {
      delete objectResponse[key];
    }
  }

  return activityJson(c, objectResponse);
};
