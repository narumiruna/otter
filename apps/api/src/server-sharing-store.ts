import crypto from "node:crypto";
import type {
  ShareMode,
  TripRole,
  TripShareLink,
} from "@narumitw/otter-contracts";
import {
  type Database,
  forUpdate,
  type Queryable,
  sqlNow,
} from "./database.js";
import { addTripEditor } from "./server-collaboration-store.js";
import {
  iso,
  type LoadedTrip,
  loadTripForUser,
  makeId,
  nowIso,
  withTransaction,
} from "./server-support.js";

export function generateShareToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashShareToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function verifyShareTokenHash(
  token: string,
  storedHash: string,
): boolean {
  const expected = Buffer.from(storedHash, "hex");
  const actual = Buffer.from(hashShareToken(token), "hex");
  return (
    expected.length === actual.length &&
    crypto.timingSafeEqual(expected, actual)
  );
}

type ShareRow = {
  trip_id: string;
  token_hash: string;
  mode: ShareMode;
  guest_user_id: string | null;
};

export async function activeShare(
  pool: Queryable,
  token: string,
): Promise<ShareRow | undefined> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
  const result = await pool.query<ShareRow>(
    `SELECT trip_id, token_hash, mode, guest_user_id FROM trip_share_links
     WHERE token_hash = $1 AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > ${sqlNow(pool)})`,
    [hashShareToken(token)],
  );
  const row = result.rows[0];
  return row && verifyShareTokenHash(token, row.token_hash) ? row : undefined;
}

export async function apiWritesDisabled(
  db: Queryable,
  userId: string,
  tripId: string,
): Promise<boolean> {
  const access = await db.query<{ allow_api_writes: boolean }>(
    `SELECT trips.allow_api_writes FROM trips
     JOIN trip_members ON trip_members.trip_id = trips.id
     WHERE trips.id = $1 AND trip_members.user_id = $2`,
    [tripId, userId],
  );

  return access.rows[0]?.allow_api_writes === false;
}

type ShareError = { status: 400 | 403 | 404; error: string };

async function shareOwnerError(
  db: Queryable,
  userId: string,
  tripId: string,
): Promise<ShareError | undefined> {
  const access = await db.query<{ role: TripRole }>(
    "SELECT role FROM trip_members WHERE trip_id = $1 AND user_id = $2",
    [tripId, userId],
  );
  if (!access.rows[0]) return { status: 404, error: "找不到旅行" };
  if (access.rows[0].role !== "owner")
    return { status: 403, error: "只有擁有者可管理分享連結" };
}

export async function recoverShareLinks(
  db: Queryable,
  userId: string,
  tripId: string,
  origin: string,
): Promise<{ shareLinks: TripShareLink[] } | ShareError> {
  const error = await shareOwnerError(db, userId, tripId);
  if (error) return error;
  // Keep recoverable secrets out of the generic trip loader and payload.
  const result = await db.query<{
    id: string;
    mode: ShareMode;
    created_at: Date | string;
    revoked_at: Date | string | null;
    expires_at: Date | string | null;
    token: string | null;
  }>(
    `SELECT id, mode, created_at, revoked_at, expires_at,
            CASE WHEN revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ${sqlNow(db)})
                 THEN token END AS token
     FROM trip_share_links WHERE trip_id = $1
     ORDER BY created_at DESC, id`,
    [tripId],
  );
  const shareLinks: TripShareLink[] = result.rows.map((row) => ({
    id: row.id,
    mode: row.mode,
    createdAt: iso(row.created_at),
    revokedAt: row.revoked_at ? iso(row.revoked_at) : null,
    expiresAt: row.expires_at ? iso(row.expires_at) : null,
    ...(row.token
      ? {
          url: `${origin}/share/${row.token}`,
        }
      : {}),
  }));

  return { shareLinks };
}

async function lockTrip(db: Queryable, tripId: string) {
  await db.query(`SELECT id FROM trips WHERE id = $1${forUpdate(db)}`, [
    tripId,
  ]);
}

async function insertShare(db: Queryable, tripId: string, mode: ShareMode) {
  const token = generateShareToken();
  const linkId = makeId("share");
  const guestId = mode === "anyone-edit" ? makeId("guest") : null;
  if (guestId) {
    await db.query(
      `INSERT INTO users (id, name, username, created_at)
       VALUES ($1, 'Link editor', $2, $3)`,
      [guestId, guestId, nowIso()],
    );
    await addTripEditor(db, tripId, guestId);
  }
  await db.query(
    `INSERT INTO trip_share_links (id, trip_id, token_hash, mode, guest_user_id, created_at, token)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [linkId, tripId, hashShareToken(token), mode, guestId, nowIso(), token],
  );
  return { linkId, token };
}

async function revokeShare(db: Queryable, tripId: string, linkId: string) {
  const result = await db.query<{ guest_user_id: string | null }>(
    `UPDATE trip_share_links SET revoked_at = $1, token = NULL
     WHERE id = $2 AND trip_id = $3 AND revoked_at IS NULL
     RETURNING guest_user_id`,
    [nowIso(), linkId, tripId],
  );
  const guestId = result.rows[0]?.guest_user_id;
  if (guestId) await db.query("DELETE FROM users WHERE id = $1", [guestId]);
  return result.rowCount === 1;
}

type ShareChange =
  | { action: "create"; mode: ShareMode | null }
  | { action: "revoke"; linkId: string };

export function changeShareLink(
  pool: Database,
  userId: string,
  tripId: string,
  change: ShareChange,
): Promise<
  { trip: LoadedTrip; created?: { linkId: string; token: string } } | ShareError
> {
  return withTransaction(pool, async (db) => {
    await lockTrip(db, tripId);
    const error = await shareOwnerError(db, userId, tripId);
    if (error) return error;
    let created: { linkId: string; token: string } | undefined;
    if (change.action === "create") {
      if (!change.mode) {
        return { status: 400, error: "分享連結權限格式錯誤" } as const;
      }
      created = await insertShare(db, tripId, change.mode);
    } else if (!(await revokeShare(db, tripId, change.linkId))) {
      return { status: 404, error: "找不到可撤銷的分享連結" } as const;
    }
    const trip = await loadTripForUser(db, userId, tripId);
    if (!trip) throw new Error("Trip disappeared after share link change");
    return { trip, created };
  });
}

export function joinShareLink(
  pool: Database,
  userId: string,
  token: string,
): Promise<string | undefined> {
  return withTransaction(pool, async (db) => {
    const link = await activeShare(db, token);
    if (link?.mode !== "signed-in-edit") return undefined;
    await lockTrip(db, link.trip_id);
    // Revocation uses the same lock. Recheck before adding the member.
    const active = await activeShare(db, token);
    if (active?.mode !== "signed-in-edit" || active.trip_id !== link.trip_id)
      return undefined;
    await addTripEditor(db, link.trip_id, userId);
    return link.trip_id;
  });
}
