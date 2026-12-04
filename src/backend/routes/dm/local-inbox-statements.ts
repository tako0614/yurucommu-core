import {
  activities,
  inbox,
  objectRecipients,
  type D1Statement,
  type Database,
} from "../../../db/index.ts";

/** Build the local delivery rows that must commit with their DM Note. */
export function localDmInboxStatements(
  db: Database,
  {
    objectApId,
    activityApId,
    actor,
    recipient,
  }: {
    objectApId: string;
    activityApId: string;
    actor: { ap_id: string };
    recipient: { apId: string };
  },
): [D1Statement, D1Statement, D1Statement] {
  return [
    db
      .insert(objectRecipients)
      .values({ objectApId, recipientApId: recipient.apId, type: "to" })
      .onConflictDoNothing(),
    db.insert(activities).values({
      apId: activityApId,
      type: "Create",
      actorApId: actor.ap_id,
      objectApId,
      rawJson: JSON.stringify({
        type: "Create",
        actor: actor.ap_id,
        object: objectApId,
      }),
      direction: "inbound",
    }),
    db.insert(inbox).values({
      actorApId: recipient.apId,
      activityApId,
    }),
  ];
}
