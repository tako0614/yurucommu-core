import type { CallRecord } from "../../lib/rtc/call-record.ts";
import { isTerminalCallState } from "../../../../packages/api/src/types/call.ts";

const CALL_RECORD_PREFIX = "call:";

interface CallRecordStorage {
  delete(key: string): Promise<boolean>;
  put(key: string, value: CallRecord): Promise<void>;
  list<T>(options?: { prefix?: string }): Promise<Map<string, T>>;
}

/** Store an in-flight snapshot or remove it once the call is terminal. */
export function writeCallRecordSnapshot(
  snapshot: CallRecord,
  readStorage: () => Pick<CallRecordStorage, "delete" | "put">,
): Promise<boolean> | Promise<void> {
  if (isTerminalCallState(snapshot.state)) {
    return readStorage().delete(`${CALL_RECORD_PREFIX}${snapshot.callId}`);
  }
  return readStorage().put(`${CALL_RECORD_PREFIX}${snapshot.callId}`, snapshot);
}

export function listStoredCallRecords(
  storage: Pick<CallRecordStorage, "list">,
): Promise<Map<string, CallRecord>> {
  return storage.list<CallRecord>({ prefix: CALL_RECORD_PREFIX });
}
