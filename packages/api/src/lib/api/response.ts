import { throwIfResponseAborted } from "../fetch-with-timeout.ts";

/** A successful HTTP response did not contain the required SDK read contract. */
export class InvalidApiResponseError extends Error {
  constructor(public readonly field: string) {
    super(`Invalid API response: ${field}`);
    this.name = "InvalidApiResponseError";
  }
}

export function responseObject(
  value: unknown,
  field = "body",
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidApiResponseError(field);
  }
  return value as Record<string, unknown>;
}

export async function readResponseJson(
  res: Response,
): Promise<Record<string, unknown>> {
  const value = await parseResponseJson(res, () => {
    throw new InvalidApiResponseError("JSON body");
  });
  return responseObject(value);
}

/** Separate body I/O from JSON decoding so stream failures never become parse fallbacks. */
export async function parseResponseJson(
  res: Response,
  malformed: () => unknown,
): Promise<unknown> {
  let body: string;
  try {
    body = await res.text();
  } catch (error) {
    throwIfResponseAborted(res);
    throw error;
  }
  throwIfResponseAborted(res);
  try {
    return JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return malformed();
    throw error;
  }
}

/**
 * Custom error class for API responses that includes the HTTP status code.
 */
export class ApiError extends Error {
  public readonly code: string | null;
  public readonly retryAfterSeconds: number | null;

  constructor(
    public readonly status: number,
    message: string,
    details: {
      readonly code?: string | null;
      readonly retryAfterSeconds?: number | null;
    } = {},
  ) {
    // `message` is the human-facing server error (or a caller fallback); the
    // HTTP status lives on `.status`. Keep `.message` clean — many UI surfaces
    // render `err.message` verbatim in an error box, and a "<status>: " prefix
    // reads as technical noise (e.g. "422: Add this account as an alias…").
    super(message);
    this.name = "ApiError";
    this.code = details.code ?? null;
    this.retryAfterSeconds = details.retryAfterSeconds ?? null;
  }
}

interface ApiErrorDetails {
  readonly message: string;
  readonly code: string | null;
  readonly retryAfterSeconds: number | null;
}

function parseRetryAfterSeconds(
  bodyValue: unknown,
  headerValue: string | null,
): number | null {
  const bodySeconds =
    typeof bodyValue === "number" && Number.isFinite(bodyValue) && bodyValue > 0
      ? Math.ceil(bodyValue)
      : null;
  if (bodySeconds !== null) return bodySeconds;
  if (!headerValue) return null;
  const numeric = Number(headerValue);
  if (Number.isFinite(numeric) && numeric > 0) return Math.ceil(numeric);
  const dateMs = Date.parse(headerValue);
  if (!Number.isFinite(dateMs) || dateMs <= Date.now()) return null;
  return Math.ceil((dateMs - Date.now()) / 1000);
}

async function extractApiErrorDetails(
  res: Response,
  fallback: string,
): Promise<ApiErrorDetails> {
  const malformed = Symbol("malformed JSON");
  const value = await parseResponseJson(res, () => malformed);
  if (value === malformed) {
    return {
      message: res.statusText || fallback,
      code: null,
      retryAfterSeconds: parseRetryAfterSeconds(
        null,
        res.headers.get("retry-after"),
      ),
    };
  }
  const data = (value && typeof value === "object" ? value : {}) as {
    error?: unknown;
    code?: unknown;
    retry_after?: unknown;
  };
  const err = data.error;
  const nestedMessage =
    err && typeof err === "object" && "message" in err
      ? err.message
      : undefined;
  const message =
    typeof err === "string"
      ? err
      : typeof nestedMessage === "string"
        ? nestedMessage
        : undefined;
  const code =
    typeof data.code === "string" && data.code.trim().length > 0
      ? data.code.trim().slice(0, 100)
      : null;
  return {
    message: message || fallback,
    code,
    retryAfterSeconds: parseRetryAfterSeconds(
      data.retry_after,
      res.headers.get("retry-after"),
    ),
  };
}

/**
 * Read an error message from a failed API response. Attempts to parse JSON
 * with an `error` field; falls back to `statusText`.
 */
export async function extractErrorMessage(
  res: Response,
  fallback: string,
): Promise<string> {
  return (await extractApiErrorDetails(res, fallback)).message;
}

/**
 * Assert that a response is OK. Throws an `ApiError` with the status code
 * and a message extracted from the response body when it is not.
 */
export async function assertOk(res: Response, fallback: string): Promise<void> {
  if (!res.ok) {
    const details = await extractApiErrorDetails(res, fallback);
    throw new ApiError(res.status, details.message, details);
  }
}

export function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new InvalidApiResponseError(field);
  return value;
}

function identity(value: unknown, field: string): void {
  if (!requiredString(value, field).trim())
    throw new InvalidApiResponseError(field);
}

export function requiredCount(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new InvalidApiResponseError(field);
  }
  return value;
}

export function optionalBoolean(
  data: Record<string, unknown>,
  field: string,
): boolean {
  if (data[field] === undefined) return false;
  if (typeof data[field] !== "boolean")
    throw new InvalidApiResponseError(field);
  return data[field];
}

export function optionalString(
  data: Record<string, unknown>,
  field: string,
): string | null {
  const value = data[field];
  if (value === undefined || value === null) return null;
  return requiredString(value, field);
}

/** Validate primary collections and the minimum fields consumed by readers. */
export function requiredArray<T>(
  data: Record<string, unknown>,
  field: string,
  validate: (value: unknown) => void,
): T[] {
  const value = data[field];
  if (!Array.isArray(value)) throw new InvalidApiResponseError(field);
  for (const item of value) validate(item);
  return value as T[];
}

export function validateActor(value: unknown): void {
  const actor = responseObject(value, "actor");
  identity(actor.ap_id, "actor.ap_id");
  if (actor.username !== undefined)
    requiredString(actor.username, "actor.username");
  for (const key of ["preferred_username", "name", "icon_url"])
    optionalString(actor, key);
  if (
    actor.outgoing_follow_status !== undefined &&
    actor.outgoing_follow_status !== "none" &&
    actor.outgoing_follow_status !== "pending" &&
    actor.outgoing_follow_status !== "accepted"
  ) {
    throw new InvalidApiResponseError("actor.outgoing_follow_status");
  }
}

export function validatePost(value: unknown): void {
  const post = responseObject(value, "post");
  identity(post.ap_id, "post.ap_id");
  validateActor(post.author);
  requiredString(post.content, "post.content");
  // Historical object rows can have NULL published; owning read routes still
  // forward those values. Missing/wrong types remain invalid.
  if (post.published !== null) requiredString(post.published, "post.published");
}

export function validateMessage(value: unknown): void {
  const message = responseObject(value, "message");
  identity(message.id, "message.id");
  validateActor(message.sender);
  requiredString(message.content, "message.content");
  // DM/group messages and requests also project legacy objects.published.
  if (message.created_at !== null)
    requiredString(message.created_at, "message.created_at");
}
