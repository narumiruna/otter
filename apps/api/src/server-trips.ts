import {
  type Database,
  forUpdate,
  type Queryable,
  withTransaction,
} from "./database.js";
import {
  currencyFromDb,
  iso,
  type LoadedTrip,
  lockTripNamesForUser,
  makeId,
  tripNameExistsForUser,
} from "./server-support.js";

type TripSummaryRow = {
  id: string;
  name: string;
  base_currency: string;
  archived_at: Date | string | null;
  created_at: Date | string;
  participant_count: string | number;
  expense_count: string | number;
};

export async function tripSummaries(pool: Queryable, userId: string) {
  const result = await pool.query<TripSummaryRow>(
    `SELECT trips.id,
                trips.name,
                trips.base_currency,
                trips.archived_at,
                trips.created_at,
                (SELECT COUNT(*) FROM participants WHERE trip_id = trips.id) AS participant_count,
                (SELECT COUNT(*) FROM expenses WHERE trip_id = trips.id) AS expense_count
         FROM trips
         JOIN trip_members ON trip_members.trip_id = trips.id
         WHERE trip_members.user_id = $1
         ORDER BY trips.created_at, trips.id`,
    [userId],
  );

  const trips = result.rows.map((row) => ({
    archivedAt: row.archived_at ? iso(row.archived_at) : null,
    baseCurrency: currencyFromDb(row.base_currency),
    createdAt: iso(row.created_at),
    expenseCount: Number(row.expense_count),
    id: row.id,
    name: row.name,
    participantCount: Number(row.participant_count),
  }));
  return trips;
}

export function createTrip(pool: Database, trip: LoadedTrip) {
  const { name, createdAt } = trip;
  const ownerParticipant = trip.participants[0];
  return withTransaction(pool, async (client) => {
    await lockTripNamesForUser(client, trip.ownerId);
    if (await tripNameExistsForUser(client, trip.ownerId, name)) return false;
    client.ensureMemberReference?.(trip.ownerId);
    await client.query(
      `INSERT INTO trips (id, owner_id, name, base_currency, created_at, visa_settlement_enabled, visa_settlement_currency)
           VALUES ($1, $2, $3, $4, $5, true, $4)`,
      [trip.id, trip.ownerId, trip.name, trip.baseCurrency, trip.createdAt],
    );
    await client.query(
      `INSERT INTO trip_members (id, trip_id, user_id, role, created_at)
           VALUES ($1, $2, $3, 'owner', $4)`,
      [makeId("member"), trip.id, trip.ownerId, createdAt],
    );
    await client.query(
      `INSERT INTO participants (id, trip_id, name, created_at)
           VALUES ($1, $2, $3, $4)`,
      [ownerParticipant.id, trip.id, ownerParticipant.name, createdAt],
    );
    return true;
  });
}

export function deleteTrip(
  pool: Database,
  tripId: string,
  userId: string,
  apiToken: boolean,
) {
  return withTransaction(pool, async (client) => {
    const lockedTrip = await client.query<{
      id: string;
      allow_api_writes: boolean;
    }>(
      `SELECT id, allow_api_writes FROM trips WHERE id = $1 AND owner_id = $2${forUpdate(client)}`,
      [tripId, userId],
    );
    if (lockedTrip.rowCount === 0) {
      return lockedTrip;
    }
    if (apiToken && !lockedTrip.rows[0].allow_api_writes) {
      return null;
    }

    await client.query("DELETE FROM settlement_payments WHERE trip_id = $1", [
      tripId,
    ]);
    await client.query("DELETE FROM expense_participants WHERE trip_id = $1", [
      tripId,
    ]);
    await client.query("DELETE FROM expenses WHERE trip_id = $1", [tripId]);
    await client.query("DELETE FROM participants WHERE trip_id = $1", [tripId]);
    // Remove capability-only users before cascading the trip's share links.
    await client.query(
      `DELETE FROM users WHERE id IN
           (SELECT guest_user_id FROM trip_share_links WHERE trip_id = $1 AND guest_user_id IS NOT NULL)`,
      [tripId],
    );
    return client.query("DELETE FROM trips WHERE id = $1", [tripId]);
  });
}
