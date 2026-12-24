import type { RateLimitStorage } from "./server-rate-limit.js";
import type { ReceiptStorage } from "./server-receipts.js";
import type { User } from "./server-support.js";

type Result<Row> = { rows: Row[]; rowCount: number | null };

// Internal persistence boundary. The PostgreSQL pool and its transaction
// clients implement the same statement interface as the two SQLite runtimes.
export interface Queryable {
  readonly dialect?: "sqlite";
  readonly newTripId?: string;
  ensureMemberReference?(userId: string): void;
  readonly reservedName?: string;
  readonly receipts?: ReceiptStorage;
  readonly rateLimits?: RateLimitStorage;
  readonly principal?: {
    user?: User;
    session?: User;
    collaborator?: User;
    profiles?: Record<string, Pick<User, "name" | "username">>;
  };
  query<Row extends object = Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ): Promise<Result<Row>>;
}

interface Postgres extends Queryable {
  readonly dialect?: undefined;
  connect(): Promise<Queryable & { release(): void }>;
}

export interface SqliteDatabase extends Queryable {
  readonly dialect: "sqlite";
  transaction<T>(operation: (db: Queryable) => Promise<T>): Promise<T>;
}

export type Database = Postgres | SqliteDatabase;

export function sqlNow(db: Queryable) {
  return db.dialect === "sqlite"
    ? "strftime('%Y-%m-%dT%H:%M:%fZ','now')"
    : "now()";
}

export function forUpdate(db: Queryable) {
  return db.dialect === "sqlite" ? "" : " FOR UPDATE";
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof UniqueViolation ||
    (!!error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "23505")
  );
}

class UniqueViolation extends Error {
  readonly code = "23505";
}

export function sqliteError(error: unknown): never {
  if (
    error instanceof Error &&
    /UNIQUE constraint failed/.test(error.message)
  ) {
    throw new UniqueViolation("Duplicate record", { cause: error });
  }
  throw error;
}

export async function withTransaction<T>(
  db: Database,
  operation: (client: Queryable) => Promise<T>,
): Promise<T> {
  if (db.dialect === "sqlite") return db.transaction(operation);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
