import { and, eq, isNull, or, sql } from "drizzle-orm";
import {
  actors,
  communities,
  communityMembers,
  type Database,
  mediaUploads,
  objects,
} from "../../db/index.ts";
import { canViewerReadObject } from "./community-visibility.ts";
import { canViewerReadObjectFull } from "./post-visibility.ts";

type MediaAuthResult = { allowed: boolean; reason?: string; isPublic: boolean };
const DENY_AUTH_REQUIRED: MediaAuthResult = {
  allowed: false,
  reason: "Authentication required",
  isPublic: false,
};
const DENY_NOT_AUTHORIZED: MediaAuthResult = {
  allowed: false,
  reason: "Not authorized",
  isPublic: false,
};
const ALLOW_PUBLIC: MediaAuthResult = { allowed: true, isPublic: true };
const ALLOW_PRIVATE: MediaAuthResult = { allowed: true, isPublic: false };

type ReferencingObject = {
  apId: string;
  type: string;
  attributedTo: string;
  visibility: string;
  toJson: string;
  ccJson: string;
  audienceJson: string;
  communityApId: string | null;
  endTime: string | null;
};

// Locate the object that attached this media using ONLY indexed lookups.
//
// Media is uploaded by an actor (media_uploads.uploader_ap_id, indexed) and
// then attached to that actor's own object. The referencing object is found by
// scanning that uploader's objects (objects.attributed_to, indexed) and
// substring-matching the media reference in application code — instead of a
// leading-wildcard LIKE over the full objects table, which is unindexable and
// scans every row on every GET /media/:id.
//
// `r2Key` is the unique, indexed media identity (media_uploads_r2_key_idx); the
// uploaderApId comes from that record. The author-scoped object set is small and
// served by objects_attributed_to_idx.
function attachmentMatches(
  attachmentsJson: string,
  mediaUrl: string,
  r2Key: string,
): boolean {
  // Same substring semantics as the previous LIKE("%...%") match, evaluated in
  // app code over the candidate (already indexed-narrowed) rows.
  return attachmentsJson.includes(mediaUrl) || attachmentsJson.includes(r2Key);
}

async function findReferencingObject(
  db: Database,
  uploaderApId: string,
  mediaUrl: string,
  r2Key: string,
): Promise<ReferencingObject | null> {
  // Push the substring match into SQL (LIKE) instead of materializing EVERY
  // object the uploader has ever authored and substring-matching each in app
  // code. A prolific uploader has thousands of objects, almost none of which
  // reference this media; the old `eq(attributedTo).all()` loaded all of their
  // attachmentsJson per media request. The LIKE narrows to the (usually 0-1)
  // rows that actually contain the URL/key, gated by the indexed attributedTo.
  // Substring-match in SQL via `instr()` (not `LIKE '%needle%'`), gated by the
  // indexed attributed_to. `attachmentMatches` re-checks every survivor EXACTLY,
  // so this only needs to narrow. Why instr() and not LIKE: a `%<64-char r2 key>%`
  // LIKE pattern trips D1's "LIKE or GLOB pattern too complex" limit
  // (SQLITE_ERROR 7500), which 500'd EVERY media fetch since the SQL-match
  // optimization landed (~commit d9f0823f). instr() is a plain literal substring
  // search — no wildcards, no escaping, no pattern-complexity limit.
  const candidates = await db
    .select({
      apId: objects.apId,
      type: objects.type,
      attributedTo: objects.attributedTo,
      visibility: objects.visibility,
      toJson: objects.toJson,
      ccJson: objects.ccJson,
      audienceJson: objects.audienceJson,
      communityApId: objects.communityApId,
      endTime: objects.endTime,
      attachmentsJson: objects.attachmentsJson,
    })
    .from(objects)
    .where(
      and(
        eq(objects.attributedTo, uploaderApId),
        or(
          sql`instr(${objects.attachmentsJson}, ${mediaUrl}) > 0`,
          sql`instr(${objects.attachmentsJson}, ${r2Key}) > 0`,
        ),
      ),
    )
    .all();

  for (const row of candidates) {
    if (attachmentMatches(row.attachmentsJson, mediaUrl, r2Key)) {
      return {
        apId: row.apId,
        type: row.type,
        attributedTo: row.attributedTo,
        visibility: row.visibility,
        toJson: row.toJson,
        ccJson: row.ccJson,
        audienceJson: row.audienceJson,
        communityApId: row.communityApId,
        endTime: row.endTime,
      };
    }
  }
  return null;
}

// Check if user can access media based on associated object visibility
export async function checkMediaAuthorization(
  db: Database,
  mediaUrl: string,
  currentActorApId: string | null,
  r2Key: string,
): Promise<MediaAuthResult> {
  // Resolve media identity by its unique, indexed r2Key (media_uploads_r2_key_idx).
  const uploadRecord = await db
    .select({ uploaderApId: mediaUploads.uploaderApId })
    .from(mediaUploads)
    .where(eq(mediaUploads.r2Key, r2Key))
    .get();

  // Profile media (an actor's icon / header) is not attached to any object, yet
  // it is part of the public actor document served to anyone — including
  // unauthenticated federation peers fetching /ap/users/:name. So media that the
  // uploader references as their own avatar/header is world-readable. Scoped to
  // the uploader's own indexed actor row (you can only set your own profile).
  //
  // Checked BEFORE findReferencingObject: an avatar/header is the hot public
  // path (every federation peer rendering the actor) and references no object,
  // so resolving it here short-circuits the object scan entirely.
  if (uploadRecord) {
    const profileRef = await db
      .select({ apId: actors.apId })
      .from(actors)
      .where(
        and(
          eq(actors.apId, uploadRecord.uploaderApId),
          or(eq(actors.iconUrl, mediaUrl), eq(actors.headerUrl, mediaUrl)),
        ),
      )
      .get();
    if (profileRef) return ALLOW_PUBLIC;

    // Community icon set via a local /media upload. Unlike an actor avatar it is
    // stored on the `communities` table (not an actors row) and is attached to
    // no object, so without this branch it falls through to the uploader-only
    // `!obj` deny below — every community avatar would 401/403 for federation
    // peers and non-uploader members (broken image), even though the Group actor
    // document at /ap/groups/:name publishes a PUBLIC community's icon to anyone.
    // A PUBLIC community's icon is world-readable; a PRIVATE community's stays
    // members-only (mirrors the Group-doc / community-post gates).
    const communityRef = await db
      .select({
        visibility: communities.visibility,
        apId: communities.apId,
        createdBy: communities.createdBy,
      })
      .from(communities)
      .where(
        and(eq(communities.iconUrl, mediaUrl), isNull(communities.deletedAt)),
      )
      .get();
    // Bind the icon reference to the blob's uploader, the same way the actor
    // avatar branch is scoped to the uploader's own actor row. An iconUrl is an
    // attacker-controllable cosmetic string: any user can point THEIR public
    // community's icon at a victim's PRIVATE blob. Without this binding that
    // alone would serve the victim's private media as world-readable (cross-user
    // media IDOR). Only honor the icon branch when the uploader controls this
    // community (its creator or a current member, the analog of "you can only
    // set your own profile"); otherwise the reference proves nothing and we fall
    // through to the real per-attachment / uploader-only gates below.
    if (communityRef) {
      const uploaderControlsCommunity =
        communityRef.createdBy === uploadRecord.uploaderApId ||
        !!(await db
          .select({ actorApId: communityMembers.actorApId })
          .from(communityMembers)
          .where(
            and(
              eq(communityMembers.communityApId, communityRef.apId),
              eq(communityMembers.actorApId, uploadRecord.uploaderApId),
            ),
          )
          .get());
      if (uploaderControlsCommunity) {
        if (communityRef.visibility === "public") return ALLOW_PUBLIC;
        const allowed = await canViewerReadObject(
          db,
          { communityApId: communityRef.apId },
          currentActorApId,
        );
        if (allowed) return ALLOW_PRIVATE;
        return currentActorApId ? DENY_NOT_AUTHORIZED : DENY_AUTH_REQUIRED;
      }
    }
  }

  const obj = uploadRecord
    ? await findReferencingObject(
        db,
        uploadRecord.uploaderApId,
        mediaUrl,
        r2Key,
      )
    : null;

  // Unattached media (no upload record, or no referencing object found): only
  // the uploader may access. Authorize against the indexed media_uploads row.
  if (!obj) {
    if (!currentActorApId) return DENY_AUTH_REQUIRED;

    const isUploader = !!(
      uploadRecord && uploadRecord.uploaderApId === currentActorApId
    );
    return isUploader
      ? ALLOW_PRIVATE
      : {
          allowed: false,
          reason: "Not authorized to access this media",
          isPublic: false,
        };
  }

  // Author can always access their own media (even after leaving a community).
  if (currentActorApId && obj.attributedTo === currentActorApId) {
    return ALLOW_PRIVATE;
  }

  // Delegate object reach to the same gate used by post detail, replies,
  // interactions and ActivityPub object reads. This includes community scope,
  // Story expiry, accepted follows, visible to/cc recipients, and private
  // bto/bcc recipient projections. Keeping one authority prevents the post body
  // and its attachment from disagreeing about who may read them.
  if (!(await canViewerReadObjectFull(db, obj, currentActorApId))) {
    return currentActorApId ? DENY_NOT_AUTHORIZED : DENY_AUTH_REQUIRED;
  }

  // Only ordinary world-readable objects may use shared/public caching.
  // Community content and Stories remain non-cacheable even when the
  // canonical gate admits the current viewer.
  if (
    !obj.communityApId &&
    obj.type !== "Story" &&
    (obj.visibility === "public" || obj.visibility === "unlisted")
  ) {
    return ALLOW_PUBLIC;
  }
  return ALLOW_PRIVATE;
}
