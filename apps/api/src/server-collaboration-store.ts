import type { Queryable } from "./database.js";
import {
  type ChangeResult,
  type LockedTrip,
  rejectChange,
  updatedTrip,
} from "./server-ledger-command.js";
import {
  findUserByUsername,
  makeId,
  normalizeUsername,
  nowIso,
} from "./server-support.js";

// An invite may be accepted more than once, even by the owner.
export async function addTripEditor(
  db: Queryable,
  tripId: string,
  userId: string,
): Promise<boolean> {
  db.ensureMemberReference?.(userId);
  const result = await db.query(
    `INSERT INTO trip_members (id, trip_id, user_id, role, created_at)
     VALUES ($1, $2, $3, 'editor', $4)
     ON CONFLICT (trip_id, user_id) DO NOTHING`,
    [makeId("member"), tripId, userId, nowIso()],
  );
  return result.rowCount === 1;
}

type CollaboratorChange =
  | { action: "add"; username: string | undefined }
  | { action: "remove"; userId: string };

export async function changeCollaborator(
  scope: LockedTrip,
  change: CollaboratorChange,
): Promise<ChangeResult> {
  const { db, trip, user } = scope;
  const tripId = trip.id;
  if (trip.currentUserRole !== "owner")
    return rejectChange(403, "只有擁有者可管理協作者");

  if (change.action === "add") {
    if (!change.username) return rejectChange(400, "請輸入 Username");
    const collaborator = await findUserByUsername(
      db,
      normalizeUsername(change.username),
    );
    if (!collaborator) return rejectChange(404, "找不到這個使用者");
    if (collaborator.id === user.id)
      return rejectChange(409, "擁有者已在協作者清單中");
    if (!(await addTripEditor(db, tripId, collaborator.id)))
      return rejectChange(409, "這位使用者已是協作者");
  } else {
    if (change.userId === trip.ownerId)
      return rejectChange(400, "不能移除擁有者");
    const removed = await db.query(
      "DELETE FROM trip_members WHERE trip_id = $1 AND user_id = $2 AND role = 'editor'",
      [tripId, change.userId],
    );
    if (removed.rowCount === 0) return rejectChange(404, "找不到協作者");
  }

  return {
    trip: await updatedTrip(scope),
    status: change.action === "add" ? 201 : 200,
  };
}
