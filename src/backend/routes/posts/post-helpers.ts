/**
 * Post route helper functions
 *
 * Extracted from base.ts to reduce file size. Contains:
 * - validateCreatePostBody: full validation for POST / body
 * - validateEditFields: content/summary validation for PATCH
 */

import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENTS_JSON_LENGTH,
  MAX_POST_CONTENT_LENGTH,
  MAX_POST_SUMMARY_LENGTH,
} from "./transformers.ts";
import {
  type CreatePostBody,
  isRecord,
  parseJsonObject,
  type PostAttachment,
  validateOptionalString,
} from "./queries.ts";

export {
  checkCommunityPostPermission,
  type CommunityCheckResult,
  type CommunityTarget,
} from "../../lib/community-post-permission.ts";

export { preparePostInsertStatements } from "../../lib/post-insert.ts";

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

export type CreatePostValidationResult =
  | {
      ok: true;
      body: CreatePostBody;
      content: string;
      summary: string | undefined;
    }
  | { ok: false; error: string; code?: string };

/**
 * Parse and validate the raw request body for creating a post.
 * Returns a discriminated union: ok with parsed body, or error details.
 */
export async function validateCreatePostBody(c: {
  req: { json: () => Promise<unknown> };
}): Promise<CreatePostValidationResult> {
  const rawBody = await parseJsonObject(c);
  if (!rawBody) {
    return { ok: false, error: "Invalid request body", code: "BAD_REQUEST" };
  }

  if (typeof rawBody.content !== "string") {
    return {
      ok: false,
      error: "content must be a string",
      code: "BAD_REQUEST",
    };
  }

  for (const field of [
    "summary",
    "visibility",
    "in_reply_to",
    "community_ap_id",
  ] as const) {
    const err = validateOptionalString(rawBody, field);
    if (err) return { ok: false, error: err, code: "BAD_REQUEST" };
  }

  if (
    rawBody.attachments !== undefined &&
    !Array.isArray(rawBody.attachments)
  ) {
    return {
      ok: false,
      error: "attachments must be an array",
      code: "BAD_REQUEST",
    };
  }
  if (
    Array.isArray(rawBody.attachments) &&
    rawBody.attachments.some((a) => !isRecord(a))
  ) {
    return {
      ok: false,
      error: "attachments must be objects",
      code: "BAD_REQUEST",
    };
  }
  // Bound the attachments payload (count + serialized size). content/summary are
  // length-capped above; without this an attachments blob could carry up to the
  // global 1 MiB body cap into the stored row and every federated delivery.
  if (Array.isArray(rawBody.attachments)) {
    if (rawBody.attachments.length > MAX_ATTACHMENTS) {
      return {
        ok: false,
        error: `Too many attachments (max ${MAX_ATTACHMENTS})`,
        code: "BAD_REQUEST",
      };
    }
    if (
      JSON.stringify(rawBody.attachments).length > MAX_ATTACHMENTS_JSON_LENGTH
    ) {
      return {
        ok: false,
        error: "attachments payload too large",
        code: "BAD_REQUEST",
      };
    }
  }

  const body: CreatePostBody = {
    content: rawBody.content,
    summary: typeof rawBody.summary === "string" ? rawBody.summary : undefined,
    attachments: Array.isArray(rawBody.attachments)
      ? (rawBody.attachments as PostAttachment[])
      : undefined,
    in_reply_to:
      typeof rawBody.in_reply_to === "string" ? rawBody.in_reply_to : undefined,
    visibility:
      typeof rawBody.visibility === "string" ? rawBody.visibility : undefined,
    community_ap_id:
      typeof rawBody.community_ap_id === "string"
        ? rawBody.community_ap_id
        : undefined,
  };

  const content = body.content.trim();
  const summary = body.summary?.trim();

  if (!content) {
    return { ok: false, error: "Content required" };
  }
  if (content.length > MAX_POST_CONTENT_LENGTH) {
    return {
      ok: false,
      error: `Content too long (max ${MAX_POST_CONTENT_LENGTH} chars)`,
    };
  }
  if (summary && summary.length > MAX_POST_SUMMARY_LENGTH) {
    return {
      ok: false,
      error: `Summary too long (max ${MAX_POST_SUMMARY_LENGTH} chars)`,
    };
  }

  return { ok: true, body, content, summary };
}

// ---------------------------------------------------------------------------
// Edit validation
// ---------------------------------------------------------------------------

export type EditFieldsResult =
  | {
      ok: true;
      rawBody: Record<string, unknown>;
      body: { content?: string; summary?: string };
    }
  | { ok: false; error: string; code?: string };

/**
 * Parse and validate the request body for PATCH (edit post).
 * Returns a discriminated union with the parsed body or error details.
 */
export async function validateEditBody(c: {
  req: { json: () => Promise<unknown> };
}): Promise<EditFieldsResult> {
  const rawBody = await parseJsonObject(c);
  if (!rawBody) {
    return { ok: false, error: "Invalid request body", code: "BAD_REQUEST" };
  }

  for (const field of ["content", "summary"] as const) {
    const err = validateOptionalString(rawBody, field);
    if (err) return { ok: false, error: err, code: "BAD_REQUEST" };
  }

  const body: { content?: string; summary?: string } = {
    content: typeof rawBody.content === "string" ? rawBody.content : undefined,
    summary: typeof rawBody.summary === "string" ? rawBody.summary : undefined,
  };

  return { ok: true, rawBody, body };
}

type EditValidation =
  { ok: true; trimmed?: string } | { ok: false; error: string };

function validateTrimmedEdit(
  value: string | undefined,
  label: string,
  maxLength: number,
  allowEmpty: boolean,
): EditValidation {
  if (value === undefined) return { ok: true };
  const trimmed = value.trim();
  if (!allowEmpty && trimmed.length === 0) {
    return { ok: false, error: `${label} cannot be empty` };
  }
  if (trimmed.length > maxLength) {
    return {
      ok: false,
      error: `${label} too long (max ${maxLength} chars)`,
    };
  }
  return { ok: true, trimmed };
}

/** Validate trimmed content length for editing. */
export function validateContentEdit(
  content: string | undefined,
): EditValidation {
  return validateTrimmedEdit(
    content,
    "Content",
    MAX_POST_CONTENT_LENGTH,
    false,
  );
}

/** Validate trimmed summary length for editing. */
export function validateSummaryEdit(
  summary: string | undefined,
): EditValidation {
  return validateTrimmedEdit(summary, "Summary", MAX_POST_SUMMARY_LENGTH, true);
}
