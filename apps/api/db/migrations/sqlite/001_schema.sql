-- The host runs this migration in one transaction. A TripLedger stores only
-- member profiles in users; password hashes stay in the AccountRegistry.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
) STRICT;
CREATE INDEX sessions_user_id_idx ON sessions(user_id);
CREATE INDEX sessions_expires_at_idx ON sessions(expires_at);

CREATE TABLE passkeys (
  credential_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key BLOB NOT NULL,
  counter INTEGER NOT NULL CHECK (counter >= 0),
  transports TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(transports) AND json_type(transports) = 'array'),
  device_type TEXT NOT NULL CHECK (device_type IN ('singleDevice', 'multiDevice')),
  backed_up INTEGER NOT NULL CHECK (backed_up IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_used_at TEXT
) STRICT;
CREATE INDEX passkeys_user_id_idx ON passkeys(user_id);
CREATE TRIGGER passkeys_insert_transports BEFORE INSERT ON passkeys BEGIN
  SELECT RAISE(ABORT, 'Invalid passkey transports') FROM json_each(NEW.transports) WHERE type <> 'text';
END;
CREATE TRIGGER passkeys_update_transports BEFORE UPDATE OF transports ON passkeys BEGIN
  SELECT RAISE(ABORT, 'Invalid passkey transports') FROM json_each(NEW.transports) WHERE type <> 'text';
END;

CREATE TABLE passkey_challenges (
  id TEXT PRIMARY KEY,
  challenge TEXT NOT NULL,
  ceremony TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((ceremony = 'registration' AND user_id IS NOT NULL) OR
         (ceremony = 'authentication' AND user_id IS NULL))
) STRICT;
CREATE INDEX passkey_challenges_expires_at_idx ON passkey_challenges(expires_at);
CREATE UNIQUE INDEX passkey_registration_challenges_user_id_idx
  ON passkey_challenges(user_id) WHERE ceremony = 'registration';

CREATE TABLE passkey_signup_challenges (
  id TEXT PRIMARY KEY,
  challenge TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;
CREATE INDEX passkey_signup_challenges_expires_at_idx ON passkey_signup_challenges(expires_at);

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;
CREATE INDEX api_tokens_user_id_idx ON api_tokens(user_id, created_at DESC);
CREATE INDEX api_tokens_active_hash_idx ON api_tokens(token_hash, expires_at) WHERE revoked_at IS NULL;

CREATE TABLE device_authorizations (
  id TEXT PRIMARY KEY,
  device_code_hash TEXT NOT NULL UNIQUE,
  user_code TEXT NOT NULL UNIQUE CHECK (
    user_code GLOB '????-????' AND length(replace(user_code, '-', '')) = 8
      AND user_code NOT GLOB '*[^A-Z2-9-]*'
  ),
  client_name TEXT NOT NULL CHECK (length(client_name) BETWEEN 1 AND 80),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  approved_by_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  approved_at TEXT,
  consumed_at TEXT
) STRICT;
CREATE INDEX device_authorizations_user_code_idx ON device_authorizations(user_code, expires_at);
CREATE INDEX device_authorizations_expiry_idx ON device_authorizations(expires_at);

CREATE TABLE user_ai_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (length(provider) > 0),
  model TEXT NOT NULL CHECK (length(model) > 0),
  thinking_level TEXT NOT NULL CHECK (
    thinking_level IN ('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max')
  )
) STRICT;

CREATE TABLE user_ai_credentials (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('oauth', 'api_key')),
  encrypted_credential BLOB NOT NULL,
  PRIMARY KEY (user_id, provider)
) STRICT;

CREATE TABLE trips (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  base_currency TEXT NOT NULL CHECK (base_currency IN ('TWD','JPY','USD','EUR','SGD','GBP','AUD','CAD','KRW')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  archived_at TEXT,
  allow_api_writes INTEGER NOT NULL DEFAULT 0 CHECK (allow_api_writes IN (0, 1)),
  visa_settlement_enabled INTEGER NOT NULL DEFAULT 0 CHECK (visa_settlement_enabled IN (0, 1)),
  visa_settlement_currency TEXT CHECK (visa_settlement_currency IN ('TWD','JPY','USD','EUR','SGD','GBP','AUD','CAD','KRW')),
  CHECK (NOT visa_settlement_enabled OR visa_settlement_currency IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX trips_owner_name_idx ON trips(owner_id, lower(trim(name)));
CREATE INDEX trips_owner_archived_idx ON trips(owner_id, archived_at);

CREATE TABLE trip_members (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'editor')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (trip_id, user_id)
) STRICT;
CREATE INDEX trip_members_user_id_idx ON trip_members(user_id);

CREATE TABLE trip_share_links (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  revoked_at TEXT,
  expires_at TEXT,
  mode TEXT NOT NULL DEFAULT 'readonly' CHECK (mode IN ('readonly', 'signed-in-edit', 'anyone-edit')),
  guest_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  token TEXT CHECK (length(token) = 43 AND token NOT GLOB '*[^A-Za-z0-9_-]*')
) STRICT;
CREATE INDEX trip_share_links_trip_id_idx ON trip_share_links(trip_id);
CREATE INDEX trip_share_links_active_idx ON trip_share_links(token_hash, revoked_at, expires_at);
CREATE UNIQUE INDEX trip_share_links_guest_user_id_idx ON trip_share_links(guest_user_id) WHERE guest_user_id IS NOT NULL;

CREATE TABLE participants (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  -- Clear only settled_by_id on delete. The second key prevents cross-trip references.
  settled_by_id TEXT REFERENCES participants(id) ON DELETE SET NULL CHECK (settled_by_id <> id),
  UNIQUE (trip_id, id),
  FOREIGN KEY (trip_id, settled_by_id) REFERENCES participants(trip_id, id)
) STRICT;
CREATE INDEX participants_settled_by_idx ON participants(settled_by_id);
CREATE INDEX participants_trip_order_idx ON participants(trip_id, created_at, id);

CREATE TABLE trip_exchange_rates (
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  currency TEXT NOT NULL CHECK (currency IN ('TWD','JPY','USD','EUR','SGD','GBP','AUD','CAD','KRW')),
  rate_to_base REAL NOT NULL CHECK (rate_to_base >= 0.00000001 AND rate_to_base < 10000000000),
  PRIMARY KEY (trip_id, currency)
) STRICT;

CREATE TABLE rate_cutover_baselines (
  trip_id TEXT PRIMARY KEY REFERENCES trips(id) ON DELETE CASCADE,
  base_currency TEXT NOT NULL CHECK (base_currency IN ('TWD','JPY','USD','EUR','SGD','GBP','AUD','CAD','KRW')),
  rates TEXT NOT NULL CHECK (json_valid(rates) AND json_type(rates) = 'object' AND
    CAST(json_extract(rates, '$.' || base_currency) AS TEXT) IS '1'),
  captured_at TEXT NOT NULL
) STRICT;

CREATE TABLE expenses (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  description TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 120),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (currency IN ('TWD','JPY','USD','EUR','SGD','GBP','AUD','CAD','KRW')),
  paid_by_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expense_date TEXT NOT NULL DEFAULT CURRENT_DATE CHECK (date(expense_date, '+0 days') IS expense_date),
  category TEXT NOT NULL DEFAULT '其他' CHECK (length(category) BETWEEN 1 AND 24),
  tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags) AND json_type(tags) = 'array' AND json_array_length(tags) <= 10),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  exchange_rate TEXT CHECK (exchange_rate IS NULL OR json_valid(exchange_rate)),
  visa_exchange_rate TEXT CHECK (visa_exchange_rate IS NULL OR coalesce((
    json_valid(visa_exchange_rate) AND json_type(visa_exchange_rate) = 'object' AND
    visa_exchange_rate ->> 'sourceCurrency' = currency AND
    visa_exchange_rate ->> 'date' = expense_date AND
    visa_exchange_rate ->> 'targetCurrency' IN ('TWD','JPY','USD','EUR','SGD','GBP','AUD','CAD','KRW') AND
    json_type(visa_exchange_rate, '$.rate') IN ('integer', 'real') AND
    visa_exchange_rate ->> 'rate' > 0 AND
    (currency <> visa_exchange_rate ->> 'targetCurrency' OR visa_exchange_rate ->> 'rate' = 1) AND
    visa_exchange_rate ->> 'fetchedAt' IS NOT NULL
  ), 0)),
  exchange_rate_bridge TEXT CHECK (exchange_rate_bridge IS NULL OR json_valid(exchange_rate_bridge)),
  UNIQUE (trip_id, id),
  FOREIGN KEY (trip_id, paid_by_id) REFERENCES participants(trip_id, id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX expenses_trip_order_idx ON expenses(trip_id, created_at, id);
CREATE INDEX expenses_payer_idx ON expenses(trip_id, paid_by_id);

CREATE TRIGGER expenses_insert_tags BEFORE INSERT ON expenses WHEN NEW.tags <> '[]' BEGIN
  SELECT CASE WHEN max(type <> 'text') OR length(group_concat(value)) > 249
    THEN RAISE(ABORT, 'Invalid expense tags') END FROM json_each(NEW.tags);
END;
CREATE TRIGGER expenses_update_tags BEFORE UPDATE OF tags ON expenses BEGIN
  SELECT CASE WHEN max(type <> 'text') OR length(group_concat(value)) > 249
    THEN RAISE(ABORT, 'Invalid expense tags') END FROM json_each(NEW.tags);
END;

CREATE TABLE expense_participants (
  expense_id TEXT NOT NULL,
  trip_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  share_minor INTEGER CHECK (share_minor > 0),
  PRIMARY KEY (expense_id, participant_id),
  UNIQUE (expense_id, position),
  FOREIGN KEY (trip_id, expense_id) REFERENCES expenses(trip_id, id) ON DELETE CASCADE,
  FOREIGN KEY (trip_id, participant_id) REFERENCES participants(trip_id, id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX expense_participants_trip_id_idx ON expense_participants(trip_id, participant_id);

CREATE TABLE settlement_payments (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (currency IN ('TWD','JPY','USD','EUR','SGD','GBP','AUD','CAD','KRW')),
  paid_at TEXT NOT NULL CHECK (date(paid_at, '+0 days') IS paid_at),
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 160),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  exchange_rate TEXT CHECK (exchange_rate IS NULL OR json_valid(exchange_rate)),
  exchange_rate_bridge TEXT CHECK (exchange_rate_bridge IS NULL OR json_valid(exchange_rate_bridge)),
  CHECK (from_id <> to_id),
  FOREIGN KEY (trip_id, from_id) REFERENCES participants(trip_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (trip_id, to_id) REFERENCES participants(trip_id, id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX settlement_payments_trip_order_idx ON settlement_payments(trip_id, paid_at, created_at, id);

-- Apply the same saved-rate rules to both tables and to their bridges. Each
-- trigger checks only the changed record. A bridge starts at the saved base.
CREATE VIEW invalid_saved_rates AS
WITH rates(kind, id, currency, record_date, rate, bridge) AS (
  SELECT 'expense', id, currency, expense_date, exchange_rate, 0 FROM expenses
  UNION ALL
  SELECT 'expense', id, exchange_rate ->> 'baseCurrency', expense_date, exchange_rate_bridge, 1 FROM expenses
  UNION ALL
  SELECT 'payment', id, currency, paid_at, exchange_rate, 0 FROM settlement_payments
  UNION ALL
  SELECT 'payment', id, exchange_rate ->> 'baseCurrency', paid_at, exchange_rate_bridge, 1 FROM settlement_payments
)
SELECT kind, id FROM rates WHERE rate IS NOT NULL AND NOT coalesce((
  json_type(rate) = 'object' AND (NOT bridge OR rate ->> 'sourceCurrency' = currency) AND
  rate ->> 'baseCurrency' IN ('TWD','JPY','USD','EUR','SGD','GBP','AUD','CAD','KRW') AND
  json_type(rate, '$.rateToBase') IN ('integer', 'real') AND
  rate ->> 'rateToBase' > 0 AND rate ->> 'rateToBase' < 1e308 AND
  (rate ->> 'baseCurrency' <> currency OR rate ->> 'rateToBase' = 1) AND
  CASE rate ->> 'source'
    WHEN 'visa' THEN rate ->> 'provider' = 'VISA' AND rate ->> 'rateType' = 'visa' AND
      rate ->> 'date' = record_date AND json_type(rate, '$.fetchedAt') = 'text' AND
      rate ->> 'fetchedAt' GLOB '????-??-??T*' AND julianday(rate ->> 'fetchedAt') IS NOT NULL
    WHEN 'bank' THEN rate ->> 'provider' = 'BANK_OF_TAIWAN' AND rate ->> 'rateType' = 'spotMid' AND
      json_type(rate, '$.fetchedAt') = 'text' AND julianday(rate ->> 'fetchedAt') IS NOT NULL
    ELSE rate ->> 'source' IN ('custom','fixed','legacy') AND
      json_type(rate, '$.provider') IS NULL AND json_type(rate, '$.rateType') IS NULL AND
      json_type(rate, '$.fetchedAt') IS NULL
  END
), 0);

CREATE TRIGGER expenses_insert_rates AFTER INSERT ON expenses BEGIN
  SELECT RAISE(ABORT, 'Invalid expense rate') FROM invalid_saved_rates WHERE kind = 'expense' AND id = NEW.id;
END;
CREATE TRIGGER expenses_update_rates AFTER UPDATE OF currency, expense_date, exchange_rate, exchange_rate_bridge ON expenses BEGIN
  SELECT RAISE(ABORT, 'Invalid expense rate') FROM invalid_saved_rates WHERE kind = 'expense' AND id = NEW.id;
END;
CREATE TRIGGER payments_insert_rates AFTER INSERT ON settlement_payments BEGIN
  SELECT RAISE(ABORT, 'Invalid payment rate') FROM invalid_saved_rates WHERE kind = 'payment' AND id = NEW.id;
END;
CREATE TRIGGER payments_update_rates AFTER UPDATE OF currency, paid_at, exchange_rate, exchange_rate_bridge ON settlement_payments BEGIN
  SELECT RAISE(ABORT, 'Invalid payment rate') FROM invalid_saved_rates WHERE kind = 'payment' AND id = NEW.id;
END;

CREATE TABLE receipt_attachments (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL,
  expense_id TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  -- The Worker stores the image in R2 and omits data. Node stores the image here.
  data BLOB NOT NULL DEFAULT X'' CHECK (length(data) <= 5242880),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  FOREIGN KEY (trip_id, expense_id) REFERENCES expenses(trip_id, id) ON DELETE CASCADE
) STRICT;
CREATE INDEX receipt_attachments_trip_id_idx ON receipt_attachments(trip_id);

-- Deleting an expense must not delete its revisions or its replay key.
CREATE TABLE expense_revisions (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  expense_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  action TEXT NOT NULL CHECK (action IN ('baseline', 'created', 'updated', 'deleted', 'restored')),
  source TEXT NOT NULL CHECK (source IN (
    'expense', 'csv_import', 'backup_restore', 'participant_merge', 'receipt',
    'development_seed', 'migration', 'version_restore', 'visa_settlement'
  )),
  actor TEXT CHECK (actor IS NULL OR json_valid(actor)),
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot) AND snapshot ->> 'schemaVersion' IS 1),
  UNIQUE (trip_id, expense_id, version)
) STRICT;
CREATE INDEX expense_revisions_page_idx ON expense_revisions(trip_id, recorded_at DESC, id DESC);
CREATE INDEX expense_revisions_expense_page_idx ON expense_revisions(trip_id, expense_id, recorded_at DESC, id DESC);

CREATE TABLE expense_create_operations (
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL COLLATE NOCASE CHECK (
    operation_id GLOB '????????-????-????-????-????????????' AND
    length(replace(operation_id, '-', '')) = 32 AND operation_id NOT GLOB '*[^A-Fa-f0-9-]*'
  ),
  request_hash TEXT NOT NULL,
  expense_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (trip_id, user_id, operation_id)
) STRICT;
CREATE INDEX expense_create_operations_user_idx ON expense_create_operations(user_id);
