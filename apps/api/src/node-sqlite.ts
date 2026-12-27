import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { validateSqlitePath } from "./database-url.js";

// Node emits this module in dist/ for the server and dist/src/ for scripts.
export function sqliteMigrationsDirectory(
  directory = import.meta.dirname,
): string {
  return resolve(
    basename(directory) === "src" ? dirname(directory) : directory,
    "db/migrations/sqlite",
  );
}

const migrations = [
  "001_schema.sql",
  "002_expense_snapshots.sql",
  "003_user_roles.sql",
  "004_site_settings.sql",
];
const applicationId = 0x4f545452; // OTTR

function schemaVersion(db: DatabaseSync): number {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (
    typeof version !== "number" ||
    version < 0 ||
    version > migrations.length
  ) {
    throw new Error("Unsupported SQLite schema version");
  }
  const id = db.prepare("PRAGMA application_id").get()?.application_id;
  if (version === 0) {
    if (id !== 0 || db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      throw new Error("Cannot initialize a nonempty SQLite database");
    }
  } else if (id !== applicationId) {
    throw new Error("Not an otter SQLite database");
  }
  return version;
}

export function openSqlite(
  path: string,
  { createOnly = false } = {},
): DatabaseSync {
  validateSqlitePath(path);
  accessSync(dirname(path), constants.W_OK | constants.X_OK);
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing) {
    if (createOnly) throw new Error("Expected a new SQLite file");
    if (!existing.isFile() || !existing.size)
      throw new Error("Invalid SQLite database file");
    // Respect a read-only snapshot even when the process can bypass file modes.
    if (!(existing.mode & 0o222))
      throw new Error("Read-only SQLite database file");
    accessSync(path, constants.R_OK | constants.W_OK);
  } else {
    // Never replace a missing main file when journal data remains on disk.
    if (
      ["-wal", "-shm", "-journal"].some((suffix) => existsSync(path + suffix))
    ) {
      throw new Error("SQLite journal exists without its database file");
    }
    closeSync(openSync(path, "wx", 0o600));
  }

  const db = new DatabaseSync(path, {
    enableForeignKeyConstraints: true,
    timeout: 500,
  });
  try {
    schemaVersion(db);
    if (db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode !== "wal") {
      throw new Error("Could not enable SQLite WAL mode");
    }
    db.exec("PRAGMA synchronous = FULL");
    console.log(
      existing
        ? "SQLite: opened existing database file."
        : "SQLite: created database file.",
    );
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function migrateSqlite(db: DatabaseSync): number {
  db.exec("BEGIN IMMEDIATE");
  try {
    const version = schemaVersion(db);
    for (const name of migrations.slice(version)) {
      db.exec(readFileSync(resolve(sqliteMigrationsDirectory(), name), "utf8"));
    }
    if (version < migrations.length) {
      db.exec(
        `PRAGMA application_id = ${applicationId}; PRAGMA user_version = ${migrations.length}`,
      );
    }
    if (
      db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").get()
    ) {
      throw new Error("SQLite database integrity check failed");
    }
    db.exec("COMMIT");
    return migrations.length - version;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
