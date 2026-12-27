import pg from "pg";
import type { Queryable, SqliteDatabase } from "./database.js";
import { sqlitePath } from "./database-url.js";
import { migrateSqlite, openSqlite } from "./node-sqlite.js";
import { sqliteQuery } from "./sqlite-values.js";

export type NodeDatabase =
  | (pg.Pool & { dialect?: undefined })
  | (SqliteDatabase & { end(): Promise<void> });

export async function openNodeDatabase(
  url = process.env.DATABASE_URL,
  { createSqliteOnly = false } = {},
): Promise<NodeDatabase> {
  if (!url) throw new Error("DATABASE_URL is required");
  const path = sqlitePath(url);
  if (!path) return new pg.Pool({ connectionString: url });
  const file = openSqlite(path, { createOnly: createSqliteOnly });
  try {
    migrateSqlite(file);
  } catch (error) {
    file.close();
    throw error;
  }
  const client: Queryable = {
    dialect: "sqlite",
    query: sqliteQuery((sql, values) => {
      const statement = file.prepare(sql);
      const args = Object.fromEntries(
        values.map((value, index) => [`$${index + 1}`, value]),
      );
      if (statement.columns().length) {
        const rows = statement.all(args);
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: Number(statement.run(args).changes) };
    }),
  };

  // Exclusive ownership of this connection spans all statements in a
  // transaction. Even a single read must not see another request's writes.
  let tail = Promise.resolve();
  function run<T>(operation: () => Promise<T>) {
    const next = tail.then(operation);
    tail = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  const db: SqliteDatabase & { end(): Promise<void> } = {
    dialect: "sqlite",
    query: <Row extends object>(sql: string, values?: unknown[]) =>
      run(() => client.query<Row>(sql, values)),
    transaction: (operation) =>
      run(async () => {
        file.exec("BEGIN IMMEDIATE");
        try {
          const result = await operation(client);
          file.exec("COMMIT");
          return result;
        } catch (error) {
          if (file.isTransaction) file.exec("ROLLBACK");
          throw error;
        }
      }),
    end: () => run(async () => file.close()),
  };
  return db;
}
