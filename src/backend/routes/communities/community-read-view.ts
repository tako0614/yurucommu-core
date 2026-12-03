import { sql, type SQLWrapper } from "drizzle-orm";
import { communities, communityMembers, follows } from "../../../db/index.ts";
import { operatorActorNotBlockedSql } from "../../lib/blocklist.ts";

const communityProfileColumns = {
  apId: communities.apId,
  preferredUsername: communities.preferredUsername,
  name: communities.name,
  summary: communities.summary,
  iconUrl: communities.iconUrl,
  visibility: communities.visibility,
  joinPolicy: communities.joinPolicy,
  postPolicy: communities.postPolicy,
};

export const communityDetailColumns = {
  ...communityProfileColumns,
  createdBy: communities.createdBy,
  createdAt: communities.createdAt,
  deletedAt: communities.deletedAt,
};

/**
 * Public member count = local memberships + accepted Follow-backed memberships.
 * The stored member count remains the local-row denormalization.
 */
export function projectedCommunityMemberCountSql(
  communityApId: string | SQLWrapper,
) {
  return sql<number>`
    ${communities.memberCount} + (
      SELECT COUNT(*)
      FROM ${follows}
      WHERE ${follows.followingApId} = ${communityApId}
        AND ${follows.status} = 'accepted'
        AND ${operatorActorNotBlockedSql(sql`${follows.followerApId}`)}
        AND NOT EXISTS (
          SELECT 1
          FROM ${communityMembers}
          WHERE ${communityMembers.communityApId} = ${communityApId}
            AND ${communityMembers.actorApId} = ${follows.followerApId}
        )
    )
  `;
}

export function communityDiscoveryColumns() {
  return {
    ...communityProfileColumns,
    memberCount: projectedCommunityMemberCountSql(communities.apId),
    createdAt: communities.createdAt,
    lastMessageAt: communities.lastMessageAt,
  };
}

type CommunityRow = typeof communities.$inferSelect;
type CommunityProfile = Pick<
  CommunityRow,
  keyof typeof communityProfileColumns
>;
type ViewerMembership = {
  isMember: boolean;
  memberRole: string | null;
  joinStatus: string | null;
};

function projectCommunityProfile(
  community: CommunityProfile,
  restricted: boolean,
) {
  return {
    ap_id: community.apId,
    name: community.preferredUsername,
    display_name: community.name,
    summary: restricted ? null : community.summary,
    icon_url: community.iconUrl,
    visibility: community.visibility,
    join_policy: community.joinPolicy,
    post_policy: community.postPolicy,
  };
}

export function projectCommunityDiscoveryItem(
  community: CommunityProfile &
    Pick<CommunityRow, "memberCount" | "createdAt" | "lastMessageAt">,
  viewer: ViewerMembership,
) {
  return {
    ...projectCommunityProfile(community, false),
    member_count: community.memberCount,
    created_at: community.createdAt,
    last_message_at: community.lastMessageAt,
    is_member: viewer.isMember,
    member_role: viewer.memberRole,
    join_status: viewer.joinStatus,
  };
}

export function projectCommunityDetail(
  community: CommunityProfile & Pick<CommunityRow, "createdBy" | "createdAt">,
  viewer: ViewerMembership & {
    restricted: boolean;
    memberCount: number;
    postCount: number;
  },
) {
  return {
    ...projectCommunityProfile(community, viewer.restricted),
    member_count: viewer.memberCount,
    post_count: viewer.postCount,
    created_by: viewer.restricted ? null : community.createdBy,
    created_at: community.createdAt,
    is_member: viewer.isMember,
    member_role: viewer.memberRole,
    join_status: viewer.joinStatus,
  };
}
