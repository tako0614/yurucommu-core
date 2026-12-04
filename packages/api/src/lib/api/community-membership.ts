import type { ApiReadOptions } from "./fetch.ts";
import {
  apiDelete,
  ApiError,
  apiFetch,
  apiPatch,
  apiPost,
  assertOk,
} from "./fetch.ts";
import { normalizeActor } from "./normalize-actor.ts";
import { readResponseJson, requiredArray, validateActor } from "./response.ts";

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
