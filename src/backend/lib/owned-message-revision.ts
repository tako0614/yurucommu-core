import { bytesToHex } from "./hex.ts";

type OwnedMessageRevisionNamespace = "dm-v1" | "group-message-v1";

export function formatOwnedMessageETag(revision: string): string {
  return JSON.stringify(revision);
}

/**
 * Each route supplies its ordered content and authority snapshot. Keeping
 * snapshot evaluation inside the digest operation retains its single await.
 */
export function defineOwnedMessageRevision<Args extends unknown[]>(
  namespace: OwnedMessageRevisionNamespace,
  snapshot: (...args: Args) => readonly (string | number | null)[],
) {
  const strongTag = new RegExp(`^"${namespace}:[a-f0-9]{64}"$`);

  return {
    async revision(...args: Args): Promise<string> {
      const value = JSON.stringify(snapshot(...args));
      return (
        namespace +
        ":" +
        bytesToHex(
          new Uint8Array(
            await crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(value),
            ),
          ),
        )
      );
    },
    ifMatchError(header: string | undefined, revision: string) {
      if (header === undefined) return undefined; // Preserve legacy callers.
      if (!strongTag.test(header))
        return { error: "Invalid If-Match", status: 400 as const };
      if (header !== formatOwnedMessageETag(revision))
        return { error: "message_changed", status: 409 as const };
    },
  };
}
