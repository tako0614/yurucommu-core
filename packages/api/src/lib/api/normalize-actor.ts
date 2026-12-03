import { formatUsernameFromApId } from "../../types/actor-handle.ts";

type ActorLike = {
  ap_id: string;
  username?: string;
  preferred_username?: string | null;
};

type NormalizedActor<T extends ActorLike> = Omit<
  T,
  "username" | "preferred_username"
> & {
  username: string;
  preferred_username: string;
};

export function normalizeActor<T extends ActorLike>(
  actor: T,
): NormalizedActor<T> {
  const rawUsername = actor.username?.trim();
  const declaredPreferred = actor.preferred_username?.trim() || null;
  const rawSeparator = rawUsername?.lastIndexOf("@") ?? -1;
  const rebasedRawUsername =
    declaredPreferred &&
    rawUsername &&
    !rawUsername.includes("://") &&
    rawSeparator > 0 &&
    rawSeparator < rawUsername.length - 1
      ? `${declaredPreferred}@${rawUsername.slice(rawSeparator + 1)}`
      : null;
  const formatted =
    rebasedRawUsername ||
    (declaredPreferred
      ? formatUsernameFromApId(actor.ap_id, declaredPreferred)
      : rawUsername) ||
    formatUsernameFromApId(actor.ap_id) ||
    declaredPreferred ||
    actor.username ||
    actor.ap_id;
  const preferred =
    declaredPreferred ||
    (formatted.includes("@") ? formatted.split("@")[0] : formatted);

  return {
    ...actor,
    username: formatted,
    preferred_username: preferred,
  };
}
