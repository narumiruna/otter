import schema from "../db/migrations/sqlite/001_schema.sql";
import snapshots from "../db/migrations/sqlite/002_expense_snapshots.sql";
import userRoles from "../db/migrations/sqlite/003_user_roles.sql";
import siteSettings from "../db/migrations/sqlite/004_site_settings.sql";
import ledger from "../db/migrations/worker/ledger.sql";
import receipts from "../db/migrations/worker/receipts.sql";
import registry from "../db/migrations/worker/registry.sql";
import type { Queryable, SqliteDatabase } from "../src/database.js";
import { sqliteQuery } from "../src/sqlite-values.js";

export function migrate(
  storage: DurableObjectStorage,
  role: "registry" | "ledger",
) {
  const key = `schema:${role}`;
  const migrations =
    role === "registry"
      ? [schema, registry, userRoles, siteSettings]
      : [schema, snapshots, ledger, receipts];
  storage.transactionSync(() => {
    const version = storage.kv.get<number>(key) ?? 0;
    if (
      !Number.isInteger(version) ||
      version < 0 ||
      version > migrations.length
    )
      throw new Error("Unsupported Durable Object schema version");
    for (const migration of migrations.slice(version))
      storage.sql.exec(migration);
    if (version < migrations.length) storage.kv.put(key, migrations.length);
  });
}

export function database(
  storage: DurableObjectStorage,
  scope: Omit<Queryable, "query" | "dialect"> = {},
  onCommit?: (txn: DurableObjectTransaction) => Promise<void>,
): SqliteDatabase {
  const query = sqliteQuery((sql, values) => {
    // SQLite numbers named parameters in order of first appearance. Bind
    // by that order; repeated names occupy one slot. SQL stays unchanged.
    const names = new Set(sql.match(/\$\d+/g));
    const bindings = Array.from(names, (name) => {
      const value = values[Number(name.slice(1)) - 1];
      if (value === undefined) throw new Error("Missing SQLite parameter");
      return value instanceof Uint8Array
        ? Uint8Array.from(value).buffer
        : value;
    });
    const cursor = storage.sql.exec(sql, ...bindings);
    const rows = cursor.toArray();
    return {
      rows,
      rowCount: cursor.columnNames.length
        ? rows.length
        : storage.sql.exec<{ count: number }>("SELECT changes() AS count").one()
            .count,
    };
  });
  const client: Queryable = { dialect: "sqlite", query, ...scope };
  return {
    ...client,
    dialect: "sqlite",
    transaction: (operation) =>
      storage.transaction(async (txn) => {
        const result = await operation(client);
        if (onCommit) await onCommit(txn);
        return result;
      }),
  };
}

export async function schedule(
  storage: DurableObjectTransaction | DurableObjectStorage,
  time: number,
) {
  const alarm = await storage.getAlarm();
  if (alarm === null || alarm > time) await storage.setAlarm(time);
}
