/** Derive a display handle from an actor URL and a preferred name, if present. */
export function formatUsernameFromApId(
  apId: string,
  preferred?: string | null,
): string | null {
  try {
    const url = new URL(apId);
    if (preferred) return `${preferred}@${url.host}`;
    const match = url.pathname.match(/\/(users|groups)\/([^/]+)\/?$/u);
    if (match) return `${match[2]}@${url.host}`;
  } catch {
    // The caller handles retained actor IDs that are not URLs.
  }
  return null;
}
