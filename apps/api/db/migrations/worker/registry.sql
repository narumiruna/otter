-- A null owner and name keep the version after deletion.
CREATE TABLE indexed_trips (
  trip_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL CHECK (version > 0),
  owner_id TEXT,
  name TEXT,
  name_key TEXT,
  CHECK ((owner_id IS NULL) = (name IS NULL) AND (name IS NULL) = (name_key IS NULL))
) STRICT;
CREATE UNIQUE INDEX indexed_owner_name ON indexed_trips(owner_id, name_key);

CREATE TABLE indexed_members (
  trip_id TEXT NOT NULL REFERENCES indexed_trips(trip_id),
  user_id TEXT NOT NULL,
  PRIMARY KEY (trip_id, user_id)
) STRICT;
CREATE INDEX indexed_member_trips ON indexed_members(user_id, trip_id);

CREATE TABLE indexed_shares (
  token_hash TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES indexed_trips(trip_id)
) STRICT;
CREATE INDEX indexed_trip_shares ON indexed_shares(trip_id);

-- A rename keeps the committed name until the Ledger confirms the change.
-- Retain closed operation IDs so a delayed retry cannot reopen a claim.
CREATE TABLE trip_name_reservations (
  operation_id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'cancelled'))
) STRICT;
CREATE UNIQUE INDEX pending_trip ON trip_name_reservations(trip_id)
  WHERE status = 'pending';
CREATE UNIQUE INDEX pending_owner_name ON trip_name_reservations(owner_id, name_key)
  WHERE status = 'pending';
CREATE INDEX pending_expiry ON trip_name_reservations(expires_at)
  WHERE status = 'pending';

CREATE VIEW trip_name_claims AS
  SELECT trip_id, owner_id, name, name_key FROM indexed_trips WHERE owner_id IS NOT NULL
  UNION ALL
  SELECT trip_id, owner_id, name, name_key FROM trip_name_reservations WHERE status = 'pending';
