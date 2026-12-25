type Binding = string | number | null;
type Row = Record<string, unknown>;

// The subset of SqlStorage that the index uses. The caller runs each mutation
// in a synchronous transaction on the corresponding Durable Object.
export type Sql = {
  exec(query: string, ...bindings: Binding[]): { toArray(): Row[] };
};

export type Projection = {
  tripId: string;
  version: number;
  operationId?: string;
  trip: {
    ownerId: string;
    name: string;
    memberIds: string[];
    shareHashes: string[];
  } | null;
};

export type Reservation = {
  operationId: string;
  tripId: string;
  ownerId: string;
  name: string;
  expiresAt: number;
};

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("Expected SQLite text");
  return value;
}

function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error("Expected a safe SQLite integer");
  }
  return value;
}

function rows(sql: Sql, query: string, ...bindings: Binding[]) {
  return sql.exec(query, ...bindings).toArray();
}

export class TripIndex {
  private readonly sql: Sql;

  constructor(sql: Sql) {
    this.sql = sql;
  }

  names(ownerId: string): string[] {
    return rows(
      this.sql,
      "SELECT DISTINCT name FROM trip_name_claims WHERE owner_id = ? ORDER BY name",
      ownerId,
    ).map((row) => text(row.name));
  }

  nameLookup(ownerId: string, name: string): string | undefined {
    const [row] = rows(
      this.sql,
      `SELECT trip_id FROM trip_name_claims
       WHERE owner_id = ? AND name_key = ? LIMIT 1`,
      ownerId,
      name.trim().toLowerCase(),
    );
    return row && text(row.trip_id);
  }

  private reservation(operationId: string) {
    return rows(
      this.sql,
      `SELECT trip_id, owner_id, name, status FROM trip_name_reservations
       WHERE operation_id = ?`,
      operationId,
    )[0];
  }

  reserve(
    operationId: string,
    tripId: string,
    ownerId: string,
    name: string,
  ): boolean {
    const existing = this.reservation(operationId);
    if (existing) {
      return (
        existing.status !== "cancelled" &&
        existing.trip_id === tripId &&
        existing.owner_id === ownerId &&
        existing.name === name
      );
    }
    const claimed = this.nameLookup(ownerId, name);
    if (claimed !== undefined && claimed !== tripId) return false;

    // Serialize name changes for a single trip, including case-only renames.
    const inserted = rows(
      this.sql,
      `INSERT INTO trip_name_reservations
         (operation_id, trip_id, owner_id, name, name_key, expires_at, status)
       SELECT ?, ?, ?, ?, ?, ?, 'pending'
       WHERE NOT EXISTS (SELECT 1 FROM indexed_trips WHERE trip_id = ? AND owner_id <> ?)
       ON CONFLICT DO NOTHING RETURNING operation_id`,
      operationId,
      tripId,
      ownerId,
      name,
      name.trim().toLowerCase(),
      Date.now() + 60_000,
      tripId,
      ownerId,
    );
    return inserted.length === 1;
  }

  pending(): Reservation[] {
    return rows(
      this.sql,
      `SELECT operation_id, trip_id, owner_id, name, expires_at FROM trip_name_reservations
       WHERE status = 'pending' ORDER BY expires_at`,
    ).map((row) => ({
      operationId: text(row.operation_id),
      tripId: text(row.trip_id),
      ownerId: text(row.owner_id),
      name: text(row.name),
      expiresAt: integer(row.expires_at),
    }));
  }

  // Only cancel directly if the operation was never sent to the Ledger.
  cancel(operationId: string): void {
    this.sql.exec(
      `UPDATE trip_name_reservations SET status = 'cancelled'
       WHERE operation_id = ? AND status = 'pending'`,
      operationId,
    );
  }

  // Expiry starts recovery; it never releases the name. Pass only the result
  // of LedgerOutbox.recover, which prevents a later commit in that Ledger.
  reconcile(operationId: string, event: Projection | undefined): void {
    const claim = this.reservation(operationId);
    if (claim?.status !== "pending") return;
    if (event) {
      if (event.tripId !== claim.trip_id)
        throw new Error("Wrong Ledger for reservation");
      this.apply(event);
    }
    this.cancel(operationId);
  }

  apply(event: Projection): void {
    const { tripId, version, trip, operationId } = event;
    const [previous] = rows(
      this.sql,
      "SELECT version FROM indexed_trips WHERE trip_id = ?",
      tripId,
    );
    if (previous && integer(previous.version) >= version) return;

    if (trip) {
      const claimed = this.nameLookup(trip.ownerId, trip.name);
      if (claimed !== undefined && claimed !== tripId)
        throw new Error("Trip name conflict");
    }
    if (operationId !== undefined) {
      const claim = this.reservation(operationId);
      // No claim exists when rebuilding the index from current Ledger state.
      if (
        claim &&
        (claim.trip_id !== tripId ||
          claim.status === "cancelled" ||
          (trip &&
            (claim.owner_id !== trip.ownerId || claim.name !== trip.name)))
      ) {
        throw new Error("Invalid trip name reservation");
      }
      this.sql.exec(
        `UPDATE trip_name_reservations SET status = 'committed'
         WHERE operation_id = ? AND status = 'pending'`,
        operationId,
      );
    }

    this.sql.exec(
      `INSERT INTO indexed_trips (trip_id, version, owner_id, name, name_key) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (trip_id) DO UPDATE SET
         version = excluded.version, owner_id = excluded.owner_id, name = excluded.name, name_key = excluded.name_key`,
      tripId,
      version,
      trip?.ownerId ?? null,
      trip?.name ?? null,
      trip?.name.trim().toLowerCase() ?? null,
    );
    this.sql.exec("DELETE FROM indexed_members WHERE trip_id = ?", tripId);
    this.sql.exec("DELETE FROM indexed_shares WHERE trip_id = ?", tripId);
    if (!trip) return;
    this.sql.exec(
      `INSERT INTO indexed_members (trip_id, user_id)
       SELECT ?, value FROM json_each(?)`,
      tripId,
      JSON.stringify([...new Set([trip.ownerId, ...trip.memberIds])]),
    );
    this.sql.exec(
      `INSERT INTO indexed_shares (trip_id, token_hash)
       SELECT ?, value FROM json_each(?)`,
      tripId,
      JSON.stringify(trip.shareHashes),
    );
  }

  // Neither lookup grants access. The Ledger must recheck permissions and links.
  memberIds(tripId: string): string[] {
    return rows(
      this.sql,
      "SELECT user_id FROM indexed_members WHERE trip_id = ?",
      tripId,
    ).map((row) => text(row.user_id));
  }
  owner(tripId: string): string | undefined {
    const [row] = rows(
      this.sql,
      "SELECT owner_id FROM indexed_trips WHERE trip_id = ? AND owner_id IS NOT NULL",
      tripId,
    );
    return row && text(row.owner_id);
  }
  candidates(userId: string): string[] {
    return rows(
      this.sql,
      "SELECT trip_id FROM indexed_members WHERE user_id = ? ORDER BY trip_id",
      userId,
    ).map((row) => text(row.trip_id));
  }

  lookup(hash: string): string | undefined {
    const [row] = rows(
      this.sql,
      "SELECT trip_id FROM indexed_shares WHERE token_hash = ?",
      hash,
    );
    return row && text(row.trip_id);
  }
}

export class LedgerOutbox {
  private readonly sql: Sql;

  constructor(sql: Sql) {
    this.sql = sql;
  }

  committed(operationId: string): boolean {
    const [row] = rows(
      this.sql,
      "SELECT committed FROM ledger_name_operations WHERE operation_id = ?",
      operationId,
    );
    return row?.committed === 1;
  }

  // Call in the mutation transaction. Let errors roll back the whole mutation.
  record(tripId: string, operationId?: string): void {
    if (operationId !== undefined) {
      const inserted = rows(
        this.sql,
        `INSERT INTO ledger_name_operations (operation_id, committed) VALUES (?, 1)
         ON CONFLICT DO NOTHING RETURNING operation_id`,
        operationId,
      );
      if (!inserted.length) throw new Error("Trip operation already closed");
    }
    // Carry the last name operation through unrelated writes until delivery.
    const updated = rows(
      this.sql,
      `INSERT INTO trip_outbox (singleton, trip_id, version, operation_id, pending)
       VALUES (1, ?, 1, ?, 1)
       ON CONFLICT (singleton) DO UPDATE SET version = version + 1, pending = 1,
         operation_id = coalesce(excluded.operation_id, trip_outbox.operation_id)
       WHERE trip_outbox.trip_id = excluded.trip_id RETURNING version`,
      tripId,
      operationId ?? null,
    );
    if (!updated.length) throw new Error("Wrong trip for Ledger");
  }

  recover(operationId: string): Projection | undefined {
    this.sql.exec(
      `INSERT INTO ledger_name_operations (operation_id, committed) VALUES (?, 0)
       ON CONFLICT DO NOTHING`,
      operationId,
    );
    return this.current();
  }

  ack(version: number): void {
    this.sql.exec(
      "UPDATE trip_outbox SET pending = 0 WHERE version = ?",
      version,
    );
  }

  pending(): Projection | undefined {
    return this.snapshot(true);
  }

  current(): Projection | undefined {
    return this.snapshot(false);
  }

  private snapshot(onlyPending: boolean): Projection | undefined {
    const [row] = rows(
      this.sql,
      `SELECT o.trip_id, o.version, o.operation_id, t.owner_id, t.name
       FROM trip_outbox o LEFT JOIN trips t ON t.id = o.trip_id
       WHERE o.pending >= ?`,
      onlyPending ? 1 : 0,
    );
    if (!row) return undefined;
    const tripId = text(row.trip_id);
    const event: Projection = {
      tripId,
      version: integer(row.version),
      trip: null,
    };
    if (row.operation_id !== null) event.operationId = text(row.operation_id);
    if (row.owner_id !== null) {
      event.trip = {
        ownerId: text(row.owner_id),
        name: text(row.name),
        memberIds: rows(
          this.sql,
          "SELECT user_id FROM trip_members WHERE trip_id = ? ORDER BY user_id",
          tripId,
        ).map((member) => text(member.user_id)),
        shareHashes: rows(
          this.sql,
          `SELECT token_hash FROM trip_share_links WHERE trip_id = ? AND revoked_at IS NULL
           AND (expires_at IS NULL OR julianday(expires_at) > julianday('now')) ORDER BY token_hash`,
          tripId,
        ).map((link) => text(link.token_hash)),
      };
    }
    return event;
  }
}
