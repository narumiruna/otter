import type { User as PublicUser, UserRole } from "@narumitw/otter-contracts";
import {
  type Database,
  type Queryable,
  sqlNow,
  withTransaction,
} from "./database.js";
import { createSession, type User } from "./server-support.js";
import {
  isUsernameReserved,
  lockUsernameClaim,
} from "./server-username-reservations.js";

export function renameUser(
  pool: Database,
  user: User,
  normalizedUsername: string,
) {
  return withTransaction(pool, async (client) => {
    await lockUsernameClaim(client, normalizedUsername);
    if (await isUsernameReserved(client, normalizedUsername)) return false;
    await client.query("UPDATE users SET username = $1 WHERE id = $2", [
      normalizedUsername,
      user.id,
    ]);
    return true;
  });
}

// Call inside the account creation transaction. SQLite already serializes writers.
export async function roleForNewAccount(db: Queryable): Promise<UserRole> {
  if (db.dialect !== "sqlite") {
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('otter:first-account', 0))",
    );
  }
  const existing = await db.query(
    `SELECT 1 FROM users
     WHERE NOT EXISTS (SELECT 1 FROM trip_share_links WHERE guest_user_id = users.id)
     LIMIT 1`,
  );
  return existing.rows.length ? "user" : "admin";
}

type NewAccount = Pick<User, "id" | "name" | "username" | "passwordHash">;

export async function insertAccount(db: Queryable, account: NewAccount) {
  const role = await roleForNewAccount(db);
  const result = await db.query<PublicUser>(
    `INSERT INTO users (id, name, username, password_hash, role)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, name, username, role`,
    [account.id, account.name, account.username, account.passwordHash, role],
  );
  return result.rows[0];
}

export function registerUser(
  pool: Database,
  user: NewAccount,
  signupChallengeId?: string,
) {
  const normalizedUsername = user.username;
  return withTransaction(pool, async (client) => {
    await lockUsernameClaim(client, normalizedUsername);
    if (await isUsernameReserved(client, normalizedUsername)) {
      if (!signupChallengeId) return undefined;
      const released = await client.query(
        `DELETE FROM passkey_signup_challenges
             WHERE username = $1 AND id = $2 AND expires_at > ${sqlNow(client)}`,
        [normalizedUsername, signupChallengeId],
      );
      if (released.rowCount === 0) return undefined;
    }
    const account = await insertAccount(client, user);
    return { user: account, session: await createSession(client, account.id) };
  });
}

export async function removeSession(pool: Database, sessionId: string) {
  await pool.query("DELETE FROM sessions WHERE id = $1", [sessionId]);
}
