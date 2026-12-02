export interface ManagedRuntimeGateway {
  fetch(request: Request): Promise<Response>;
}

export class ManagedRuntimeGatewayError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(code);
    this.name = "ManagedRuntimeGatewayError";
  }
}

/** Read a complete gateway response within the adapter's byte limit. */
export async function readBoundedGatewayResponse(
  response: Response,
  maxBytes: number,
  tooLargeCode: string,
): Promise<Response> {
  const declaredLength = response.headers.get("content-length");
  if (
    declaredLength !== null &&
    (!/^\d+$/u.test(declaredLength) || Number(declaredLength) > maxBytes)
  ) {
    throw new ManagedRuntimeGatewayError(tooLargeCode, 502, false);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel(tooLargeCode);
        throw new ManagedRuntimeGatewayError(tooLargeCode, 502, false);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
