import type { PoolClient } from "pg";
import { openNodeDatabase } from "../src/node-database.js";
import { runMigrations } from "./migrate.js";

// Check the connected database under the migration lock, before the first write.
async function requireEmptyTestDatabase(client: PoolClient) {
  const { rows } = await client.query<{ name: string; populated: boolean }>(`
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
}

export async function openE2eDatabase(url: string | undefined) {
  if (!url) throw new Error("Set DATABASE_URL to a fresh E2E database");
  const pool = await openNodeDatabase(url, { createSqliteOnly: true });
  if (pool.dialect) return pool;

  try {
    await runMigrations(pool, { beforeMigrate: requireEmptyTestDatabase });
    return pool;
  } catch (error) {
    await pool.end();
    throw error;
  }
}
