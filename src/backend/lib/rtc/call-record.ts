import type {
  CallDirection,
  CallMediaKind,
  CallState,
  SfuFocus,
} from "../../../../packages/api/src/types/call.ts";

/** In-flight call, tracked per hub (= per local actor). */
export interface CallRecord {
  callId: string;
  peerApId: string;
  peerSignalEndpoint?: string;
  direction: CallDirection;
  state: CallState;
  media: CallMediaKind;
  sfuFocus: SfuFocus | null;
  createdAt: number;
  updatedAt: number;
  connectedAt?: number;
  /** Private Actor incarnation of a reusable callId, never federation wire. */
  generation?: string;
}
