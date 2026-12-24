import { type Queryable, sqlNow } from "./database.js";

// Use this inside a transaction before claiming a username, including a
// pending passkey signup. It serializes checks against inserts and renames.
export async function lockUsernameClaim(db: Queryable, username: string) {
  // SQLite already holds its write lock for the transaction.
  if (db.dialect === "sqlite") return;
  await db.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('otter:username:' || $1, 0))",
    [username],
  );
}

export async function isUsernameReserved(db: Queryable, username: string) {
  const result = await db.query(
    `SELECT 1 FROM passkey_signup_challenges
     WHERE username = $1 AND expires_at > ${sqlNow(db)} LIMIT 1`,
    [username],
  );
  return result.rowCount !== 0;
}
