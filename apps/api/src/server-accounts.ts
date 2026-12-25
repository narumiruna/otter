import {
  type AdminUsersResponse,
  adminUsersPageSize,
  type User as PublicUser,
  type UserRole,
} from "@narumitw/otter-contracts";
import {
  type Database,
  type Queryable,
  sqlNow,
  withTransaction,
} from "./database.js";
import { requirePublicRegistration } from "./server-site-settings.js";
import { createSession, iso, publicUser, type User } from "./server-support.js";
import {
  isUsernameReserved,
  lockUsernameClaim,
} from "./server-username-reservations.js";

// SQLite's lower() only folds ASCII. Match case variants in a bracket
// expression and quote GLOB metacharacters so the search stays literal.
function sqliteSearchPattern(search: string) {
  let pattern = "*";
  for (const char of search) {
    const variants = [char.toUpperCase(), char.toLowerCase()].filter(
      (other) => other !== char && other.length === char.length,
    );
    pattern +=
      variants.length || "*?[".includes(char)
        ? `[${char}${variants.join("")}]`
        : char;
  }
  return `${pattern}*`;
}

type DirectoryRow = {
  admin_count: number | string;
  user_count: number | string;
} & ((PublicUser & { created_at: Date | string }) | { id: null });

export async function adminUsersPage(
  db: Queryable,
  query: {
    search: string;
    role: UserRole | undefined;
    order: "asc" | "desc";
    offset: number;
  },
): Promise<AdminUsersResponse> {
  const { search, role, order, offset } = query;
  const sqlite = db.dialect === "sqlite";
  const match = sqlite
    ? "name GLOB $1 OR username GLOB $1"
    : "strpos(lower(name), lower($1)) > 0 OR strpos(lower(username), lower($1)) > 0";
  const sort = order === "desc" ? "created_at DESC, id DESC" : "created_at, id";
  // One statement keeps counts and rows in the same snapshot. The left join
  // preserves the counts even when the requested page is empty.
  const { rows } = await db.query<DirectoryRow>(
    `WITH matches AS (
       SELECT id, name, username, role, created_at FROM users
       WHERE NOT EXISTS (SELECT 1 FROM trip_share_links WHERE guest_user_id = users.id)
         AND ($1 = '' OR ${match})
     ), counts AS (
       SELECT count(*) FILTER (WHERE role = 'admin') AS admin_count,
              count(*) FILTER (WHERE role = 'user') AS user_count
       FROM matches
     ), page AS (
       SELECT * FROM matches WHERE CAST($2 AS text) IS NULL OR role = $2
       ORDER BY ${sort} LIMIT $3 OFFSET $4
     )
     SELECT counts.*, page.* FROM counts LEFT JOIN page ON true
     ORDER BY ${sort}`,
    [
      sqlite && search ? sqliteSearchPattern(search) : search,
      role ?? null,
      adminUsersPageSize,
      offset,
    ],
  );
  const users: AdminUsersResponse["users"] = [];
  for (const row of rows) {
    if (row.id !== null)
      users.push({ ...publicUser(row), createdAt: iso(row.created_at) });
  }
  return {
    users,
    counts: {
      admin: Number(rows[0].admin_count),
      user: Number(rows[0].user_count),
    },
  };
}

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
  await requirePublicRegistration(db, "lock");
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
