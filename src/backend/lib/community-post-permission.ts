import { and, eq, isNull, or } from "drizzle-orm";
import {
  communities,
  communityMembers,
  type Database,
} from "../../db/index.ts";

export type CommunityTarget = {
  apId: string;
  followersUrl: string;
};

export type CommunityCheckResult =
  | {
      allowed: true;
      communityId: string | null;
      community: CommunityTarget | null;
    }
  | { allowed: false; error: string; status: 403 | 404 };

/**
 * Check whether the actor is allowed to post in the given community.
 * If `communityApId` is undefined, returns { allowed: true, communityId: null }.
 */
export async function checkCommunityPostPermission(
  db: Database,
  actorApId: string,
  communityApId: string | undefined,
): Promise<CommunityCheckResult> {
  if (!communityApId) {
    return { allowed: true, communityId: null, community: null };
  }

  const community = await db
    .select({
      apId: communities.apId,
      followersUrl: communities.followersUrl,
      postPolicy: communities.postPolicy,
      visibility: communities.visibility,
    })
    .from(communities)
    .where(
      and(
        or(
          eq(communities.apId, communityApId),
          eq(communities.preferredUsername, communityApId),
        ),
        isNull(communities.deletedAt),
      ),
    )
    .get();

  if (!community) {
    return { allowed: false, error: "Community not found", status: 404 };
  }

  const membership = await db
    .select({
      role: communityMembers.role,
    })
    .from(communityMembers)
    .where(
      and(
        eq(communityMembers.communityApId, community.apId),
        eq(communityMembers.actorApId, actorApId),
      ),
    )
    .get();

  const policy = community.postPolicy || "members";
  const role = membership?.role as "owner" | "moderator" | "member" | undefined;
  const isManager = role === "owner" || role === "moderator";

  // A non-public community requires membership to WRITE regardless of
  // post_policy. Read access is membership-gated (canViewerReadObject /
  // checkReadAccess), so without this a private community with
  // post_policy="anyone" would let a non-member who CANNOT read it inject posts.
  if ((community.visibility ?? "public") !== "public" && !membership) {
    return { allowed: false, error: "Not a community member", status: 403 };
  }
  if (policy !== "anyone" && !membership) {
    return { allowed: false, error: "Not a community member", status: 403 };
  }
  if (policy === "mods" && !isManager) {
    return { allowed: false, error: "Moderator role required", status: 403 };
  }
  if (policy === "owners" && role !== "owner") {
    return { allowed: false, error: "Owner role required", status: 403 };
  }

  return {
    allowed: true,
    communityId: community.apId,
    community: {
      apId: community.apId,
      followersUrl: community.followersUrl,
    },
  };
}
