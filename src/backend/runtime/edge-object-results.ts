import { httpEtagOf } from "./shared.ts";

/**
 * R2's `R2HTTPMetadata`, restricted to the one field `edge.objects` carries.
 *
 * The other five R2 fields (`contentLanguage`, `contentDisposition`,
 * `contentEncoding`, `cacheControl`, `cacheExpiry`) are absent on every answer
 * because the Interface never accepted them on `put`.
 */
export interface EdgeObjectHttpMetadata {
  readonly contentType?: string;
}

/** A byte range the Host actually served, in R2's `R2Range` spelling. */
export interface EdgeObjectRange {
  readonly offset: number;
  readonly length: number;
}

/**
 * R2's `R2Object` over `edge.objects@1.0.0`: what `head`, `put` and a `list`
 * entry answer with.
 */
export interface EdgeR2Object {
  readonly key: string;
  readonly size: number;
  /** The Host's etag verbatim. Opaque; quoting differs by backend. */
  readonly etag: string;
  /** The same etag in R2's header-safe quoted spelling. */
  readonly httpEtag: string;
  /** A `Date` on `head` and `list`; `undefined` on `get` and `put`. */
  readonly uploaded: Date | undefined;
  readonly httpMetadata: EdgeObjectHttpMetadata;
  /** Always `undefined`: `edge.objects` has no custom metadata (ADR 0005). */
  readonly customMetadata: undefined;
  /** Present only on a ranged `get`. */
  readonly range?: EdgeObjectRange;
  /** Writes the metadata this object carries onto response headers. */
  writeHttpMetadata(headers: Headers): void;
}

/** R2's `R2ObjectBody`: an {@link EdgeR2Object} whose bytes came with it. */
export interface EdgeR2ObjectBody extends EdgeR2Object {
  readonly body: ReadableStream<Uint8Array>;
  readonly bodyUsed: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
  blob(): Promise<Blob>;
}

function writeContentType(
  contentType: string | undefined,
  headers: Headers,
): void {
  // R2 writes only the fields its `httpMetadata` actually holds, so an object
  // stored without a content type leaves the caller's headers alone.
  if (contentType !== undefined) headers.set("content-type", contentType);
}

/**
 * R2's `R2Object`. Metadata only: `head`, `put` and every `list` entry.
 */
export class EdgeR2ObjectMetadata implements EdgeR2Object {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly httpEtag: string;
  readonly uploaded: Date | undefined;
  readonly httpMetadata: EdgeObjectHttpMetadata;
  readonly customMetadata: undefined = undefined;
  readonly range?: EdgeObjectRange;

  constructor(
    key: string,
    metadata: {
      readonly etag: string;
      readonly size: number;
      readonly contentType?: string;
      readonly uploadedAtMillis?: number;
    },
    range?: EdgeObjectRange,
  ) {
    this.key = key;
    this.size = metadata.size;
    this.etag = metadata.etag;
    this.httpEtag = httpEtagOf(metadata.etag);
    this.uploaded =
      metadata.uploadedAtMillis === undefined
        ? undefined
        : new Date(metadata.uploadedAtMillis);
    this.httpMetadata =
      metadata.contentType === undefined
        ? {}
        : { contentType: metadata.contentType };
    if (range !== undefined) this.range = range;
  }

  writeHttpMetadata(headers: Headers): void {
    writeContentType(this.httpMetadata.contentType, headers);
  }
}

/**
 * R2's `R2ObjectBody`.
 *
 * The bytes are held in a `Response`, which is where the body semantics come
 * from rather than being re-implemented: `bodyUsed` flips the moment the stream
 * is disturbed — including by a caller that read `body` itself — and a second
 * `text()` / `json()` / `arrayBuffer()` / `blob()` REJECTS with a `TypeError`
 * instead of replaying the first read. That is R2's own behaviour (workerd's
 * `R2ObjectBody` refuses a disturbed body the same way the `Body` mixin does),
 * so a caller cannot tell the two apart by consuming twice.
 */
export class EdgeR2ObjectWithBody
  extends EdgeR2ObjectMetadata
  implements EdgeR2ObjectBody
{
  readonly #response: Response;

  constructor(
    key: string,
    metadata: {
      readonly etag: string;
      readonly size: number;
      readonly contentType?: string;
      readonly uploadedAtMillis?: number;
    },
    body: ReadableStream<Uint8Array>,
    range?: EdgeObjectRange,
  ) {
    super(key, metadata, range);
    // Bytes only, with no content type attached: a `Response` normalises the
    // header it is given (appending `;charset=utf-8` to a text type, for one),
    // and that normalisation would show up on `blob().type` as a value the Host
    // never stored. The stored content type is read where R2 puts it —
    // `httpMetadata` and `writeHttpMetadata()`.
    this.#response = new Response(body as unknown as BodyInit);
  }

  get body(): ReadableStream<Uint8Array> {
    // A `Response` built from a stream always has one.
    return this.#response.body as ReadableStream<Uint8Array>;
  }

  get bodyUsed(): boolean {
    return this.#response.bodyUsed;
  }

  arrayBuffer(): Promise<ArrayBuffer> {
    return this.#response.arrayBuffer();
  }

  async bytes(): Promise<Uint8Array> {
    // Built on `arrayBuffer()` rather than `Response.bytes()`, which this repo
    // cannot name while type-checking against the DOM lib. It is the same read,
    // so the once-only semantics are the same: a second call rejects.
    return new Uint8Array(await this.#response.arrayBuffer());
  }

  text(): Promise<string> {
    return this.#response.text();
  }

  json<T = unknown>(): Promise<T> {
    return this.#response.json() as Promise<T>;
  }

  blob(): Promise<Blob> {
    return this.#response.blob();
  }
}
