import { type Database, sqlNow, withTransaction } from "./database.js";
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

export function registerUser(
  pool: Database,
  user: User,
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
    await client.query(
      `INSERT INTO users (id, name, username, password_hash, created_at)
             VALUES ($1, $2, $3, $4, $5)`,
      [user.id, user.name, user.username, user.passwordHash, user.createdAt],
    );
    return createSession(client, user.id);
  });
}

export async function removeSession(pool: Database, sessionId: string) {
  await pool.query("DELETE FROM sessions WHERE id = $1", [sessionId]);
}
