import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SqlStorage } from "@cloudflare/workers-types";
import { expect, expectTypeOf, onTestFinished, test, vi } from "vitest";
import {
  LedgerOutbox,
  type Projection,
  type Sql,
  TripIndex,
} from "../worker/trip-index.js";

function database(...scripts: string[]) {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  for (const script of scripts) {
    db.exec(
      readFileSync(
        new URL(`../db/migrations/${script}.sql`, import.meta.url),
        "utf8",
      ),
    );
  }
  const sql: Sql = {
    exec(query, ...bindings) {
      const rows = db.prepare(query).all(...bindings);
      return { toArray: () => rows };
    },
  };
  return { db, sql };
}

function transaction<T>(db: DatabaseSync, change: () => T): T {
  db.exec("BEGIN");
  try {
    const result = change();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const createTrip = `
  INSERT INTO trips (id, owner_id, name, base_currency) VALUES ('t', 'owner', 'Trip', 'TWD');
  INSERT INTO trip_members (id, trip_id, user_id, role) VALUES
    ('a', 't', 'owner', 'owner'), ('b', 't', 'friend', 'editor');
  INSERT INTO trip_share_links (id, trip_id, token_hash, revoked_at, expires_at) VALUES
    ('link', 't', 'active', NULL, NULL),
    ('old', 't', 'expired', NULL, '2000-01-01T00:00:00Z'),
    ('disabled', 't', 'revoked', '2000-01-01T00:00:00Z', NULL);`;

function fixture() {
  const registry = database("worker/registry");
  const ledger = database("sqlite/001_schema", "worker/ledger");
  ledger.db.exec(`INSERT INTO users (id, name, username) VALUES
    ('owner', 'Owner', 'owner'), ('friend', 'Friend', 'friend')`);
  const index = new TripIndex(registry.sql);
  const outbox = new LedgerOutbox(ledger.sql);
  function mutate(statement: string, operationId?: string) {
    return transaction(ledger.db, () => {
      ledger.db.exec(statement);
      outbox.record("t", operationId);
      const event = outbox.pending();
      if (!event) throw new Error("Missing event");
      return event;
    });
  }
  function apply(event: Projection) {
    transaction(registry.db, () => index.apply(event));
  }
  return { registry, ledger, index, outbox, mutate, apply };
}

test("a rename holds both names and only its own operation can release the reservation", () => {
  expectTypeOf<SqlStorage>().toMatchTypeOf<Sql>();
  const { index, mutate, apply } = fixture();
  expect(index.reserve("create", "t", "owner", "Trip")).toBe(true);
  expect(index.reserve("create", "t", "owner", "Trip")).toBe(true);
  expect(index.reserve("create", "t", "owner", "Changed")).toBe(false);
  expect(index.reserve("copy", "other", "owner", " trip ")).toBe(false);
  expect(index.reserve("other-owner", "another", "friend", " trip ")).toBe(
    true,
  );
  const first = mutate(createTrip, "create");
  apply(first);
  expect(index.reserve("create", "t", "owner", "Trip")).toBe(true);
  expect(index.reserve("rename", "t", "owner", "Paris")).toBe(true);
  expect(index.reserve("race", "t", "owner", "Elsewhere")).toBe(false);
  expect(index.reserve("copy", "other", "owner", "Paris")).toBe(false);
  expect(index.reserve("copy", "other", "owner", "Trip")).toBe(false);
  apply(first);
  index.cancel("create");
  // A valid but unrelated version can also arrive during a rename.
  apply(mutate("UPDATE trips SET archived_at = '2025-01-01'"));
  expect(index.names("owner")).toEqual(["Paris", "Trip"]);
  expect(index.nameLookup("owner", "  PARIS ")).toBe("t");
  const renamed = mutate("UPDATE trips SET name = 'Paris'", "rename");
  apply(renamed);
  expect(index.names("owner")).toEqual(["Paris"]);
  expect(index.reserve("copy", "other", "owner", "Trip")).toBe(true);
  apply(first);
  expect(index.nameLookup("owner", "Trip")).toBe("other");
  expect(index.reserve("cancel", "t", "owner", "PARIS")).toBe(true);
  index.cancel("cancel");
  expect(index.nameLookup("owner", "Paris")).toBe("t");
});

test("restart, lost ACK, reordered deliveries and replay cannot restore removed access or deleted trips", () => {
  const { index, outbox, apply, mutate, registry, ledger } = fixture();
  expect(outbox.current()).toBeUndefined();
  const first = mutate(createTrip);
  expect(first.trip).toEqual({
    ownerId: "owner",
    name: "Trip",
    memberIds: ["friend", "owner"],
    shareHashes: ["active"],
  });
  apply(first);
  expect(index.candidates("friend")).toEqual(["t"]);
  expect(index.lookup("active")).toBe("t");
  const next = mutate(`DELETE FROM trip_members WHERE user_id = 'friend';
    UPDATE trip_share_links SET revoked_at = '2025-02-01';`);
  outbox.ack(first.version);
  const restarted = new LedgerOutbox(ledger.sql);
  expect(restarted.pending()).toEqual(next);
  apply(next);
  apply(first);
  expect(index.lookup("active")).toBeUndefined();
  expect(index.candidates("friend")).toEqual([]);
  expect(index.candidates("owner")).toEqual(["t"]);
  const deleted = mutate("DELETE FROM trips");
  expect(deleted).toEqual({ tripId: "t", version: 3, trip: null });
  apply(deleted);
  restarted.ack(deleted.version);
  expect(restarted.pending()).toBeUndefined();
  expect(restarted.current()).toEqual(deleted);
  const reopened = new TripIndex(registry.sql);
  reopened.apply(next);
  reopened.apply(first);
  expect(reopened.names("owner")).toEqual([]);
  expect(reopened.candidates("owner")).toEqual([]);
  expect(reopened.lookup("active")).toBeUndefined();
});

test("expiry alone cannot release a name, and recovery fences even a delayed first write", () => {
  const { index, outbox, mutate, ledger } = fixture();
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  expect(index.reserve("stuck", "t", "owner", "Trip")).toBe(true);
  now.mockReturnValue(62_000);
  expect(index.pending()).toEqual([
    {
      operationId: "stuck",
      tripId: "t",
      ownerId: "owner",
      name: "Trip",
      expiresAt: 61_000,
    },
  ]);
  expect(index.reserve("other", "t2", "owner", "Trip")).toBe(false);
  // Lose the first recovery response and retry after the Ledger restarts.
  expect(outbox.recover("stuck")).toBeUndefined();
  const state = new LedgerOutbox(ledger.sql).recover("stuck");
  index.reconcile("stuck", state);
  expect(index.reserve("other", "t2", "owner", "Trip")).toBe(true);
  index.reconcile("stuck", state);
  expect(index.reserve("stuck", "t", "owner", "Trip")).toBe(false);
  expect(() => mutate(createTrip, "stuck")).toThrow("already closed");
  expect(ledger.db.prepare("SELECT id FROM trips").all()).toEqual([]);
  expect(outbox.pending()).toBeUndefined();
  expect(outbox.committed("stuck")).toBe(false);
  expect(index.nameLookup("owner", "Trip")).toBe("t2");
});

test("recovery finds a committed operation even after another mutation supersedes its delivery", () => {
  const { index, outbox, mutate, registry } = fixture();
  expect(index.reserve("create", "t", "owner", "Trip")).toBe(true);
  mutate(createTrip, "create");
  const latest = mutate("DELETE FROM trip_members WHERE user_id = 'friend'");
  expect(latest.operationId).toBe("create");
  const state = outbox.recover("create");
  expect(state).toEqual(latest);
  expect(outbox.committed("create")).toBe(true);
  transaction(registry.db, () => index.reconcile("create", state));
  expect(index.pending()).toEqual([]);
  expect(index.candidates("owner")).toEqual(["t"]);
  expect(index.candidates("friend")).toEqual([]);
  expect(index.reserve("other", "other-trip", "owner", "Trip")).toBe(false);
  expect(() => mutate("DELETE FROM trips", "create")).toThrow("already closed");
  outbox.ack(latest.version);
  expect(outbox.current()).toEqual(latest);
  const rebuilt = new TripIndex(database("worker/registry").sql);
  rebuilt.apply(latest);
  expect(rebuilt.lookup("active")).toBe("t");
  expect(rebuilt.nameLookup("owner", "Trip")).toBe("t");
});

test("an aborted rename keeps the original name and a late recovery cannot cancel a new rename", () => {
  const { index, outbox, apply, mutate } = fixture();
  apply(mutate(createTrip));
  expect(index.reserve("aborted", "t", "owner", "Paris")).toBe(true);
  const state = outbox.recover("aborted");
  index.reconcile("aborted", state);
  expect(index.names("owner")).toEqual(["Trip"]);
  expect(index.reserve("new", "t", "owner", "Paris")).toBe(true);
  index.reconcile("aborted", state);
  expect(index.pending().map((p) => p.operationId)).toEqual(["new"]);
  expect(() => mutate("UPDATE trips SET name = 'Paris'", "aborted")).toThrow(
    "already closed",
  );
  expect(outbox.current()).toEqual(state);
  apply(mutate("UPDATE trips SET name = 'Paris'", "new"));
  expect(index.names("owner")).toEqual(["Paris"]);
});

test("an outbox failure rolls back the trip and the operation so the same request can retry", () => {
  const { ledger, index, outbox, mutate, apply } = fixture();
  expect(index.reserve("create", "t", "owner", "Trip")).toBe(true);
  ledger.db.exec(`CREATE TRIGGER inject_failure BEFORE INSERT ON trip_outbox BEGIN
    SELECT raise(ABORT, 'outbox failed'); END;`);
  expect(() => mutate(createTrip, "create")).toThrow("outbox failed");
  expect(outbox.committed("create")).toBe(false);
  expect(outbox.current()).toBeUndefined();
  expect(ledger.db.prepare("SELECT id FROM trips").all()).toEqual([]);
  ledger.db.exec("DROP TRIGGER inject_failure");
  const event = mutate(createTrip, "create");
  expect(event.version).toBe(1);
  apply(event);
  expect(index.pending()).toEqual([]);
});

test("failed Registry writes roll back name, access and version together before redelivery", () => {
  const { index, outbox, registry, mutate, apply } = fixture();
  apply(mutate(createTrip));
  expect(index.reserve("rename", "t", "owner", "Paris")).toBe(true);
  const event = mutate(
    `UPDATE trips SET name = 'Paris';
    DELETE FROM trip_members WHERE user_id = 'friend';
    UPDATE trip_share_links SET token_hash = 'changed' WHERE id = 'link';`,
    "rename",
  );
  registry.db.exec(`CREATE TRIGGER inject_failure BEFORE INSERT ON indexed_shares BEGIN
    SELECT raise(ABORT, 'projection failed'); END;`);
  expect(() => apply(event)).toThrow("projection failed");
  expect(index.nameLookup("owner", "Trip")).toBe("t");
  expect(index.pending()).toHaveLength(1);
  expect(index.candidates("friend")).toEqual(["t"]);
  expect(index.lookup("active")).toBe("t");
  expect(outbox.pending()).toEqual(event);
  registry.db.exec("DROP TRIGGER inject_failure");
  apply(event);
  expect(index.pending()).toEqual([]);
  expect(index.nameLookup("owner", "Trip")).toBeUndefined();
  expect(index.lookup("active")).toBeUndefined();
  expect(index.lookup("changed")).toBe("t");
});
