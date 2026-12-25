import type {
  ApiToken,
  CreateApiTokenRequest,
} from "@narumitw/otter-contracts";
import { type Queryable, sqlNow } from "./database.js";
import { apiTokenLifetimeSeconds, hashApiSecret } from "./server-api-tokens.js";
import { iso, nowIso } from "./server-support.js";

type ApiTokenRow = {
  id: string;
  name: string;
  created_at: Date | string;
  expires_at: Date | string;
};

function publicApiToken(row: ApiTokenRow) {
  return {
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    id: row.id,
    name: row.name,
  };
}

export async function listApiTokens(
  db: Queryable,
  userId: string,
): Promise<ApiToken[]> {
  const result = await db.query<ApiTokenRow>(
    `SELECT id, name, created_at, expires_at
     FROM api_tokens
     WHERE user_id = $1
       AND revoked_at IS NULL
       AND expires_at > ${sqlNow(db)}
     ORDER BY created_at DESC, id DESC`,
    [userId],
  );

  return result.rows.map(publicApiToken);
}

export async function createApiToken(
  db: Queryable,
  userId: string,
  { id, name, accessToken }: CreateApiTokenRequest,
): Promise<{ token: ApiToken; created: boolean } | undefined> {
  const tokenHash = hashApiSecret(accessToken);
  const createdAt = nowIso();
  const token = {
    createdAt,
    expiresAt: new Date(
      Date.now() + apiTokenLifetimeSeconds * 1000,
    ).toISOString(),
    id,
    name,
  };
  const inserted = await db.query(
    `INSERT INTO api_tokens
       (id, user_id, token_hash, name, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO NOTHING`,
    [token.id, userId, tokenHash, token.name, token.createdAt, token.expiresAt],
  );
  if (inserted.rowCount === 1) {
    return { token, created: true };
  }

  const existing = await db.query<ApiTokenRow>(
    `SELECT id, name, created_at, expires_at
     FROM api_tokens
     WHERE id = $1
       AND user_id = $2
       AND token_hash = $3
       AND revoked_at IS NULL
       AND expires_at > ${sqlNow(db)}`,
    [id, userId, tokenHash],
  );

  const row = existing.rows[0];
  return row ? { token: publicApiToken(row), created: false } : undefined;
}

export async function revokeApiToken(
  db: Queryable,
  userId: string,
  token: { id: string } | { accessToken: string },
): Promise<boolean> {
  const byId = "id" in token;
  const result = await db.query(
    `UPDATE api_tokens
     SET revoked_at = $1
     WHERE ${byId ? "id" : "token_hash"} = $2 AND user_id = $3 AND revoked_at IS NULL`,
    [nowIso(), byId ? token.id : hashApiSecret(token.accessToken), userId],
  );

  return result.rowCount === 1;
}
