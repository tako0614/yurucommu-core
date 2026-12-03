type MediaFormat = {
  extension: string;
} & (
  | { prefixes: readonly (readonly number[])[] }
  | { matchesHeader: (bytes: Uint8Array) => boolean }
);

function matchesWebpHeader(bytes: Uint8Array): boolean {
  const riff = [0x52, 0x49, 0x46, 0x46];
  const webp = [0x57, 0x45, 0x42, 0x50];
  if (bytes.length < 12) return false;
  const hasRiff = riff.every((b, i) => bytes[i] === b);
  const hasWebp = webp.every((b, i) => bytes[8 + i] === b);
  return hasRiff && hasWebp;
}

function matchesMp4Header(bytes: Uint8Array): boolean {
  const ftyp = [0x66, 0x74, 0x79, 0x70];
  if (bytes.length < 12) return false;
  const hasFtypAt4 = ftyp.every((b, i) => bytes[4 + i] === b);
  const hasFtypAt0 = ftyp.every((b, i) => bytes[i] === b);
  return hasFtypAt4 || hasFtypAt0;
}

const mediaFormats = new Map<string, MediaFormat>([
  ["image/jpeg", { extension: "jpg", prefixes: [[0xff, 0xd8, 0xff]] }],
  [
    "image/png",
    {
      extension: "png",
      prefixes: [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
    },
  ],
  [
    "image/gif",
    {
      extension: "gif",
      prefixes: [
        [0x47, 0x49, 0x46, 0x38, 0x37, 0x61], // GIF87a
        [0x47, 0x49, 0x46, 0x38, 0x39, 0x61], // GIF89a
      ],
    },
  ],
  ["image/webp", { extension: "webp", matchesHeader: matchesWebpHeader }],
  ["video/mp4", { extension: "mp4", matchesHeader: matchesMp4Header }],
  ["video/webm", { extension: "webm", prefixes: [[0x1a, 0x45, 0xdf, 0xa3]] }],
]);

export const ALLOWED_TYPES = [...mediaFormats.keys()];

// All current predicates read at most 12 bytes. Keep the bounded 64-byte read.
export const MAGIC_BYTES_HEADER_LEN = 64;

export function validateMagicBytes(
  buffer: ArrayBuffer,
  mimeType: string,
): boolean {
  const format = mediaFormats.get(mimeType);
  if (!format) return false;
  const bytes = new Uint8Array(buffer);
  if ("matchesHeader" in format) return format.matchesHeader(bytes);
  for (const prefix of format.prefixes) {
    if (bytes.length < prefix.length) continue;
    if (prefix.every((byte, index) => bytes[index] === byte)) return true;
  }
  return false;
}

export function getExtensionFromMimeType(mimeType: string): string | null {
  return mediaFormats.get(mimeType)?.extension || null;
}

const mediaExtensions = [...mediaFormats.values()].map(
  ({ extension }) => extension,
);
const VALID_MEDIA_FILENAME = new RegExp(
  `^[a-f0-9]+\\.(${mediaExtensions.join("|")})$`,
);

export function isValidMediaFilename(filename: string): boolean {
  if (!VALID_MEDIA_FILENAME.test(filename)) return false;
  // Defense in depth: reject path traversal characters.
  if (
    filename.includes("..") ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("\x00")
  )
    return false;
  return true;
}
