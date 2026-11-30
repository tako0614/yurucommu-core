/** Shared syntax and canonicalization for notification push destinations. */
export function normalizePushGatewayUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.username || url.password || url.hash) return null;
    if (url.protocol === "https:") {
      if (url.port && url.port !== "443") return null;
      if (!isPublicHttpsHostname(url.hostname)) return null;
      return url.toString();
    }
    if (url.protocol !== "http:" || !isLoopbackHostname(url.hostname)) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

export function isLoopbackGatewayUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "::1"
  ) {
    return true;
  }
  const octets = normalized.split(".").map(Number);
  return (
    octets.length === 4 &&
    octets.every(
      (part) => Number.isInteger(part) && part >= 0 && part <= 255,
    ) &&
    octets[0] === 127
  );
}

function isPublicHttpsHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  // A trailing dot is the same DNS name as without it, so `localhost.`,
  // `metadata.google.internal.` or `intranet.` would slip past the suffix and
  // single-label checks below. Refuse empty labels outright.
  if (normalized.split(".").some((label) => label === "")) return false;
  if (
    !normalized.includes(".") ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal") ||
    normalized.endsWith(".home") ||
    normalized.endsWith(".lan")
  ) {
    return false;
  }

  const ipv4 = normalized.split(".").map(Number);
  if (
    ipv4.length === 4 &&
    ipv4.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
  ) {
    return false;
  }

  // Any colon denotes an IPv6 literal. Reject local/private/non-routable IPv6
  // and public literals alike for v1; operators should use an allowlisted DNS
  // name so HTTPS identity remains meaningful.
  return !normalized.includes(":");
}
