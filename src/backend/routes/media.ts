import { type Context, Hono } from "hono";
import { and, eq } from "drizzle-orm";
import type { Env, Variables } from "../types.ts";
import type { D1Statement } from "../../db/index.ts";
import {
  mediaUploads,
  mediaUploadAttempts,
  mediaUploadLifetimes,
  runBatch,
} from "../../db/index.ts";
import { generateId } from "../lib/ap-ids.ts";
import { ifNoneMatchIsFresh } from "../lib/conditional-request.ts";
import { checkMediaAuthorization } from "../lib/media-read-access.ts";
import { stripImageMetadata } from "../lib/strip-image-metadata.ts";
import { logger } from "../lib/logger.ts";
import {
  cleanupFailedMediaUpload,
  guardActorWrites,
} from "../lib/account-deletion-admission.ts";
import type { MediaUploadAttempt } from "../lib/media-upload-lifecycle.ts";
import { STAGED_MEDIA_RETENTION_MS } from "../lib/staged-media-retention.ts";
import {
  ALLOWED_TYPES,
  getExtensionFromMimeType,
  isValidMediaFilename,
  MAGIC_BYTES_HEADER_LEN,
  validateMagicBytes,
} from "../lib/media-formats.ts";
import {
  maxImageFileSize as MAX_IMAGE_SIZE,
  maxVideoFileSize as MAX_VIDEO_SIZE,
} from "../../../packages/api/src/types/media-upload-limits.ts";

const log = logger.child({ component: "media" });

const media = new Hono<{ Bindings: Env; Variables: Variables }>();
type MediaContext = Context<{ Bindings: Env; Variables: Variables }>;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

// Cache durations for served media
const CACHE_MAX_AGE_IMAGE = 31536000; // 1 year for immutable content
const CACHE_MAX_AGE_VIDEO = 604800; // 1 week for videos

// Upload media file to R2
media.post("/upload", async (c) => {
  try {
    const actor = c.get("actor");
    if (!actor) return c.json({ error: "Unauthorized" }, 401);

    // Parse multipart in its own try so a non-multipart / malformed body is a
    // 400, not a 500 from the outer catch.
    let formData: FormData;
    try {
      formData = await c.req.formData();
    } catch {
      return c.json({ error: "Invalid multipart form data" }, 400);
    }
    const file = formData.get("file") as File;
    if (!file) return c.json({ error: "No file provided" }, 400);

    const contentType = file.type;
    if (!ALLOWED_TYPES.includes(contentType)) {
      return c.json(
        { error: "Invalid file type", allowed: ALLOWED_TYPES },
        400,
      );
    }

    const isVideo = contentType.startsWith("video/");
    const maxSize = isVideo ? MAX_VIDEO_SIZE : MAX_IMAGE_SIZE;
    if (file.size > maxSize) {
      const maxMB = maxSize / 1024 / 1024;
      return c.json(
        {
          error: `File too large. Maximum size is ${maxMB}MB for ${
            isVideo ? "videos" : "images"
          }`,
        },
        413,
      );
    }

    // Read only the leading header bytes for magic-byte validation instead of
    // buffering the entire file into Worker memory. This avoids the ~2x
    // (formData + arrayBuffer) memory blow-up that risked OOM on large uploads.
    const headerBuffer = await file
      .slice(0, MAGIC_BYTES_HEADER_LEN)
      .arrayBuffer();

    // Validate actual content against declared MIME type via magic bytes
    if (!validateMagicBytes(headerBuffer, contentType)) {
      return c.json(
        {
          error: "File content does not match declared type",
          hint: "The file appears to be a different format than specified",
        },
        400,
      );
    }

    const id = generateId();
    const ext = getExtensionFromMimeType(contentType);
    // Defense in depth: reject if MIME type is somehow not in extension map
    if (!ext) return c.json({ error: "Unsupported file type" }, 400);

    const filename = `${id}.${ext}`;
    const r2Key = `uploads/${filename}`;

    const media = c.env.MEDIA;
    if (!media) {
      return c.json({ error: "Object storage unavailable" }, 503);
    }
    // Images: buffer the (size-capped, <=20MB) bytes and STRIP privacy metadata
    // (EXIF GPS / timestamp / camera serial, IPTC, XMP) before storing — these
    // are served verbatim under a 1-year public cache, so an unstripped geotag
    // would leak the poster's location. Pixels are untouched (byte-surgery, no
    // re-encode). Videos stay STREAMED: metadata stripping there needs a
    // transcode pipeline, and buffering a 40MB video would pressure the Worker
    // memory budget.
    let uploadBody: File | ArrayBuffer;
    if (isVideo) {
      // The Blob is handed over whole rather than as a bare stream: an
      // ObjectStore adapter reads `File.size` from it, so the portable
      // `edge.objects` lane can declare the length while streaming instead of
      // buffering the whole video in the Worker to discover it.
      uploadBody = file;
    } else {
      const original = new Uint8Array(await file.arrayBuffer());
      const cleaned = stripImageMetadata(original, contentType);
      // Hand R2 a tightly-sized ArrayBuffer (the strip may return a view over a
      // larger backing buffer, or the original `file` buffer on pass-through).
      const cleanedBuffer = cleaned.buffer.slice(
        cleaned.byteOffset,
        cleaned.byteOffset + cleaned.byteLength,
      ) as ArrayBuffer;
      uploadBody = cleanedBuffer;
    }

    // Persist the immutable key before any external write. A lost writer's
    // putting row cannot be expired: storage has no fence against a late put.
    const db = guardActorWrites(c.get("db"), actor);
    const attempt: MediaUploadAttempt = {
      id,
      r2Key,
      uploaderApId: actor.ap_id,
      publicKeyPem: actor.public_key_pem,
      phase: "putting",
      createdAt: new Date().toISOString(),
    };
    await db.insert(mediaUploadAttempts).values(attempt);
    const identity = and(
      eq(mediaUploadAttempts.id, id),
      eq(mediaUploadAttempts.r2Key, r2Key),
      eq(mediaUploadAttempts.uploaderApId, actor.ap_id),
      eq(mediaUploadAttempts.publicKeyPem, actor.public_key_pem),
    );
    let expiresAt: string;
    try {
      await media.put(r2Key, uploadBody, { contentType });
      const settledAt = Date.now();
      expiresAt = new Date(settledAt + STAGED_MEDIA_RETENTION_MS).toISOString();
      // The put settled. Adopt metadata and discard the attempt together, with
      // a fresh incarnation/reservation assertion in this atomic write batch.
      await runBatch(db, [
        db
          .update(mediaUploadAttempts)
          .set({ phase: "cleanup" })
          .where(
            and(identity, eq(mediaUploadAttempts.phase, "putting")),
          ) as D1Statement,
        db.insert(mediaUploads).values({
          id,
          r2Key,
          uploaderApId: actor.ap_id,
          contentType,
          size: file.size,
        }) as D1Statement,
        db.insert(mediaUploadLifetimes).values({
          r2Key,
          uploadId: id,
          uploaderApId: actor.ap_id,
          publicKeyPem: actor.public_key_pem,
          state: "staged",
          createdAt: new Date(settledAt).toISOString(),
          expiresAt,
        }) as D1Statement,
        db
          .delete(mediaUploadAttempts)
          .where(
            and(identity, eq(mediaUploadAttempts.phase, "cleanup")),
          ) as D1Statement,
      ]);
    } catch (uploadError) {
      // A rejected put may still have written bytes. The narrow cleanup path
      // remains legal after reservation, but never erases an unresolved key.
      await cleanupFailedMediaUpload(c, attempt);
      throw uploadError;
    }

    const url = `/media/${filename}`;

    return c.json({
      url,
      r2_key: r2Key,
      content_type: contentType,
      id,
      expires_at: expiresAt,
    });
  } catch (error) {
    // Log error internally but don't expose details to client
    log.error("Media upload failed", {
      event: "media.upload.failed",
      reason: errorMessage(error),
      error,
    });
    return c.json({ error: "Upload failed" }, 500);
  }
});

async function serveMediaByR2Key(c: MediaContext, r2Key: string) {
  try {
    if (!r2Key.startsWith("uploads/")) return c.notFound();
    const filename = r2Key.slice("uploads/".length);
    if (!filename || !isValidMediaFilename(filename)) return c.notFound();

    const mediaUrl = `/media/${filename}`;

    // Defense in depth: ensure resolved path stays within uploads/
    if (!r2Key.startsWith("uploads/") || r2Key.includes("..")) {
      return c.notFound();
    }

    const actor = c.get("actor");
    const db = c.get("db");
    const authResult = await checkMediaAuthorization(
      db,
      mediaUrl,
      actor?.ap_id || null,
      r2Key,
    );
    if (!authResult.allowed) {
      // Never cache an authorization denial: media URLs are content-addressed
      // and long-lived, but who may read one changes over time (a follow is
      // accepted, a profile sets the image as its public avatar). A cached 403
      // on the immutable URL would otherwise mask the later-granted access.
      c.header("Cache-Control", "no-store");
      return c.json({ error: authResult.reason || "Forbidden" }, 403);
    }

    const media = c.env.MEDIA;
    if (!media) {
      return c.json({ error: "Object storage unavailable" }, 503);
    }
    const object = await media.get(r2Key);
    if (!object) return c.notFound();

    const contentType = object.contentType || "application/octet-stream";
    const maxAge = contentType.startsWith("video/")
      ? CACHE_MAX_AGE_VIDEO
      : CACHE_MAX_AGE_IMAGE;
    // `private` alone still permits a browser to reuse the same URL after a
    // viewer/session change, bypassing the origin authorization gate. Keep
    // restricted bytes out of both browser and shared caches. This policy is
    // also sent on bodyless and conditional responses below.
    const cacheControl = authResult.isPublic
      ? `public, max-age=${maxAge}`
      : "private, no-store";
    // The HEADER form, not `object.etag`. An `ETag` field value is an
    // entity-tag and an entity-tag's opaque-tag is always quoted (RFC 9110
    // §8.8.3); the port's `etag` is the backend's verbatim spelling, which on
    // the portable lane is a BARE hex digest. Serving that produced a field no
    // cache could match and no client could echo back — media was effectively
    // uncacheable on self-host. `httpEtag` is the quoted form on every lane.
    const etag = object.httpEtag;

    // §13.1.2 evaluates `If-None-Match` with the WEAK comparison function, so
    // `W/"x"` from the client matches the `"x"` we sent; only the opaque-tags
    // are compared. The validator on both sides of that comparison is the one
    // we emitted, which is why it reads `httpEtag` and not `etag`. Reached only
    // after the authorization gate above: `*` matches any representation that
    // exists, so answering 304 earlier would disclose that a private object is
    // there.
    if (etag && ifNoneMatchIsFresh(c.req.header("If-None-Match"), etag)) {
      // The port has no `head`, so the bytes were already fetched; a 304 must
      // not carry them (§15.4.5), and dropping the stream unread would leak it.
      await object.body?.cancel().catch(() => undefined);
      // §15.4.5 also asks a 304 to carry the header fields a 200 would have
      // sent that guide cache behaviour — here, the validator and the policy.
      return c.body(null, 304, {
        "Cache-Control": cacheControl,
        ETag: etag,
      });
    }

    if (!object.body) {
      return c.body(null, 200, {
        "Content-Type": contentType,
        "Cache-Control": cacheControl,
        ...(etag ? { ETag: etag } : {}),
      });
    }
    return c.body(object.body, 200, {
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
      ...(etag ? { ETag: etag } : {}),
    });
  } catch (error) {
    log.error("Media fetch failed", {
      event: "media.fetch.failed",
      reason: errorMessage(error),
      error,
    });
    return c.json({ error: "Failed to fetch media" }, 500);
  }
}

// Serve media files from R2 with cache headers.
media.get("/:id", async (c) => {
  const id = c.req.param("id");
  return serveMediaByR2Key(c, `uploads/${id}`);
});

export default media;
