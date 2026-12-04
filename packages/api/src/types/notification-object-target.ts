/** Wire targets shared by the notification list and the legacy SDK fallback. */
export function notificationObjectTarget(
  objectApId: string | null,
  isStory: boolean,
): {
  target_kind: "post" | "story" | "notifications";
  target_id: string | null;
  target_url: string;
} {
  if (objectApId && isStory) {
    return {
      target_kind: "story",
      target_id: objectApId,
      target_url: `/?story=${encodeURIComponent(objectApId)}`,
    };
  }
  if (objectApId) {
    return {
      target_kind: "post",
      target_id: objectApId,
      target_url: `/post/${encodeURIComponent(objectApId)}`,
    };
  }
  return {
    target_kind: "notifications",
    target_id: null,
    target_url: "/notifications",
  };
}
