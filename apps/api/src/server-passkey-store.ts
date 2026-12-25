import type {
  VerifiedAuthenticationResponse,
  VerifiedRegistrationResponse,
  WebAuthnCredential,
} from "@simplewebauthn/server";
import {
  type Database,
  forUpdate,
  type Queryable,
  sqlNow,
} from "./database.js";
import { insertAccount } from "./server-accounts.js";
import { requirePublicRegistration } from "./server-site-settings.js";
import {
  createSession,
  findUserByUsername,
  iso,
  makeId,
  withTransaction,
} from "./server-support.js";
import { lockUsernameClaim } from "./server-username-reservations.js";

const challengeLifetimeMs = 5 * 60 * 1000;
type RegistrationInfo = NonNullable<
  VerifiedRegistrationResponse["registrationInfo"]
>;
type Ceremony = "authentication" | "registration";

type PasskeyRow = {
  backed_up: boolean;
  counter: string | number;
  created_at: Date | string;
  credential_id: string;
  device_type: "multiDevice" | "singleDevice";
  last_used_at: Date | string | null;
  public_key: Buffer;
  transports: string[];
  user_id: string;
};

type PublicPasskeyRow = Pick<
  PasskeyRow,
  "backed_up" | "created_at" | "credential_id" | "device_type" | "last_used_at"
>;

type SignupChallengeRow = {
  id: string;
  challenge: string;
  username: string;
  user_id: string;
};

export async function saveChallenge(
  db: Queryable,
  ceremony: Ceremony,
  challenge: string,
  userId: string | null,
): Promise<string> {
  await db.query(
    `DELETE FROM passkey_challenges WHERE expires_at <= ${sqlNow(db)}`,
  );
  const id = makeId("passkey_challenge");
  await db.query(
    `INSERT INTO passkey_challenges (id, challenge, ceremony, user_id, expires_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id) WHERE ceremony = 'registration'
     DO UPDATE SET id = EXCLUDED.id,
                   challenge = EXCLUDED.challenge,
                   expires_at = EXCLUDED.expires_at,
                   created_at = ${sqlNow(db)}`,
    [
      id,
      challenge,
      ceremony,
      userId,
      new Date(Date.now() + challengeLifetimeMs).toISOString(),
    ],
  );
  return id;
}

export async function insertPasskey(
  db: Queryable,
  userId: string,
  registrationInfo: RegistrationInfo,
): Promise<void> {
  await db.query(
    `INSERT INTO passkeys (
       credential_id, user_id, public_key, counter, transports,
       device_type, backed_up
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      registrationInfo.credential.id,
      userId,
      Buffer.from(registrationInfo.credential.publicKey),
      registrationInfo.credential.counter,
      registrationInfo.credential.transports ?? [],
      registrationInfo.credentialDeviceType,
      registrationInfo.credentialBackedUp,
    ],
  );
}

export async function consumeChallenge(
  db: Queryable,
  id: string,
  ceremony: Ceremony,
  userId: string | null,
): Promise<string | undefined> {
  const result = await db.query<{ challenge: string }>(
    `DELETE FROM passkey_challenges
     WHERE id = $1
       AND ceremony = $2
       AND user_id IS NOT DISTINCT FROM $3
       AND expires_at > ${sqlNow(db)}
     RETURNING challenge`,
    [id, ceremony, userId],
  );
  return result.rows[0]?.challenge;
}

function numericCounter(value: string | number): number {
  const counter = Number(value);
  if (!Number.isSafeInteger(counter) || counter < 0) {
    throw new Error("Invalid passkey counter in database");
  }
  return counter;
}

function publicPasskey(row: PublicPasskeyRow) {
  return {
    backedUp: row.backed_up,
    createdAt: iso(row.created_at),
    deviceType: row.device_type,
    id: row.credential_id,
    lastUsedAt: row.last_used_at ? iso(row.last_used_at) : null,
  };
}

export async function reservePasskeySignup(
  pool: Database,
  username: string,
  challenge: string,
  retryChallengeId: string | undefined,
) {
  await pool.query(
    `DELETE FROM passkey_signup_challenges WHERE expires_at <= ${sqlNow(pool)}`,
  );
  return withTransaction(pool, async (client) => {
    await lockUsernameClaim(client, username);
    await requirePublicRegistration(client, "lock");
    await client.query(
      `DELETE FROM passkey_signup_challenges
       WHERE username = $1 AND expires_at <= ${sqlNow(client)}`,
      [username],
    );
    if (await findUserByUsername(client, username)) return undefined;
    // The cleanup above sets the expiry cutoff for the entire claim.
    // A second clock read could skip a row that still holds the unique name.
    const existing = await client.query<SignupChallengeRow>(
      `SELECT id, challenge, username, user_id FROM passkey_signup_challenges
       WHERE username = $1`,
      [username],
    );
    const pending = existing.rows[0];
    if (pending) return pending.id === retryChallengeId ? pending : undefined;
    const id = makeId("passkey_signup");
    const userId = makeId("user");
    await client.query(
      `INSERT INTO passkey_signup_challenges (id, challenge, username, user_id, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        id,
        challenge,
        username,
        userId,
        new Date(Date.now() + challengeLifetimeMs).toISOString(),
      ],
    );
    return { id, challenge, username, user_id: userId };
  });
}

export async function findSignupChallenge(db: Queryable, challengeId: string) {
  const result = await db.query<SignupChallengeRow>(
    `SELECT id, challenge, username, user_id FROM passkey_signup_challenges
     WHERE id = $1 AND expires_at > ${sqlNow(db)}`,
    [challengeId],
  );
  return result.rows[0];
}

export async function finishPasskeySignup(
  pool: Database,
  pending: SignupChallengeRow,
  verify: () => Promise<RegistrationInfo | undefined>,
) {
  // Do not hold the SQLite write lock while waiting for WebAuthn.
  const registration = pool.dialect === "sqlite" ? await verify() : undefined;
  return withTransaction(pool, async (client) => {
    await lockUsernameClaim(client, pending.username);
    const consumed = await client.query(
      `DELETE FROM passkey_signup_challenges
       WHERE id = $1 AND username = $2 AND user_id = $3 AND challenge = $4
         AND expires_at > ${sqlNow(client)}`,
      [pending.id, pending.username, pending.user_id, pending.challenge],
    );
    if (!consumed.rowCount) return { status: "expired" as const };
    const info = pool.dialect === "sqlite" ? registration : await verify();
    if (!info) return { status: "invalid" as const };
    const user = await insertAccount(client, {
      id: pending.user_id,
      name: pending.username,
      username: pending.username,
      passwordHash: null,
    });
    await insertPasskey(client, user.id, info);
    const session = await createSession(client, user.id);
    return { status: "success" as const, session, user };
  });
}

export async function listPasskeys(db: Queryable, userId: string) {
  const result = await db.query<PublicPasskeyRow>(
    `SELECT credential_id, device_type, backed_up, created_at, last_used_at
     FROM passkeys
     WHERE user_id = $1
     ORDER BY created_at, credential_id`,
    [userId],
  );
  return result.rows.map(publicPasskey);
}

export async function registeredCredentials(db: Queryable, userId: string) {
  const existing = await db.query<
    Pick<PasskeyRow, "credential_id" | "transports">
  >("SELECT credential_id, transports FROM passkeys WHERE user_id = $1", [
    userId,
  ]);
  return existing.rows.map((row) => ({
    id: row.credential_id,
    transports: row.transports,
  }));
}

export async function removePasskey(
  pool: Database,
  userId: string,
  credentialId: string,
) {
  return withTransaction(pool, async (client) => {
    // Serialize removals and check the current login methods under the lock.
    const account = await client.query<{ password_hash: string | null }>(
      `SELECT password_hash FROM users WHERE id = $1${forUpdate(client)}`,
      [userId],
    );
    const keys = await client.query<Pick<PasskeyRow, "credential_id">>(
      "SELECT credential_id FROM passkeys WHERE user_id = $1",
      [userId],
    );
    if (!keys.rows.some((row) => row.credential_id === credentialId))
      return "missing";
    if (account.rows[0]?.password_hash === null && keys.rows.length === 1)
      return "last";
    await client.query(
      "DELETE FROM passkeys WHERE credential_id = $1 AND user_id = $2",
      [credentialId, userId],
    );
    return "removed";
  });
}

export async function authenticatePasskey(
  pool: Database,
  credentialId: string,
  verify: (
    credential: WebAuthnCredential,
  ) => Promise<VerifiedAuthenticationResponse>,
) {
  async function checkCredential(db: Queryable) {
    const result = await db.query<PasskeyRow>(
      `SELECT credential_id, user_id, public_key, counter, transports,
              device_type, backed_up, created_at, last_used_at
       FROM passkeys
       WHERE credential_id = $1${forUpdate(db)}`,
      [credentialId],
    );
    const row = result.rows[0];
    if (!row) return undefined;
    try {
      const verification = await verify({
        counter: numericCounter(row.counter),
        id: row.credential_id,
        publicKey: new Uint8Array(row.public_key),
        transports: row.transports,
      });
      if (verification.verified)
        return { row, info: verification.authenticationInfo };
    } catch {
      return undefined;
    }
  }

  // PostgreSQL verifies under a row lock. SQLite rechecks the key and counter
  // in the write transaction after verification.
  const checked =
    pool.dialect === "sqlite" ? await checkCredential(pool) : undefined;
  return withTransaction(pool, async (client) => {
    const credential =
      pool.dialect === "sqlite" ? checked : await checkCredential(client);
    if (!credential) return undefined;
    const { row, info } = credential;
    const updated = await client.query(
      `UPDATE passkeys
       SET counter = $1, device_type = $2, backed_up = $3, last_used_at = ${sqlNow(client)}
       WHERE credential_id = $4 AND user_id = $5 AND public_key = $6 AND counter = $7`,
      [
        info.newCounter,
        info.credentialDeviceType,
        info.credentialBackedUp,
        row.credential_id,
        row.user_id,
        row.public_key,
        row.counter,
      ],
    );
    if (!updated.rowCount) return undefined;
    return createSession(client, row.user_id);
  });
}
