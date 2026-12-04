// The wire cursor is UTF-8 base64 without padding, with NUL between the time and ID.
export interface Cursor {
  createdAt: string;
  id: string;
}

export function encodeCursor(value: Cursor): string {
  const payload = `${value.createdAt}\0${value.id}`;
  // btoa accepts only Latin-1; encode the UTF-8 bytes manually so that
  // identifiers with non-ASCII characters round-trip cleanly.
  const bytes = new TextEncoder().encode(payload);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=+$/, "");
}

export function decodeCursor(raw: string | undefined): Cursor | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    const padded = raw + "=".repeat((4 - (raw.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const idx = decoded.indexOf("\0");
    if (idx <= 0 || idx === decoded.length - 1) return null;
    return {
      createdAt: decoded.slice(0, idx),
      id: decoded.slice(idx + 1),
    };
  } catch {
    return null;
  }
}
