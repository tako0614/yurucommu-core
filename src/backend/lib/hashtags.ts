// Match the web linkifier's Unicode letters, numbers and underscore.
const HASHTAG_REGEX = /#([\p{L}\p{N}_]+)/gu;
// The occurrence scan advances lastIndex. Keep its state local to that scan.
const HASHTAG_OCCURRENCE_REGEX = new RegExp(HASHTAG_REGEX);

/** Return every whole hashtag occurrence in source order and lowercase. */
export function extractHashtagOccurrences(content: string): string[] {
  const tags: string[] = [];
  HASHTAG_OCCURRENCE_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HASHTAG_OCCURRENCE_REGEX.exec(content)) !== null) {
    tags.push(match[1].toLowerCase());
  }
  return tags;
}

/** Deduplicate hashtags case-insensitively and keep the first spelling. */
export function extractHashtags(content: string): string[] {
  const matches = Array.from(content.matchAll(HASHTAG_REGEX), (m) => m[1]);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of matches) {
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}
