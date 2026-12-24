import { participantDeletionBlock } from "@narumitw/otter-core/participant-deletion";
import type { Queryable } from "./database.js";
import {
  type ChangeResult,
  type LockedTrip,
  rejectChange,
  updatedTrip,
} from "./server-ledger-command.js";
import {
  makeId,
  nowIso,
  participantExists,
  participantNameExists,
  stringField,
} from "./server-support.js";

export async function createParticipant(
  scope: LockedTrip,
  body: Record<string, unknown>,
): Promise<ChangeResult> {
  const { db: pool, trip } = scope;
  if (trip.archivedAt) {
    return { archived: true };
  }

  const name = stringField(body, "name");
  if (!name || name.length > 80) {
    return rejectChange(400, "請輸入 1-80 字的參與者名稱");
  }
  if (participantNameExists(trip, name)) {
    return rejectChange(409, "參與者名稱已存在");
  }

  await addParticipant(pool, trip.id, name);

  return { trip: await updatedTrip(scope), status: 201 };
}

export async function changeParticipant(
  scope: LockedTrip,
  {
    participantId,
    body,
  }: { participantId: string; body: Record<string, unknown> },
): Promise<ChangeResult> {
  const { db: pool, trip } = scope;
  if (trip.archivedAt) {
    return { archived: true };
  }

  const person = trip.participants.find(({ id }) => id === participantId);
  if (!person) {
    return rejectChange(404, "找不到參與者");
  }

  if (!("name" in body) && !("settledById" in body)) {
    return rejectChange(400, "請提供要更新的參與者內容");
  }
  const name = "name" in body ? stringField(body, "name") : person.name;
  if (!name || name.length > 80) {
    return rejectChange(400, "請輸入 1-80 字的參與者名稱");
  }
  if (participantNameExists(trip, name, participantId)) {
    return rejectChange(409, "參與者名稱已存在");
  }
  let settledById = person.settledById ?? null;
  if ("settledById" in body) {
    if (body.settledById !== null && typeof body.settledById !== "string") {
      return rejectChange(400, "結算代表人格式錯誤");
    }
    settledById = body.settledById;
    if (settledById !== null) {
      const representative = trip.participants.find(
        ({ id }) => id === settledById,
      );
      if (!representative || representative.id === participantId) {
        return rejectChange(400, "結算代表人必須是同團的其他成員");
      }
      if (
        representative.settledById ||
        trip.participants.some(({ settledById: id }) => id === participantId)
      ) {
        return rejectChange(
          400,
          "結算代表人不能再歸屬其他人，也不能有自己的被歸屬成員",
        );
      }
    }
  }

  await updateParticipant(pool, trip.id, participantId, name, settledById);

  return { trip: await updatedTrip(scope) };
}

export async function removeParticipant(
  scope: LockedTrip,
  participantId: string,
): Promise<ChangeResult> {
  const { db: pool, trip } = scope;
  if (trip.archivedAt) {
    return { archived: true };
  }

  if (!participantExists(trip, participantId)) {
    return rejectChange(404, "找不到參與者");
  }
  const deletionBlock = participantDeletionBlock(trip, participantId);
  if (deletionBlock === "last-participant") {
    return rejectChange(400, "至少需要一位參與者");
  }
  if (deletionBlock === "expense") {
    return rejectChange(409, "參與者已有支出，不能刪除");
  }
  if (deletionBlock === "payment") {
    return rejectChange(409, "參與者已有付款紀錄，不能刪除");
  }

  await deleteParticipant(pool, trip.id, participantId);

  return { trip: await updatedTrip(scope) };
}

async function addParticipant(pool: Queryable, tripId: string, name: string) {
  await pool.query(
    `INSERT INTO participants (id, trip_id, name, created_at)
         VALUES ($1, $2, $3, $4)`,
    [makeId("participant"), tripId, name, nowIso()],
  );
}
async function updateParticipant(
  pool: Queryable,
  tripId: string,
  participantId: string,
  name: string,
  settledById: string | null,
) {
  await pool.query(
    "UPDATE participants SET name = $1, settled_by_id = $2 WHERE trip_id = $3 AND id = $4",
    [name, settledById, tripId, participantId],
  );
}
async function deleteParticipant(
  pool: Queryable,
  tripId: string,
  participantId: string,
) {
  await pool.query("DELETE FROM participants WHERE trip_id = $1 AND id = $2", [
    tripId,
    participantId,
  ]);
}
