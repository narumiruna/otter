import { existsSync } from "node:fs";
import { sqlitePath } from "../src/database-url.js";
import { openNodeDatabase } from "../src/node-database.js";
import { runMigrations } from "./migrate.js";

export async function openE2eDatabase(url: string | undefined) {
  if (!url) throw new Error("Set DATABASE_URL to a fresh E2E database");

  // openNodeDatabase migrates SQLite immediately, but only creates a pool for PostgreSQL.
  const file = sqlitePath(url);
  if (file && existsSync(file))
    throw new Error("E2E requires a new SQLite file, not an existing database");

  const pool = await openNodeDatabase(url);
  if (pool.dialect) return pool;

  try {
    // Check the actual database, not the name in a connection string.
    const { rows } = await pool.query<{ name: string; populated: boolean }>(`
      SELECT current_database() AS name, EXISTS (
        SELECT FROM pg_catalog.pg_tables
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
      ) AS populated
    `);
    const database = rows[0];
    if (!database || !/_(test|e2e)$/.test(database.name) || database.populated)
      throw new Error(
        "E2E requires an empty PostgreSQL database ending in _test or _e2e",
      );

    await runMigrations(pool);
    return pool;
  } catch (error) {
    await pool.end();
    throw error;
  }
}
