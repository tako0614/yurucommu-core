export type PostAttachment = {
  type?: string;
  mediaType?: string;
  url?: string;
  [key: string]: unknown;
};

/** An ActivityStreams `Mention` tag entry for an outbound Note/Create. */
export type MentionTag = {
  type: "Mention";
  href: string;
  name: string;
};

/** An ActivityStreams `Hashtag` tag entry for an outbound Note/Create. */
export type HashtagTag = {
  type: "Hashtag";
  href: string;
  name: string;
};

/** Any tag persisted to objects.tagsJson / emitted on a Note's `tag`. */
export type PostTag = MentionTag | HashtagTag;
