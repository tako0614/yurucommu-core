import type {
  ActorStories,
  ActorNote,
  Notification,
  Post,
  Story,
} from "../../types/index.ts";
import { resolveNotificationTarget } from "./notification-target.ts";
import { normalizeActor } from "./normalize-actor.ts";

export { normalizeActor };

export const normalizePost = (post: Post): Post => ({
  ...post,
  author: normalizeActor(post.author),
});

export const normalizeStory = (story: Story): Story => ({
  ...story,
  author: normalizeActor(story.author),
});

export const normalizeActorStories = (stories: ActorStories): ActorStories => ({
  ...stories,
  actor: normalizeActor(stories.actor),
  stories: (stories.stories || []).map(normalizeStory),
});

export const normalizeActorNote = (note: ActorNote): ActorNote => ({
  ...note,
  actor: normalizeActor(note.actor),
});

export const normalizeNotification = (
  notification: Notification,
): Notification => {
  // Fill the navigation target so consumers get a stable, safe same-origin
  // path even from a pre-3.2.0 server that omitted target_* (or sent an unsafe
  // target_url). resolveNotificationTarget re-validates a declared target and
  // otherwise synthesizes it from type + object_ap_id.
  const target = resolveNotificationTarget(notification);
  return {
    ...notification,
    actor: normalizeActor(notification.actor),
    target_kind: target.target_kind,
    target_id: target.target_id,
    target_url: target.target_url,
  };
};
