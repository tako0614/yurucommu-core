/**
 * Preserve the legacy canonical spelling used by persisted actor keys.
 *
 * URL parsing folds scheme/host/default ports and fragments are removed. The
 * historical terminal-string slash rule also collapses a query ending in "/".
 * Authority comparisons must use isSameActivityPubActor, which checks queries
 * separately. Changing this stored representation needs its own data/key
 * compatibility work; an authority fix must not silently rewrite those keys.
 */
export function normalizeActivityPubActorId(value: string): string | null {
  try {
    const url = new URL(value);
    url.hash = "";
    let normalized = `${url.protocol}//${url.host}${url.pathname}${url.search}`;
    if (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Compare two actor IRIs using exactly the equivalence accepted when binding
 * an Activity actor to its verified HTTP-signature key owner.
 */
export function isSameActivityPubActor(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  // Legacy canonical strings are persisted as keys. Do not change those keys
  // when enforcing the stricter, documented actor-authority comparison.
  try {
    if (new URL(left).search !== new URL(right).search) return false;
  } catch {
    return false;
  }
  const normalizedLeft = normalizeActivityPubActorId(left);
  const normalizedRight = normalizeActivityPubActorId(right);
  return (
    normalizedLeft !== null &&
    normalizedRight !== null &&
    normalizedLeft === normalizedRight
  );
}

/**
 * Extract the actor URL from a keyId (strips the fragment, e.g. "#main-key").
 */
export function signingActorFromKeyId(
  keyId: string | undefined,
): string | undefined {
  if (!keyId) return undefined;
  return keyId.includes("#") ? keyId.split("#")[0] : keyId;
}

/**
 * Check whether the verified HTTP-signature key owner differs from the
 * claimed actor. Actor-scoped operations require this identity binding.
 *
 * Two actors on the same server can hold distinct signing keys. Accepting
 * one actor's key for another actor requires independent verification of
 * the forwarded object's integrity, which inbox and RTC ingress do not do.
 */
export function isActorMismatch(
  signingActorUrl: string | undefined,
  actor: string,
): boolean {
  if (!signingActorUrl) return true;
  return !isSameActivityPubActor(signingActorUrl, actor);
}
