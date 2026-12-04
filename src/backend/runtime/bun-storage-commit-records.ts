/** The private v1 commit marker format and the digest of its object key. */
import { createHash } from "node:crypto";

export const GENERATION_ID_PATTERN = /^[0-9a-f-]{16,}$/u;

export type CommitState =
  | { version: 1; state: "committed"; generation: string }
  | { version: 1; state: "deleted"; generation: null };

export type CommitRecord = CommitState & { key: string; keyHash: string };

export function keyHash(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

export function isCommittedRecord(
  record: Partial<CommitRecord>,
): record is Partial<CommitRecord> & {
  state: "committed";
  generation: string;
} {
  return (
    record.state === "committed" &&
    typeof record.generation === "string" &&
    GENERATION_ID_PATTERN.test(record.generation)
  );
}

/** Recovery keeps a verified key even if it cannot retain the generation. */
export function recoveryCommitRecordKey(
  record: Partial<CommitRecord>,
  directory: { readonly name: string },
): string | undefined {
  return record.version === 1 &&
    typeof record.key === "string" &&
    record.keyHash === directory.name &&
    keyHash(record.key) === directory.name
    ? record.key
    : undefined;
}

/** Foreground reads require the exact key and a complete marker state. */
export function parseCommitRecord(
  markerText: string,
  key: string,
): CommitRecord {
  const record = JSON.parse(markerText) as Partial<CommitRecord>;
  if (
    record.version !== 1 ||
    typeof record.key !== "string" ||
    typeof record.keyHash !== "string" ||
    record.key !== key ||
    record.keyHash !== keyHash(key)
  ) {
    throw new Error("Invalid BunStorage commit marker identity");
  }
  if (record.state === "deleted" && record.generation === null) {
    return record as CommitRecord;
  }
  if (!isCommittedRecord(record)) {
    throw new Error("Invalid BunStorage commit marker");
  }
  return record as CommitRecord;
}

/** Preserve the original serialized field order of an object publication. */
export function createCommittedPutRecord(
  key: string,
  generation: string,
): CommitRecord {
  return {
    version: 1,
    key,
    keyHash: keyHash(key),
    state: "committed",
    generation,
  };
}

/** Standalone marker publication keeps state fields first. */
export function createCommitRecordFromState(
  key: string,
  record: CommitState,
): CommitRecord {
  return {
    ...record,
    key,
    keyHash: keyHash(key),
  };
}
