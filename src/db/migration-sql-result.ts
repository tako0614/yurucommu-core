export function parseAppliedMigrationNames(raw: unknown): string[] {
  const rows = extractRows(raw);
  return rows
    .map((row) =>
      isRecord(row) && typeof row.name === "string" ? row.name : "",
    )
    .filter(Boolean);
}

function extractRows(raw: unknown): unknown[] {
  if (Array.isArray(raw)) {
    if (raw.every(isRecord) && raw.some((row) => "name" in row)) return raw;
    const nested = raw.flatMap((entry) => extractRows(entry));
    if (nested.length > 0) return nested;
  }
  if (!isRecord(raw)) return [];
  if (Array.isArray(raw.rows)) return raw.rows;
  if (Array.isArray(raw.results)) return raw.results;
  if (Array.isArray(raw.result)) return extractRows(raw.result);
  return [];
}

export function parseSqlCommandOutput(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  for (const candidate of jsonCandidates(trimmed)) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next JSON-looking suffix. Wrangler prints progress lines before
      // the JSON payload when executing SQL files remotely.
    }
  }
  return {};
}

function jsonCandidates(text: string): string[] {
  const candidates = [text];
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "{" || char === "[") {
      const suffix = text.slice(index).trim();
      if (!candidates.includes(suffix)) candidates.push(suffix);
    }
  }
  return candidates;
}

export function sqlCommandOutputFailure(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const failure = sqlCommandOutputFailure(entry);
      if (failure) return failure;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (value.success === false) {
    return `D1 command returned success=false${sqlErrorSuffix(value.error)}`;
  }
  if ("error" in value && value.error !== undefined && value.error !== null) {
    return `D1 command returned error${sqlErrorSuffix(value.error)}`;
  }
  for (const key of ["result", "results"]) {
    const failure = sqlCommandOutputFailure(value[key]);
    if (failure) return failure;
  }
  return undefined;
}

function sqlErrorSuffix(value: unknown): string {
  const message = sqlErrorMessage(value);
  return message ? `: ${message}` : "";
}

function sqlErrorMessage(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return undefined;
  for (const key of ["text", "message", "code", "name"]) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
