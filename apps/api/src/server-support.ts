import crypto from "node:crypto";
import type {
  ExchangeRateInfo,
  ExpenseSnapshot,
  User as PublicUser,
  Trip,
  TripCollaborator,
  TripPayload,
  TripRole,
  TripShareLink,
  VersionedTrip,
} from "@narumitw/otter-contracts";
import { type Currency, isCurrency } from "@narumitw/otter-core/money";
import {
  calculateBalances,
  calculateSettlements,
} from "@narumitw/otter-core/settlement";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { forUpdate, type Queryable, sqlNow } from "./database.js";

import {
  bearerTokenFromRequest,
  userFromApiToken,
} from "./server-api-tokens.js";
import type { OtterContext, OtterMiddleware } from "./server-http.js";

export { withTransaction } from "./database.js";

export type User = PublicUser & {
  passwordHash: string | null;
  createdAt: string;
};

export type Session = {
  id: string;
  userId: string;
  expiresAt: string;
};

export type { TripRole } from "@narumitw/otter-contracts";

export type LoadedTrip = VersionedTrip & {
  currentUserRole?: TripRole;
  collaborators?: TripCollaborator[];
  shareLinks?: TripShareLink[];
};

type UserRow = PublicUser & {
  password_hash: string | null;
  created_at: Date | string;
};

type TripRow = {
  id: string;
  owner_id: string;
  name: string;
  base_currency: string;
  archived_at: Date | string | null;
  allow_api_writes: boolean;
  visa_settlement_enabled: boolean;
  visa_settlement_currency: string | null;
  created_at: Date | string;
  current_user_role?: TripRole;
};

type ParticipantRow = {
  id: string;
  name: string;
  settled_by_id: string | null;
};

type ExpenseRow = {
  version: number;
  snapshot: ExpenseSnapshot;
  id: string;
};

type SettlementPaymentRow = {
  id: string;
  from_id: string;
  to_id: string;
  amount_minor: string | number;
  currency: string;
  paid_at: Date | string;
  exchange_rate:
    | import("@narumitw/otter-core/money").ExpenseExchangeRate
    | null;
  exchange_rate_bridge:
    | import("@narumitw/otter-core/money").ExchangeRateBridge
    | null;
  note: string;
  created_at: Date | string;
};

type ExchangeRateRow = {
  currency: string;
  rate_to_base: string | number;
};

type TripMemberRow = {
  user_id: string;
  name: string;
  username: string;
  role: TripRole;
  created_at: Date | string;
};

type TripShareLinkRow = {
  id: string;
  mode: TripShareLink["mode"];
  created_at: Date | string;
  revoked_at: Date | string | null;
  expires_at: Date | string | null;
};

export const isProduction = process.env.NODE_ENV === "production";
export { isDateOnly } from "@narumitw/otter-core/date";

const sessionDays = 7;
const sessionMaxAgeSeconds = sessionDays * 24 * 60 * 60;
const passwordIterations = 210_000;

export function publicUser(user: PublicUser): PublicUser {
  return {
    username: user.username,
    role: user.role,
    id: user.id,
    name: user.name,
  };
}

export function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export { normalizeUsername } from "@narumitw/otter-core/username";

function derivePassword(
  password: string,
  salt: string,
  iterations: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(password, salt, iterations, 32, "sha256", (error, key) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(key);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = (
    await derivePassword(password, salt, passwordIterations)
  ).toString("hex");
  return `pbkdf2:${passwordIterations}:${salt}:${hash}`;
}

export async function verifyPassword(
  password: string,
  passwordHash: string,
): Promise<boolean> {
  const [algorithm, iterationsText, salt, hash] = passwordHash.split(":");
  const iterations = Number(iterationsText);

  if (
    algorithm !== "pbkdf2" ||
    !Number.isSafeInteger(iterations) ||
    iterations < 1 ||
    !salt ||
    !hash ||
    !/^[0-9a-f]{64}$/i.test(hash)
  ) {
    return false;
  }

  const candidateBuffer = await derivePassword(password, salt, iterations);
  const hashBuffer = Buffer.from(hash, "hex");

  return crypto.timingSafeEqual(hashBuffer, candidateBuffer);
}

export function requestBody(context: OtterContext): Record<string, unknown> {
  const body = context.get("requestBody");
  return body && typeof body === "object"
    ? (body as Record<string, unknown>)
    : {};
}

export function stringField(
  body: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = body[field];
  return typeof value === "string" ? value.trim() : undefined;
}

export function sendError(
  context: OtterContext,
  status: ContentfulStatusCode,
  error: string,
  code?: string,
) {
  return context.json({ error, code }, status);
}

export function getCookie(req: Request, name: string): string | undefined {
  const cookieHeader = req.headers.get("cookie");
  if (!cookieHeader) {
    return undefined;
  }

  for (const cookie of cookieHeader.split(";")) {
    const [rawName, ...rawValue] = cookie.trim().split("=");
    if (rawName === name) {
      try {
        return decodeURIComponent(rawValue.join("="));
      } catch {
        return undefined;
      }
    }
  }

  return undefined;
}

function secureCookieAttribute(): string {
  if (process.env.COOKIE_SECURE === "true") {
    return "; Secure";
  }
  if (process.env.COOKIE_SECURE === "false") {
    return "";
  }
  return process.env.NODE_ENV === "production" ? "; Secure" : "";
}

export function sessionCookieHeader(sessionId: string): string {
  return `otter_session=${encodeURIComponent(sessionId)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${sessionMaxAgeSeconds}${secureCookieAttribute()}`;
}

export function clearSessionCookieHeader(): string {
  return `otter_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secureCookieAttribute()}`;
}

export function setSessionCookie(context: OtterContext, sessionId: string) {
  context.header("Set-Cookie", sessionCookieHeader(sessionId));
}

export function clearSessionCookie(context: OtterContext) {
  context.header("Set-Cookie", clearSessionCookieHeader());
}

// Responses use the captured committed trip. No external rates are fetched here.
export type BuildTripPayload = (trip: LoadedTrip) => Promise<TripPayload>;

export function tripPayload(
  trip: LoadedTrip,
  exchangeRateInfo?: ExchangeRateInfo,
): TripPayload {
  const { collaborators, currentUserRole, shareLinks, ...plainTrip } = trip;
  return {
    balances: calculateBalances(plainTrip),
    ...(exchangeRateInfo ? { exchangeRateInfo } : {}),
    settlements: calculateSettlements(plainTrip),
    trip: plainTrip,
    ...(currentUserRole ? { currentUserRole } : {}),
    ...(collaborators ? { collaborators } : {}),
    ...(shareLinks ? { shareLinks } : {}),
  };
}

export function participantExists(trip: Trip, participantId: string): boolean {
  return trip.participants.some(
    (participant) => participant.id === participantId,
  );
}

export const apiWritesDisabledMessage = "此群組不允許透過 API Token 修改";

export function archivedTripResponse(context: OtterContext) {
  return sendError(context, 409, "支出群組已封存，請先還原");
}

export function participantNameExists(
  trip: Trip,
  name: string,
  exceptParticipantId?: string,
): boolean {
  const normalized = name.trim().toLocaleLowerCase();
  return trip.participants.some(
    (participant) =>
      participant.id !== exceptParticipantId &&
      participant.name.trim().toLocaleLowerCase() === normalized,
  );
}

// Serialize name checks and writes across create, restore, rename, and copy.
// Existing-trip mutations must lock the trip before this user row.
export async function lockTripNamesForUser(db: Queryable, userId: string) {
  await db.query(`SELECT id FROM users WHERE id = $1${forUpdate(db)}`, [
    userId,
  ]);
}

export async function tripNameExistsForUser(
  db: Queryable,
  ownerId: string,
  name: string,
  exceptTripId?: string,
): Promise<boolean> {
  if (db.dialect === "sqlite") {
    // SQLite lower() only folds ASCII. The writer lock covers this check.
    const { rows } = await db.query<{ name: string }>(
      "SELECT name FROM trips WHERE owner_id = $1 AND ($2 IS NULL OR id <> $2)",
      [ownerId, exceptTripId ?? null],
    );
    const key = name.trim().toLowerCase();
    return rows.some((row) => row.name.trim().toLowerCase() === key);
  }
  const result = await db.query(
    `SELECT 1
     FROM trips
     WHERE owner_id = $1
       AND lower(trim(name)) = lower(trim($2))
       AND (CAST($3 AS text) IS NULL OR id <> $3)
     LIMIT 1`,
    [ownerId, name, exceptTripId ?? null],
  );
  return result.rows.length > 0;
}

export function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function dateOnly(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString().slice(0, 10)
    : value.slice(0, 10);
}

export function todayDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export function currencyFromDb(value: string): Currency {
  if (!isCurrency(value)) {
    throw new Error(`Unsupported currency in database: ${value}`);
  }
  return value;
}

function rowToUser(row: UserRow): User {
  return {
    createdAt: iso(row.created_at),
    username: row.username,
    role: row.role,
    id: row.id,
    name: row.name,
    passwordHash: row.password_hash,
  };
}

function rowToTrip(
  row: TripRow,
): Omit<Trip, "expenses" | "participants" | "settlementPayments"> {
  return {
    archivedAt: row.archived_at ? iso(row.archived_at) : null,
    allowApiWrites: row.allow_api_writes,
    visaSettlementEnabled: row.visa_settlement_enabled,
    ...(row.visa_settlement_currency
      ? { visaSettlementCurrency: currencyFromDb(row.visa_settlement_currency) }
      : {}),
    baseCurrency: currencyFromDb(row.base_currency),
    createdAt: iso(row.created_at),
    id: row.id,
    name: row.name,
    ownerId: row.owner_id,
  };
}

export function currentUser(context: OtterContext): User {
  const user = context.get("user");
  if (!user) {
    throw new Error("Authenticated user is missing from Hono context");
  }
  return user;
}

export async function findUserByUsername(
  db: Queryable,
  username: string,
): Promise<User | undefined> {
  if (db.principal) {
    const candidate = db.principal.collaborator;
    return candidate?.username === username ? candidate : undefined;
  }
  const result = await db.query<UserRow>(
    `SELECT id, name, username, role, password_hash, created_at
     FROM users
     WHERE username = $1
       AND NOT EXISTS (SELECT 1 FROM trip_share_links WHERE guest_user_id = users.id)`,
    [username],
  );
  const row = result.rows[0];
  return row ? rowToUser(row) : undefined;
}

export async function createSession(
  db: Queryable,
  userId: string,
): Promise<Session> {
  const session = {
    expiresAt: new Date(Date.now() + sessionMaxAgeSeconds * 1000).toISOString(),
    id: crypto.randomBytes(32).toString("hex"),
    userId,
  };
  await db.query(
    `INSERT INTO sessions (id, user_id, expires_at)
     VALUES ($1, $2, $3)`,
    [session.id, session.userId, session.expiresAt],
  );
  return session;
}

export async function userFromSessionRequest(
  db: Queryable,
  req: Request,
): Promise<User | undefined> {
  if (db.principal) return db.principal.session;
  const sessionId = getCookie(req, "otter_session");
  if (!sessionId) {
    return undefined;
  }

  await db.query(
    `DELETE FROM sessions WHERE id = $1 AND expires_at <= ${sqlNow(db)}`,
    [sessionId],
  );
  const result = await db.query<UserRow>(
    `SELECT users.id, users.name, users.username, users.role, users.password_hash, users.created_at
     FROM sessions
     JOIN users ON users.id = sessions.user_id
     WHERE sessions.id = $1 AND sessions.expires_at > ${sqlNow(db)}`,
    [sessionId],
  );
  const row = result.rows[0];
  return row ? rowToUser(row) : undefined;
}

export async function userFromRequest(
  db: Queryable,
  req: Request,
): Promise<User | undefined> {
  if (db.principal) return db.principal.user;
  if (req.headers.get("authorization")) {
    const bearerToken = bearerTokenFromRequest(req);
    return bearerToken ? userFromApiToken(db, bearerToken) : undefined;
  }
  return userFromSessionRequest(db, req);
}

function requireAuthenticatedUser(
  db: Queryable,
  authenticate: (db: Queryable, request: Request) => Promise<User | undefined>,
): OtterMiddleware {
  return async (context: OtterContext, next) => {
    const user = await authenticate(db, context.req.raw);
    if (!user) {
      return context.json({ error: "請先登入" }, 401);
    }

    context.set("user", user);
    await next();
  };
}

export function requireUser(db: Queryable): OtterMiddleware {
  return requireAuthenticatedUser(db, userFromRequest);
}

export const privateBrowserRequest: OtterMiddleware = async (context, next) => {
  context.header("Cache-Control", "private, no-store");
  if (
    context.req.header("authorization") !== undefined ||
    context.req.header("X-Otter-Share-Token") !== undefined
  ) {
    return sendError(context, 401, "請先登入");
  }
  await next();
};

export function requireSessionUser(db: Queryable): OtterMiddleware {
  return requireAuthenticatedUser(db, userFromSessionRequest);
}

export async function loadTripForUser(
  db: Queryable,
  userId: string,
  tripId: string,
): Promise<LoadedTrip | undefined> {
  return loadTrip(db, tripId, userId);
}

export async function loadTripById(
  db: Queryable,
  tripId: string,
): Promise<LoadedTrip | undefined> {
  return loadTrip(db, tripId);
}

async function loadTrip(
  db: Queryable,
  tripId: string,
  userId?: string,
): Promise<LoadedTrip | undefined> {
  const tripResult = userId
    ? await db.query<TripRow>(
        `SELECT trips.id, trips.owner_id, trips.name, trips.base_currency, trips.archived_at, trips.allow_api_writes, trips.visa_settlement_enabled, trips.visa_settlement_currency, trips.created_at,
                trip_members.role AS current_user_role
         FROM trips
         JOIN trip_members ON trip_members.trip_id = trips.id
         WHERE trips.id = $1 AND trip_members.user_id = $2
         AND NOT EXISTS (SELECT 1 FROM trip_share_links link
          WHERE link.guest_user_id = trip_members.user_id
            AND (link.revoked_at IS NOT NULL OR link.expires_at <= ${sqlNow(db)}))`,
        [tripId, userId],
      )
    : await db.query<TripRow>(
        `SELECT id, owner_id, name, base_currency, archived_at, allow_api_writes, visa_settlement_enabled, visa_settlement_currency, created_at
         FROM trips
         WHERE id = $1`,
        [tripId],
      );
  const tripRow = tripResult.rows[0];
  if (!tripRow) {
    return undefined;
  }

  const readParticipants = () =>
    db.query<ParticipantRow>(
      `SELECT id, name, settled_by_id
       FROM participants
       WHERE trip_id = $1
       ORDER BY created_at, id`,
      [tripId],
    );
  const readExpenses = () =>
    db.query<ExpenseRow>(
      db.dialect === "sqlite"
        ? "SELECT id, version, snapshot FROM expense_snapshots WHERE trip_id = $1 ORDER BY created_at, id"
        : `SELECT id, version, expense_revision_snapshot(expenses) AS snapshot
       FROM expenses
       WHERE trip_id = $1
       ORDER BY created_at, id`,
      [tripId],
    );
  const readPayments = () =>
    db.query<SettlementPaymentRow>(
      `SELECT id, from_id, to_id, amount_minor, currency, CAST(paid_at AS text) AS paid_at, exchange_rate, exchange_rate_bridge, note, created_at
       FROM settlement_payments
       WHERE trip_id = $1
       ORDER BY paid_at, created_at, id`,
      [tripId],
    );
  const readExchangeRates = () =>
    db.query<ExchangeRateRow>(
      `SELECT currency, rate_to_base
       FROM trip_exchange_rates
       WHERE trip_id = $1`,
      [tripId],
    );
  const readMembers = async () =>
    tripRow.current_user_role === "owner"
      ? db.query<TripMemberRow>(
          `SELECT users.id AS user_id, users.name, users.username, trip_members.role, trip_members.created_at
           FROM trip_members
           JOIN users ON users.id = trip_members.user_id
           WHERE trip_members.trip_id = $1
             AND NOT EXISTS (SELECT 1 FROM trip_share_links WHERE guest_user_id = users.id)
           ORDER BY CASE trip_members.role WHEN 'owner' THEN 0 ELSE 1 END, trip_members.created_at`,
          [tripId],
        )
      : { rows: [] };
  const readShareLinks = async () =>
    tripRow.current_user_role === "owner"
      ? db.query<TripShareLinkRow>(
          `SELECT id, mode, created_at, revoked_at, expires_at
           FROM trip_share_links
           WHERE trip_id = $1
           ORDER BY created_at DESC, id`,
          [tripId],
        )
      : { rows: [] };

  // Independent Pool queries can use separate connections. A transaction client
  // (or another single Queryable) must finish each query before starting another.
  const [
    participantsResult,
    expensesResult,
    settlementPaymentsResult,
    exchangeRatesResult,
    tripMembersResult,
    shareLinksResult,
  ] =
    "connect" in db && !("release" in db)
      ? await Promise.all([
          readParticipants(),
          readExpenses(),
          readPayments(),
          readExchangeRates(),
          readMembers(),
          readShareLinks(),
        ])
      : ([
          await readParticipants(),
          await readExpenses(),
          await readPayments(),
          await readExchangeRates(),
          await readMembers(),
          await readShareLinks(),
        ] as const);

  const exchangeRates: Partial<Record<Currency, number>> = Object.fromEntries(
    exchangeRatesResult.rows.map((row) => [
      currencyFromDb(row.currency),
      Number(row.rate_to_base),
    ]),
  );
  if (exchangeRatesResult.rows.length > 0) {
    exchangeRates[currencyFromDb(tripRow.base_currency)] = 1;
  }

  return {
    ...rowToTrip(tripRow),
    ...(tripRow.current_user_role
      ? { currentUserRole: tripRow.current_user_role }
      : {}),
    ...(exchangeRatesResult.rows.length > 0 ? { exchangeRates } : {}),
    collaborators: tripMembersResult.rows.map((row) => ({
      createdAt: iso(row.created_at),
      username: db.principal?.profiles?.[row.user_id]?.username ?? row.username,
      name: db.principal?.profiles?.[row.user_id]?.name ?? row.name,
      role: row.role,
      userId: row.user_id,
    })),
    expenses: expensesResult.rows.map((row) => {
      const receiptId = row.snapshot.receipt?.id;
      return {
        ...row.snapshot.expense,
        createdAt: iso(row.snapshot.expense.createdAt),
        version: row.version,
        ...(receiptId
          ? {
              receiptId,
              receiptUrl: `/api/trips/${encodeURIComponent(tripId)}/expenses/${encodeURIComponent(row.id)}/receipt`,
            }
          : {}),
      };
    }),
    participants: participantsResult.rows.map((row) => ({
      id: row.id,
      name: row.name,
      ...(row.settled_by_id ? { settledById: row.settled_by_id } : {}),
    })),
    settlementPayments: settlementPaymentsResult.rows.map((row) => ({
      amountMinor: Number(row.amount_minor),
      createdAt: iso(row.created_at),
      currency: currencyFromDb(row.currency),
      fromId: row.from_id,
      id: row.id,
      note: row.note,
      paidAt: dateOnly(row.paid_at),
      ...(row.exchange_rate ? { exchangeRate: row.exchange_rate } : {}),
      ...(row.exchange_rate_bridge
        ? { exchangeRateBridge: row.exchange_rate_bridge }
        : {}),
      toId: row.to_id,
    })),
    shareLinks: shareLinksResult.rows.map((row) => ({
      mode: row.mode,
      createdAt: iso(row.created_at),
      expiresAt: row.expires_at ? iso(row.expires_at) : null,
      id: row.id,
      revokedAt: row.revoked_at ? iso(row.revoked_at) : null,
    })),
  };
}
