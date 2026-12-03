/**
 * User Inbox Handlers - Orchestrator
 *
 * Re-exports all ActivityPub user inbox handlers from domain-specific modules:
 * - inbox-follow-handlers: Follow/Accept/Reject/Undo
 * - inbox-content-handlers: Create/Delete/Update
 * - inbox-move-handler: Move
 * - inbox-interaction-handlers: Like/Announce/Add/Remove/Block/Flag
 */

// Follow/Accept/Reject/Undo
export {
  handleAccept,
  handleFollow,
  handleReject,
  handleUndo,
} from "./inbox-follow-handlers.ts";

// Create/Delete/Update + CreateStory
export {
  handleCreate,
  handleCreateStory,
  handleDelete,
  handleUpdate,
} from "./inbox-content-handlers.ts";

export { handleMove } from "./inbox-move-handler.ts";

// Like/Announce/Add/Remove/Block/Flag
export {
  handleAdd,
  handleAnnounce,
  handleBlock,
  handleFlag,
  handleLike,
  handleRemove,
} from "./inbox-interaction-handlers.ts";
