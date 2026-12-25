import crypto from "node:crypto";
import {
  type Database,
  forUpdate,
  isUniqueViolation,
  type Queryable,
  sqlNow,
} from "./database.js";
import { createApiToken } from "./server-api-token-store.js";
import { generateAccessToken, hashApiSecret } from "./server-api-tokens.js";
import { iso, makeId, nowIso, withTransaction } from "./server-support.js";

export const deviceLifetimeSeconds = 10 * 60;
const userCodeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

type DeviceAuthorizationRow = {
  id: string;
  client_name: string;
  expires_at: Date | string;
  approved_by_user_id: string | null;
  approved_at: Date | string | null;
  consumed_at: Date | string | null;
};

type DeviceInspectionRow = {
  client_name: string;
  expires_at: Date | string;
};

type TokenExchangeResult =
  | { error: "authorization_pending" | "expired_token" | "invalid_grant" }
  | { accessToken: string; expiresAt: string };

export async function startDeviceAuthorization(
  pool: Queryable,
  clientName: string,
) {
  await pool.query(
    `DELETE FROM device_authorizations WHERE expires_at <= ${sqlNow(pool)}`,
  );
  const deviceCode = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(
    Date.now() + deviceLifetimeSeconds * 1000,
  ).toISOString();
  const userCode = await insertDeviceAuthorization(
    pool,
    deviceCode,
    clientName,
    expiresAt,
  );

  return { deviceCode, userCode };
}

export async function inspectDeviceCode(db: Queryable, userCode: string) {
  const result = await db.query<DeviceInspectionRow>(
    `SELECT client_name, expires_at
     FROM device_authorizations
     WHERE user_code = $1
       AND expires_at > ${sqlNow(db)}
       AND approved_at IS NULL
       AND consumed_at IS NULL`,
    [userCode],
  );
  const row = result.rows[0];

  return row
    ? { clientName: row.client_name, expiresAt: iso(row.expires_at), userCode }
    : undefined;
}

export async function approveDeviceCode(
  db: Queryable,
  userId: string,
  userCode: string,
) {
  const result = await db.query<{ client_name: string }>(
    `UPDATE device_authorizations
     SET approved_by_user_id = $1, approved_at = $2
     WHERE user_code = $3
       AND expires_at > ${sqlNow(db)}
       AND approved_at IS NULL
       AND consumed_at IS NULL
     RETURNING client_name`,
    [userId, nowIso(), userCode],
  );

  return result.rows[0]?.client_name;
}

async function insertDeviceAuthorization(
  pool: Queryable,
  deviceCode: string,
  clientName: string,
  expiresAt: string,
): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const userCode = generateUserCode();
    try {
      await pool.query(
        `INSERT INTO device_authorizations
           (id, device_code_hash, user_code, client_name, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          makeId("device"),
          hashApiSecret(deviceCode),
          userCode,
          clientName,
          nowIso(),
          expiresAt,
        ],
      );
      return userCode;
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
    }
  }
  throw new Error("Could not allocate a unique device code");
}

export async function exchangeDeviceCode(
  pool: Database,
  deviceCode: string,
): Promise<TokenExchangeResult> {
  return withTransaction(pool, async (client) => {
    const result = await client.query<DeviceAuthorizationRow>(
      `SELECT id, client_name, expires_at, approved_by_user_id, approved_at, consumed_at
       FROM device_authorizations
       WHERE device_code_hash = $1${forUpdate(client)}`,
      [hashApiSecret(deviceCode)],
    );
    const row = result.rows[0];
    if (!row || row.consumed_at) {
      return { error: "invalid_grant" };
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      return { error: "expired_token" };
    }
    if (!row.approved_by_user_id || !row.approved_at) {
      return { error: "authorization_pending" };
    }

    const accessToken = generateAccessToken();
    const issued = await createApiToken(client, row.approved_by_user_id, {
      id: makeId("token"),
      name: row.client_name,
      accessToken,
    });
    if (!issued?.created) throw new Error("Could not allocate a unique token");
    await client.query(
      "UPDATE device_authorizations SET consumed_at = $1 WHERE id = $2",
      [issued.token.createdAt, row.id],
    );
    return { accessToken, expiresAt: issued.token.expiresAt };
  });
}

function generateUserCode(): string {
  const bytes = crypto.randomBytes(8);
  const characters = Array.from(bytes, (byte) => {
    return userCodeAlphabet[byte % userCodeAlphabet.length];
  }).join("");
  return `${characters.slice(0, 4)}-${characters.slice(4)}`;
}
