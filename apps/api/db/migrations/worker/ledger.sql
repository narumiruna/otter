-- One Ledger owns one trip. The latest full projection supersedes earlier
-- deliveries. Keep the version and last name operation even after deletion.
CREATE TABLE trip_outbox (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  trip_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  operation_id TEXT,
  pending INTEGER NOT NULL CHECK (pending IN (0, 1))
) STRICT;

-- A recovery check and a mutation compete to insert the same operation ID.
CREATE TABLE ledger_name_operations (
  operation_id TEXT PRIMARY KEY,
  committed INTEGER NOT NULL CHECK (committed IN (0, 1))
) STRICT;
