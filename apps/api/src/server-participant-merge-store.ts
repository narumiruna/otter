import { recordExpenseChanges } from "./server-expense-history.js";
import {
  type ChangeResult,
  type ExpenseChange,
  rejectChange,
  updatedTrip,
} from "./server-ledger-command.js";
import { participantExists } from "./server-support.js";

export async function mergeParticipant(
  scope: ExpenseChange,
  { sourceId, targetId }: { sourceId: string; targetId?: string },
): Promise<ChangeResult> {
  const { db, user, trip, before } = scope;
  if (!participantExists(trip, sourceId)) {
    return rejectChange(404, "找不到參與者");
  }
  if (!targetId || !participantExists(trip, targetId)) {
    return rejectChange(400, "目標參與者必須是旅行參與者");
  }
  if (sourceId === targetId) {
    return rejectChange(400, "不能合併同一位參與者");
  }

  await db.query(
    "UPDATE expenses SET paid_by_id = $3 WHERE trip_id = $1 AND paid_by_id = $2",
    [trip.id, sourceId, targetId],
  );
  await db.query(
    `UPDATE expense_participants AS target
           SET share_minor = CASE
             WHEN target.share_minor IS NULL OR source.share_minor IS NULL THEN NULL
             ELSE target.share_minor + source.share_minor
           END
           FROM expense_participants source
           WHERE target.trip_id = $1
             AND source.trip_id = $1
             AND source.participant_id = $2
             AND target.participant_id = $3
             AND target.expense_id = source.expense_id`,
    [trip.id, sourceId, targetId],
  );
  await db.query(
    db.dialect === "sqlite"
      ? `DELETE FROM expense_participants
           WHERE trip_id = $1 AND participant_id = $2
             AND expense_id IN (
               SELECT expense_id FROM expense_participants WHERE trip_id = $1 AND participant_id = $3
             )`
      : `DELETE FROM expense_participants source
           USING expense_participants target
           WHERE source.trip_id = $1
             AND target.trip_id = $1
             AND source.participant_id = $2
             AND target.participant_id = $3
             AND source.expense_id = target.expense_id`,
    [trip.id, sourceId, targetId],
  );
  await db.query(
    `UPDATE expense_participants
           SET participant_id = $3
           WHERE trip_id = $1 AND participant_id = $2`,
    [trip.id, sourceId, targetId],
  );
  await db.query(
    `DELETE FROM settlement_payments
           WHERE trip_id = $1
             AND ((from_id = $2 AND to_id = $3) OR (from_id = $3 AND to_id = $2))`,
    [trip.id, sourceId, targetId],
  );
  await db.query(
    "UPDATE settlement_payments SET from_id = $3 WHERE trip_id = $1 AND from_id = $2",
    [trip.id, sourceId, targetId],
  );
  await db.query(
    "UPDATE settlement_payments SET to_id = $3 WHERE trip_id = $1 AND to_id = $2",
    [trip.id, sourceId, targetId],
  );
  // Only detach the target when the source has dependents to transfer.
  // Otherwise keep the target's existing settlement representative.
  if (trip.participants.some((person) => person.settledById === sourceId)) {
    // The target may itself be a dependent of the source. Detach it first
    // so the transfer cannot assign the target as its own representative.
    await db.query(
      "UPDATE participants SET settled_by_id = NULL WHERE trip_id = $1 AND id = $2",
      [trip.id, targetId],
    );
    await db.query(
      "UPDATE participants SET settled_by_id = $3 WHERE trip_id = $1 AND settled_by_id = $2",
      [trip.id, sourceId, targetId],
    );
  } else {
    const source = trip.participants.find((person) => person.id === sourceId);
    const target = trip.participants.find((person) => person.id === targetId);
    // A target with dependents must remain their direct representative.
    if (
      source?.settledById &&
      !target?.settledById &&
      source.settledById !== targetId &&
      !trip.participants.some((person) => person.settledById === targetId)
    ) {
      await db.query(
        "UPDATE participants SET settled_by_id = $3 WHERE trip_id = $1 AND id = $2",
        [trip.id, targetId, source.settledById],
      );
    }
  }
  await db.query("DELETE FROM participants WHERE trip_id = $1 AND id = $2", [
    trip.id,
    sourceId,
  ]);

  await recordExpenseChanges(db, trip.id, before, user, "participant_merge");

  return { trip: await updatedTrip(scope) };
}
