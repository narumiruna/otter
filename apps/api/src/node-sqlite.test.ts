import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { expect, onTestFinished, test } from "vitest";
import {
  migrateSqlite,
  openSqlite,
  sqliteMigrationsDirectory,
} from "./node-sqlite.js";

function databasePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "otter-sqlite-"));
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  return join(dir, "test.sqlite");
}

function connect(path?: string): DatabaseSync {
  const db = path ? openSqlite(path) : new DatabaseSync(":memory:");
  onTestFinished(() => {
    if (db.isOpen) db.close();
  });
  return db;
}

function ledger(path?: string) {
  const db = connect(path);
  expect(migrateSqlite(db)).toBe(4);
  db.exec(`
    INSERT INTO users (id, name, username) VALUES ('u','User','owner'), ('v','Other','other');
    INSERT INTO trips (id, owner_id, name, base_currency) VALUES ('t','u','Trip','TWD'), ('s','v','Trip','USD');
    INSERT INTO participants (id, trip_id, name) VALUES
      ('a','t','Amy'), ('b','t','Ben'), ('c','t','Chris'), ('d','t','Dee'), ('x','s','X');
    INSERT INTO expenses (id, trip_id, description, amount_minor, currency, paid_by_id, created_at, expense_date)
      VALUES ('e','t','Breakfast',153,'JPY','b','2026-02-11T12:00:00.000Z','2026-02-11');
    INSERT INTO expense_participants (expense_id, trip_id, participant_id, position)
      VALUES ('e','t','a',1), ('e','t','c',0);
  `);
  return db;
}

function snapshot(db: DatabaseSync): unknown {
  const row = db
    .prepare("SELECT * FROM expense_snapshots WHERE id = 'e'")
    .get();
  assert.ok(row && typeof row.snapshot === "string");
  expect(row).toMatchObject({
    id: "e",
    trip_id: "t",
    created_at: "2026-02-11T12:00:00.000Z",
    version: 1,
  });
  return JSON.parse(row.snapshot);
}

test("finds SQL for tsx, the compiled server, and the compiled migration script", () => {
  expect(sqliteMigrationsDirectory("/api/src")).toBe(
    "/api/db/migrations/sqlite",
  );
  expect(sqliteMigrationsDirectory("/api/dist")).toBe(
    "/api/dist/db/migrations/sqlite",
  );
  expect(sqliteMigrationsDirectory("/api/dist/src")).toBe(
    "/api/dist/db/migrations/sqlite",
  );
});

test("migration command creates a private database and reuses it without logging its path", () => {
  const path = databasePath();
  function migrate() {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        resolve(import.meta.dirname, "../scripts/migrate.ts"),
      ],
      {
        encoding: "utf8",
        env: { ...process.env, DATABASE_URL: `sqlite://${path}` },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain(path);
    return result.stdout;
  }
  expect(migrate()).toMatch(/created database file.*\nApplied 4 migration/);
  expect(statSync(path).mode & 0o077).toBe(0);
  expect(migrate()).toMatch(
    /opened existing database file.*\nNo pending migrations/,
  );
});

test("a failed v1 upgrade rolls back the view and version, then succeeds after repair", () => {
  const path = databasePath();
  const fixture = ledger(path);
  const before = snapshot(fixture);
  fixture.exec(`
    DROP TABLE site_settings;
    DROP INDEX users_single_admin_idx;
    ALTER TABLE users DROP COLUMN role;
    UPDATE users SET created_at = '2026-01-01T00:00:00.000Z';
    INSERT INTO users (id, name, username, created_at)
      VALUES ('guest','Link editor','guest','2025-01-01T00:00:00.000Z');
    INSERT INTO trip_share_links (id, trip_id, token_hash, mode, guest_user_id)
      VALUES ('link','t','hash','anyone-edit','guest');
    DROP VIEW expense_snapshots;
    PRAGMA user_version = 1;
    PRAGMA foreign_keys = OFF;
    INSERT INTO sessions VALUES ('stale', 'missing', '2030-01-01T00:00:00.000Z');`);
  fixture.close();
  const db = connect(path);
  expect(() => migrateSqlite(db)).toThrow(/integrity/);
  expect(db.isTransaction).toBe(false);
  expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
  expect(
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'expense_snapshots'")
      .get(),
  ).toBeUndefined();
  db.exec("DELETE FROM sessions WHERE id = 'stale'");
  expect(migrateSqlite(db)).toBe(3);
  expect(db.prepare("SELECT * FROM site_settings").all()).toEqual([
    { id: 1, public_registration_enabled: 1 },
  ]);
  expect(db.prepare("SELECT id, role FROM users ORDER BY id").all()).toEqual([
    { id: "guest", role: "user" },
    { id: "u", role: "admin" },
    { id: "v", role: "user" },
  ]);
  expect(() =>
    db.exec("UPDATE users SET role = 'admin' WHERE id = 'v'"),
  ).toThrow(/UNIQUE/);
  expect(() =>
    db.exec("UPDATE users SET role = 'owner' WHERE id = 'v'"),
  ).toThrow(/CHECK/);
  expect(snapshot(db)).toEqual(before);
  expect(migrateSqlite(db)).toBe(0);
  db.exec("PRAGMA user_version = 9001");
  expect(() => migrateSqlite(db)).toThrow(/Unsupported/);
  db.close();
  expect(() => openSqlite(path)).toThrow(/Unsupported/);
});

test("invalid paths, orphaned journals, empty or corrupt files and foreign databases never create a new ledger", () => {
  const path = databasePath();
  for (const invalid of [
    ":memory:",
    "",
    "relative",
    join(path, "missing", "database"),
  ]) {
    expect(() => openSqlite(invalid)).toThrow();
  }
  writeFileSync(`${path}-wal`, "orphan");
  expect(() => openSqlite(path)).toThrow(/journal/);
  expect(existsSync(path)).toBe(false);
  rmSync(`${path}-wal`);
  writeFileSync(path, "");
  expect(() => openSqlite(path)).toThrow(/Invalid/);
  writeFileSync(path, "not a SQLite database");
  expect(() => openSqlite(path)).toThrow();
  rmSync(path);
  const foreign = new DatabaseSync(path);
  foreign.exec("CREATE TABLE unrelated (id INTEGER)");
  expect(() => migrateSqlite(foreign)).toThrow(/nonempty/);
  foreign.exec("PRAGMA user_version = 2");
  foreign.close();
  expect(() => openSqlite(path)).toThrow(/Not an otter/);
});

test("a read-only database does not fall back to a writable empty file", () => {
  const path = databasePath();
  ledger(path).close();
  chmodSync(path, 0o400);
  expect(() => openSqlite(path)).toThrow();
  chmodSync(path, 0o600);
  expect(snapshot(connect(path))).toBeDefined();
});

test("expense_snapshots matches migration 027: omit null expense fields and preserve a null receipt", () => {
  const db = ledger();
  const expense = {
    id: "e",
    description: "Breakfast",
    amountMinor: 153,
    currency: "JPY",
    category: "其他",
    tags: [],
    paidById: "b",
    expenseDate: "2026-02-11",
    createdAt: "2026-02-11T12:00:00.000Z",
  };
  expect(snapshot(db)).toEqual({
    schemaVersion: 1,
    expense: { ...expense, participantIds: ["c", "a"] },
    participants: [
      { id: "a", name: "Amy" },
      { id: "b", name: "Ben" },
      { id: "c", name: "Chris" },
    ],
    receipt: null,
  });
  db.exec("DELETE FROM expense_participants");
  expect(snapshot(db)).toEqual({
    schemaVersion: 1,
    expense,
    participants: [{ id: "b", name: "Ben" }],
    receipt: null,
  });
});

test("expense_snapshots embeds saved rates, ordered non-null shares, unique participants and only receipt metadata", () => {
  const db = ledger();
  const fetchedAt = "2026-02-11T13:45:30.000Z";
  const exchangeRate = {
    source: "visa",
    baseCurrency: "USD",
    rateToBase: 0.006194289,
    date: "2026-02-11",
    fetchedAt,
    provider: "VISA",
    rateType: "visa",
  };
  const exchangeRateBridge = {
    source: "custom",
    sourceCurrency: "USD",
    baseCurrency: "TWD",
    rateToBase: 32.1101,
  };
  const visaExchangeRate = {
    sourceCurrency: "JPY",
    targetCurrency: "TWD",
    rate: 0.2,
    fetchedAt,
    date: "2026-02-11",
  };
  db.prepare(`UPDATE expenses SET category = '餐飲', tags = '["機場","早餐"]',
    exchange_rate = ?, exchange_rate_bridge = ?, visa_exchange_rate = ?`).run(
    JSON.stringify(exchangeRate),
    JSON.stringify(exchangeRateBridge),
    JSON.stringify(visaExchangeRate),
  );
  db.exec(`
    INSERT INTO expense_participants (expense_id, trip_id, participant_id, position) VALUES ('e','t','b',2);
    UPDATE expense_participants SET share_minor = CASE participant_id WHEN 'a' THEN 50 WHEN 'c' THEN 103 END;
    INSERT INTO receipt_attachments (id,trip_id,expense_id,mime_type) VALUES ('r','t','e','image/webp');
  `);
  const expected = {
    schemaVersion: 1,
    expense: {
      id: "e",
      description: "Breakfast",
      amountMinor: 153,
      currency: "JPY",
      category: "餐飲",
      tags: ["機場", "早餐"],
      paidById: "b",
      expenseDate: "2026-02-11",
      createdAt: "2026-02-11T12:00:00.000Z",
      participantIds: ["c", "a", "b"],
      participantShares: [
        { participantId: "c", shareMinor: 103 },
        { participantId: "a", shareMinor: 50 },
      ],
      exchangeRate,
      exchangeRateBridge,
      visaExchangeRate,
    },
    participants: [
      { id: "a", name: "Amy" },
      { id: "b", name: "Ben" },
      { id: "c", name: "Chris" },
    ],
    receipt: { id: "r", mimeType: "image/webp" },
  };
  expect(
    db.prepare("SELECT length(data) AS bytes FROM receipt_attachments").get(),
  ).toEqual({ bytes: 0 });
  expect(snapshot(db)).toEqual(expected);
  db.exec("UPDATE receipt_attachments SET data = x'ff01'");
  expect(snapshot(db)).toEqual(expected);
});

test("same-trip references, normalized names, deletion side effects and guest access", () => {
  const db = ledger();
  expect(
    db.prepare("SELECT created_at FROM trips WHERE id='t'").get()?.created_at,
  ).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  db.exec(`
    UPDATE participants SET settled_by_id = 'd' WHERE id = 'a';
    DELETE FROM participants WHERE id = 'd';
    INSERT INTO users (id, name, username) VALUES ('guest','Link editor','guest');
    INSERT INTO trip_members (id, trip_id, user_id, role) VALUES ('m','t','guest','editor');
    INSERT INTO trip_share_links (id, trip_id, token_hash, mode, guest_user_id) VALUES ('l','t','hash','anyone-edit','guest');
    DELETE FROM users WHERE id = 'guest';
  `);
  expect(
    db
      .prepare("SELECT trip_id, settled_by_id FROM participants WHERE id = 'a'")
      .get(),
  ).toEqual({ trip_id: "t", settled_by_id: null });
  expect(
    db.prepare("SELECT guest_user_id FROM trip_share_links").get(),
  ).toEqual({ guest_user_id: null });
  expect(db.prepare("SELECT 1 FROM trip_members").get()).toBeUndefined();
  for (const sql of [
    "UPDATE participants SET settled_by_id='x' WHERE id='a'",
    "UPDATE participants SET settled_by_id='a' WHERE id='a'",
    "DELETE FROM participants WHERE id='a'",
    "UPDATE expenses SET paid_by_id='x'",
    "UPDATE expense_participants SET position=0",
    "UPDATE expense_participants SET participant_id='x' WHERE participant_id='a'",
    "INSERT INTO trips (id,owner_id,name,base_currency) VALUES ('dup','u',' TRIP ','TWD')",
    "INSERT INTO receipt_attachments (id,trip_id,expense_id,mime_type) VALUES ('r','s','e','image/png')",
    "UPDATE trip_share_links SET token = 'malformed'",
  ])
    expect(() => db.exec(sql), sql).toThrow();
});

test("registration challenges and passkeys are unique, typed and tied to one account", () => {
  const db = ledger();
  db.exec(`
    INSERT INTO passkeys (credential_id,user_id,public_key,counter,transports,device_type,backed_up)
      VALUES ('key','u',X'1234',0,'["usb","internal"]','multiDevice',1);
    INSERT INTO passkey_challenges (id,challenge,ceremony,user_id,expires_at)
      VALUES ('one','value','registration','u','2030-01-01T00:00:00.000Z');
  `);
  for (const sql of [
    `INSERT INTO passkey_challenges (id,challenge,ceremony,user_id,expires_at)
       VALUES ('two','other','registration','u','2030-01-01T00:00:00.000Z')`,
    "UPDATE passkey_challenges SET ceremony='authentication'",
    "UPDATE passkeys SET backed_up=2",
    "UPDATE passkeys SET transports='[1]'",
    "UPDATE passkeys SET public_key='text'",
    "UPDATE users SET username='other' WHERE id='u'",
  ])
    expect(() => db.exec(sql), sql).toThrow();
  db.exec("DELETE FROM users WHERE id='u'");
  expect(db.prepare("SELECT 1 FROM passkeys").get()).toBeUndefined();
  expect(db.prepare("SELECT 1 FROM passkey_challenges").get()).toBeUndefined();
  expect(db.prepare("SELECT id FROM trips").all()).toEqual([{ id: "s" }]);
});

test("rejects malformed tags, dates and mismatched or incomplete rate snapshots", () => {
  const db = ledger();
  db.exec(`INSERT INTO settlement_payments (id,trip_id,from_id,to_id,amount_minor,currency,paid_at)
    VALUES ('p','t','b','a',99,'JPY','2026-02-11')`);
  for (const sql of [
    `UPDATE expenses SET tags = '["text",true]'`,
    "UPDATE expenses SET tags = json_array(printf('%0250d', 0))",
    "UPDATE expenses SET expense_date = '2026-02-30'",
    "UPDATE expenses SET visa_exchange_rate = '{}'",
    `UPDATE expenses SET exchange_rate = '{"baseCurrency":"JPY","rateToBase":2,"source":"legacy"}'`,
    `UPDATE expenses SET exchange_rate_bridge = '{"baseCurrency":"TWD","sourceCurrency":"USD","rateToBase":32,"source":"custom"}'`,
    `UPDATE settlement_payments SET exchange_rate = '{"baseCurrency":"USD","rateToBase":1,"source":"visa"}'`,
    `UPDATE settlement_payments SET exchange_rate = '{"baseCurrency":"USD","rateToBase":"1","source":"fixed"}'`,
  ])
    expect(() => db.exec(sql), sql).toThrow();
});

test("readers see committed data, writes wait for a bounded time, and failed mutations roll back", () => {
  const path = databasePath();
  const writer = ledger(path);
  const other = connect(path);
  const before = snapshot(other);
  writer.exec(
    "BEGIN IMMEDIATE; UPDATE expenses SET version=2, amount_minor=124",
  );
  expect(snapshot(other)).toEqual(before);
  const start = performance.now();
  expect(() => other.exec("BEGIN IMMEDIATE")).toThrow(/locked/);
  console.log(
    `SQLite concurrent writer lock wait: ${Math.round(performance.now() - start)} ms`,
  );
  expect(other.prepare("PRAGMA busy_timeout").get()?.timeout).toBe(500);
  expect(() =>
    writer.exec("INSERT INTO expense_revisions (id) VALUES ('bad')"),
  ).toThrow();
  writer.exec("ROLLBACK");
  expect(snapshot(writer)).toEqual(before);
  other.exec("BEGIN IMMEDIATE; UPDATE expenses SET version=2; COMMIT");
  expect(writer.prepare("SELECT version FROM expenses").get()).toEqual({
    version: 2,
  });
});

test("online backup preserves a 5 MiB receipt, history, sessions and replay keys independently of the live WAL", async () => {
  const db = ledger(databasePath());
  const data = new Uint8Array(5 * 1024 * 1024).fill(123);
  db.prepare(`INSERT INTO receipt_attachments (id,trip_id,expense_id,mime_type,data)
    VALUES ('r','t','e','image/png',?)`).run(data);
  expect(() =>
    db.exec("UPDATE receipt_attachments SET data = zeroblob(5242881)"),
  ).toThrow();
  db.exec(`
    INSERT INTO sessions VALUES ('session','u','2030-01-01T00:00:00.000Z');
    INSERT INTO expense_create_operations (trip_id,user_id,operation_id,request_hash,expense_id)
      VALUES ('t','u','0e17749e-fa8b-4e9d-a6b6-92d21f9388f8','hash','e');
    INSERT INTO expense_revisions (id,trip_id,expense_id,version,action,source,snapshot)
      SELECT 'revision',trip_id,id,version,'created','expense',snapshot FROM expense_snapshots;
  `);
  const path = databasePath();
  await backup(db, path);
  db.exec("DELETE FROM expenses; DELETE FROM sessions");
  expect(db.prepare("SELECT 1 FROM receipt_attachments").get()).toBeUndefined();
  for (const table of ["expense_revisions", "expense_create_operations"]) {
    expect(db.prepare(`SELECT expense_id FROM ${table}`).get()).toEqual({
      expense_id: "e",
    });
  }
  const restored = connect(path);
  expect(migrateSqlite(restored)).toBe(0);
  const bytes = restored
    .prepare("SELECT data FROM receipt_attachments")
    .get()?.data;
  assert.ok(bytes instanceof Uint8Array && Buffer.from(bytes).equals(data));
  expect(restored.prepare("SELECT user_id FROM sessions").get()).toEqual({
    user_id: "u",
  });
  expect(
    restored.prepare("SELECT expense_id FROM expense_create_operations").get(),
  ).toEqual({ expense_id: "e" });
  expect(
    restored.prepare("SELECT snapshot FROM expense_revisions").get(),
  ).toEqual(restored.prepare("SELECT snapshot FROM expense_snapshots").get());
});

test("native SQLite materializes a 10,000-expense ledger", async () => {
  const db = ledger(databasePath());
  db.exec(`BEGIN IMMEDIATE;
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM ids WHERE i < 9999)
    INSERT INTO expenses (id,trip_id,description,amount_minor,currency,paid_by_id,exchange_rate)
    SELECT 'expense_' || i,'t','Lunch',200,'TWD','b','{"baseCurrency":"TWD","rateToBase":1,"source":"fixed"}' FROM ids;
    INSERT INTO expense_participants (expense_id,trip_id,participant_id,position)
      SELECT id,trip_id,'b',0 FROM expenses WHERE id <> 'e';
    COMMIT;`);
  const start = performance.now();
  const pending = setImmediate();
  const rows = db
    .prepare(
      "SELECT id, version, snapshot FROM expense_snapshots WHERE trip_id = ? ORDER BY created_at, id",
    )
    .all("t");
  const elapsed = performance.now() - start;
  await pending;
  console.log(
    `SQLite 10,000 snapshots: ${Math.round(elapsed)} ms query, ${Math.round(performance.now() - start)} ms event loop delay`,
  );
  expect(rows).toHaveLength(10000);
  expect(rows.at(-1)?.snapshot).toContain('"participantIds":["b"]');
});
