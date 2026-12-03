import {
  readResponseJson,
  requiredArray,
  optionalBoolean,
  responseObject,
  requiredString,
  validateActor,
  validateMessage,
  InvalidApiResponseError,
} from "./response.ts";
import type { ApiReadOptions } from "./fetch.ts";
import type { MediaAttachment } from "../../types/index.ts";
import { normalizeActor } from "./normalize-actor.ts";
import {
  apiDelete,
  ApiError,
  apiFetch,
  apiPatch,
  apiPost,
  assertOk,
} from "./fetch.ts";

/** Advertised exact-read capability, not evidence that messages were displayed. */
export interface CommunityObservedReadMetadata {
  version: 1;
  max_ids: number;
}

export interface CommunityObservedReadAcknowledgement {
  message_ids: string[];
}

function observedReadMetadata(value: unknown): CommunityObservedReadMetadata {
  const metadata = responseObject(value, "read_observed");
  if (
    metadata.version !== 1 ||
    typeof metadata.max_ids !== "number" ||
    !Number.isSafeInteger(metadata.max_ids) ||
    metadata.max_ids < 1 ||
    metadata.max_ids > 50
  ) {
    throw new InvalidApiResponseError("read_observed");
  }
  return { version: 1, max_ids: metadata.max_ids };
}

function observedMessageIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 50 &&
    value.every(
      (id) =>
        typeof id === "string" &&
        id.length >= 1 &&
        id.length <= 2048 &&
        id.trim() === id,
    ) &&
    new Set(value).size === value.length
  );
}

export interface CommunityDetail {
  ap_id: string;
  name: string;
  display_name: string;
  summary: string | null;
  icon_url: string | null;
  visibility: "public" | "private";
  join_policy: "open" | "invite" | "approval";
  post_policy: "anyone" | "members" | "mods" | "owners";
  member_count: number;
  post_count?: number;
  created_by: string;
  created_at: string;
  is_member: boolean;
  member_role: "owner" | "moderator" | "member" | null;
  join_status?: "pending" | null;
  last_message_at?: string | null;
}

export interface CommunityMember {
  ap_id: string;
  username: string;
  preferred_username: string;
  name: string | null;
  icon_url: string | null;
  role: "owner" | "moderator" | "member";
  joined_at: string;
  /** False for Follow-backed federated membership, which has no local role row. */
  can_change_role?: boolean;
}

export interface CommunityMessage {
  id: string;
  sender: {
    ap_id: string;
    username: string;
    preferred_username: string;
    name: string | null;
    icon_url: string | null;
  };
  content: string;
  /** Media attachments (image/video), same shape as post attachments. */
  attachments?: MediaAttachment[];
  created_at: string;
}

/**
 * A member's chat read position (LOCAL-ONLY read receipt). Only local members
 * that opened the chat appear; remote members never report read state.
 */
export interface CommunityReadState {
  actor_ap_id: string;
  last_read_at: string;
}

export interface JoinCommunityResult {
  status: "joined" | "pending" | "invite_required";
}

export interface CommunityJoinRequest {
  ap_id: string;
  username: string;
  preferred_username: string;
  name: string | null;
  icon_url: string | null;
  created_at: string;
}

export interface CommunityInviteResult {
  invite_id: string;
}

export interface CommunityInvite {
  id: string;
  invited_ap_id: string | null;
  invited_by: {
    ap_id: string;
    username: string;
    preferred_username: string;
    name: string;
  };
  created_at: string;
  expires_at: string | null;
  used_at: string | null;
  used_by_ap_id: string | null;
  is_valid: boolean;
}

export interface CommunitySettings {
  display_name?: string;
  summary?: string;
  icon_url?: string;
  visibility?: "public" | "private";
  join_policy?: "open" | "approval" | "invite";
  post_policy?: "anyone" | "members" | "mods" | "owners";
}

const normalizeCommunityMessage = (
  message: CommunityMessage,
): CommunityMessage => ({
  ...message,
  sender: normalizeActor(message.sender),
});

function validateCommunity(value: unknown): void {
  validateActor(value);
  const community = responseObject(value, "community");
  requiredString(community.name, "community.name");
  requiredString(community.display_name, "community.display_name");
}

export function fetchCommunities(): Promise<CommunityDetail[]>;
export function fetchCommunities(
  options: ApiReadOptions,
): Promise<CommunityDetail[]>;
export async function fetchCommunities(
  options?: ApiReadOptions,
): Promise<CommunityDetail[]> {
  const res = await apiFetch("/api/communities", options);
  await assertOk(res, "Failed to load communities");
  const data = await readResponseJson(res);
  return requiredArray<CommunityDetail>(data, "communities", validateCommunity);
}

export async function fetchCommunity(
  identifier: string,
  options?: ApiReadOptions,
): Promise<CommunityDetail> {
  const res = await apiFetch(
    `/api/communities/${encodeURIComponent(identifier)}`,
    options,
  );
  await assertOk(res, "Community not found");
  const data = await readResponseJson(res);
  validateCommunity(data.community);
  return data.community as CommunityDetail;
}

export async function createCommunity(data: {
  name: string;
  display_name?: string;
  summary?: string;
}): Promise<CommunityDetail> {
  const res = await apiPost("/api/communities", data);
  await assertOk(res, "Failed to create community");
  const result = (await res.json()) as { community: CommunityDetail };
  return result.community;
}

export async function joinCommunity(
  identifier: string,
  options?: { inviteId?: string },
): Promise<JoinCommunityResult> {
  const body = options?.inviteId ? { invite_id: options.inviteId } : undefined;
  const res = await apiPost(
    `/api/communities/${encodeURIComponent(identifier)}/join`,
    body,
  );
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    status?: string;
  };
  if (!res.ok) {
    throw new ApiError(res.status, data.error || "Failed to join community");
  }
  const status: JoinCommunityResult["status"] =
    data.status === "pending" || data.status === "invite_required"
      ? data.status
      : "joined";
  return { status };
}

export async function leaveCommunity(identifier: string): Promise<void> {
  const res = await apiPost(
    `/api/communities/${encodeURIComponent(identifier)}/leave`,
  );
  await assertOk(res, "Failed to leave community");
}

export async function fetchCommunityMessages(
  identifier: string,
  options?: ApiReadOptions & { limit?: number; before?: string },
): Promise<{
  messages: CommunityMessage[];
  hasMore: boolean;
  /** Per-member read positions (local members only; see CommunityReadState). */
  readStates: CommunityReadState[];
  /** Absent on legacy hosts; never initialize or ACK as a side effect of GET. */
  readObserved?: CommunityObservedReadMetadata;
}> {
  const params = new URLSearchParams();
  if (options?.limit) params.set("limit", String(options.limit));
  if (options?.before) params.set("before", options.before);
  const query = params.toString() ? `?${params}` : "";
  const res = await apiFetch(
    `/api/communities/${encodeURIComponent(identifier)}/messages${query}`,
    options,
  );
  await assertOk(res, "Failed to fetch messages");
  const data = await readResponseJson(res);
  return {
    messages: requiredArray<CommunityMessage>(
      data,
      "messages",
      validateMessage,
    ).map(normalizeCommunityMessage),
    hasMore: optionalBoolean(data, "has_more"),
    ...(data.read_observed === undefined
      ? {}
      : { readObserved: observedReadMetadata(data.read_observed) }),
    readStates:
      data.read_states === undefined
        ? []
        : requiredArray<CommunityReadState>(data, "read_states", (value) => {
            const state = responseObject(value, "read_state");
            requiredString(state.actor_ap_id, "read_state.actor_ap_id");
            requiredString(state.last_read_at, "read_state.last_read_at");
          }),
  };
}

/** Explicit opt-in before the first message GET; failures never fall back to /read. */
export async function initializeCommunityObservedReads(
  communityApId: string,
  options?: ApiReadOptions,
): Promise<CommunityObservedReadMetadata> {
  const res = await apiPost(
    `/api/dm/community/${encodeURIComponent(communityApId)}/read-observed/init`,
    undefined,
    options,
  );
  await assertOk(res, "Failed to initialize observed community reads");
  const data = await readResponseJson(res);
  if (data.success !== true) throw new InvalidApiResponseError("success");
  return observedReadMetadata(data.read_observed);
}

/** Only the caller can supply rendered/checked IDs; fetched rows are not an ACK. */
export async function acknowledgeCommunityObservedReads(
  communityApId: string,
  messageIds: readonly string[],
  options?: ApiReadOptions,
): Promise<CommunityObservedReadAcknowledgement> {
  if (!observedMessageIds(messageIds))
    throw new TypeError("Expected 1-50 unique observed message IDs");
  const ids = [...messageIds];
  const body = { message_ids: ids };
  if (new TextEncoder().encode(JSON.stringify(body)).byteLength > 32768) {
    throw new TypeError("Observed community read body too large");
  }
  const res = await apiPost(
    `/api/dm/community/${encodeURIComponent(communityApId)}/read-observed`,
    body,
    options,
  );
  await assertOk(res, "Failed to acknowledge observed community reads");
  const data = await readResponseJson(res);
  if (data.success !== true) throw new InvalidApiResponseError("success");
  if (
    !observedMessageIds(data.message_ids) ||
    data.message_ids.length !== ids.length ||
    data.message_ids.some((id) => !ids.includes(id))
  ) {
    throw new InvalidApiResponseError("message_ids");
  }
  return { message_ids: [...data.message_ids] };
}

export async function sendCommunityMessage(
  identifier: string,
  content: string,
  attachments?: MediaAttachment[],
): Promise<CommunityMessage> {
  const res = await apiPost(
    `/api/communities/${encodeURIComponent(identifier)}/messages`,
    {
      content,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    },
  );
  await assertOk(res, "Failed to send message");
  const data = (await res.json()) as { message: CommunityMessage };
  return normalizeCommunityMessage(data.message);
}

export async function fetchCommunityMembers(
  identifier: string,
  options?: ApiReadOptions,
): Promise<CommunityMember[]> {
  // Request the server's max page (500) so the realistic range of communities
  // shows its full roster without a load-more affordance — the default page
  // (100) silently truncated larger communities. A >500-member community still
  // needs cursor pagination (a documented follow-up); has_more/total in the
  // response signal when that boundary is hit.
  const res = await apiFetch(
    `/api/communities/${encodeURIComponent(identifier)}/members?limit=500`,
    options,
  );
  await assertOk(res, "Failed to fetch members");
  const data = await readResponseJson(res);
  return requiredArray<CommunityMember>(data, "members", validateActor).map(
    normalizeActor,
  );
}

export async function fetchCommunityJoinRequests(
  identifier: string,
  options?: ApiReadOptions,
): Promise<CommunityJoinRequest[]> {
  const res = await apiFetch(
    `/api/communities/${encodeURIComponent(identifier)}/requests`,
    options,
  );
  await assertOk(res, "Failed to fetch join requests");
  const data = await readResponseJson(res);
  return requiredArray<CommunityJoinRequest>(
    data,
    "requests",
    validateActor,
  ).map(normalizeActor);
}

export async function acceptCommunityJoinRequest(
  identifier: string,
  actorApId: string,
): Promise<void> {
  const res = await apiPost(
    `/api/communities/${encodeURIComponent(identifier)}/requests/accept`,
    { actor_ap_id: actorApId },
  );
  await assertOk(res, "Failed to accept join request");
}

export async function rejectCommunityJoinRequest(
  identifier: string,
  actorApId: string,
): Promise<void> {
  const res = await apiPost(
    `/api/communities/${encodeURIComponent(identifier)}/requests/reject`,
    { actor_ap_id: actorApId },
  );
  await assertOk(res, "Failed to reject join request");
}

export async function fetchCommunityInvites(
  identifier: string,
  options?: ApiReadOptions,
): Promise<CommunityInvite[]> {
  const res = await apiFetch(
    `/api/communities/${encodeURIComponent(identifier)}/invites`,
    options,
  );
  await assertOk(res, "Failed to fetch invites");
  const data = await readResponseJson(res);
  return requiredArray<CommunityInvite>(data, "invites", (value) => {
    const invite = responseObject(value, "invite");
    requiredString(invite.id, "invite.id");
    validateActor(invite.invited_by);
  }).map((invite: CommunityInvite) => ({
    ...invite,
    invited_by: normalizeActor(invite.invited_by),
  }));
}

export async function createCommunityInvite(
  identifier: string,
  options?: { invited_ap_id?: string; expires_in_hours?: number },
): Promise<CommunityInviteResult & { expires_at?: string }> {
  const res = await apiPost(
    `/api/communities/${encodeURIComponent(identifier)}/invites`,
    options,
  );
  await assertOk(res, "Failed to create invite");
  return (await res.json()) as CommunityInviteResult & { expires_at?: string };
}

export async function revokeCommunityInvite(
  identifier: string,
  inviteId: string,
): Promise<void> {
  const res = await apiDelete(
    `/api/communities/${encodeURIComponent(identifier)}/invites/${encodeURIComponent(
      inviteId,
    )}`,
  );
  await assertOk(res, "Failed to revoke invite");
}

export async function updateCommunitySettings(
  identifier: string,
  settings: CommunitySettings,
): Promise<void> {
  const res = await apiPatch(
    `/api/communities/${encodeURIComponent(identifier)}/settings`,
    settings,
  );
  await assertOk(res, "Failed to update community settings");
}

export async function removeCommunityMember(
  identifier: string,
  actorApId: string,
): Promise<void> {
  const res = await apiDelete(
    `/api/communities/${encodeURIComponent(identifier)}/members/${encodeURIComponent(
      actorApId,
    )}`,
  );
  await assertOk(res, "Failed to remove member");
}

export async function updateCommunityMemberRole(
  identifier: string,
  actorApId: string,
  role: "owner" | "moderator" | "member",
): Promise<void> {
  const res = await apiPatch(
    `/api/communities/${encodeURIComponent(identifier)}/members/${encodeURIComponent(
      actorApId,
    )}`,
    { role },
  );
  await assertOk(res, "Failed to update member role");
}

export async function deleteCommunityMessage(
  identifier: string,
  messageId: string,
): Promise<void> {
  const res = await apiDelete(
    `/api/communities/${encodeURIComponent(identifier)}/messages/${encodeURIComponent(
      messageId,
    )}`,
  );
  await assertOk(res, "Failed to delete message");
}
