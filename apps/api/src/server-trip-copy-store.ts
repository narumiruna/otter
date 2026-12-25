import {
  type Currency,
  type ExchangeRates,
  isCurrency,
} from "@narumitw/otter-core/money";
import { type Database, forUpdate, type Queryable } from "./database.js";
import {
  apiWritesDisabledMessage,
  lockTripNamesForUser,
  makeId,
  nowIso,
  tripNameExistsForUser,
  withTransaction,
} from "./server-support.js";
import { insertTripExchangeRate } from "./server-trip-rate-store.js";

export type TripCopyTemplate = {
  name: string;
  baseCurrency: Currency;
  visaSettlementEnabled?: boolean;
  visaSettlementCurrency?: Currency | null;
  participants: readonly { name: string }[];
  exchangeRates?: Readonly<ExchangeRates>;
};

export function tripCopyName(
  name: string,
  index: number,
  kind: "copy" | "restored" = "copy",
): string {
  const suffix = ` (${kind}${index === 1 ? "" : ` ${index}`})`;
  let prefix = "";
  for (const character of name) {
    if (prefix.length + character.length > 100 - suffix.length) break;
    prefix += character;
  }
  return `${prefix.trimEnd()}${suffix}`;
}

// Caller holds the owner's name lock. A restore keeps the original name when available.
export async function availableTripName(
  db: Queryable,
  userId: string,
  name: string,
  kind: "copy" | "restored",
) {
  if (kind === "restored" && !(await tripNameExistsForUser(db, userId, name)))
    return name;
  for (let index = 1; ; index++) {
    const candidate = tripCopyName(name, index, kind);
    if (!(await tripNameExistsForUser(db, userId, candidate))) return candidate;
  }
}

// Insert the parts common to a copy and a restore, within the caller's transaction.
export async function insertTripTemplate(
  db: Queryable,
  userId: string,
  template: TripCopyTemplate,
) {
  db.ensureMemberReference?.(userId);
  const id = db.newTripId ?? makeId("trip");
  const createdAt = nowIso();
  await db.query(
    `INSERT INTO trips (id, owner_id, name, base_currency, created_at, visa_settlement_enabled, visa_settlement_currency)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      userId,
      db.reservedName ?? template.name,
      template.baseCurrency,
      createdAt,
      template.visaSettlementEnabled ?? false,
      template.visaSettlementCurrency ?? null,
    ],
  );
  await db.query(
    `INSERT INTO trip_members (id, trip_id, user_id, role, created_at)
     VALUES ($1, $2, $3, 'owner', $4)`,
    [makeId("member"), id, userId, createdAt],
  );

  const participantIds: string[] = [];
  for (const [index, person] of template.participants.entries()) {
    const participantId = makeId("participant");
    participantIds.push(participantId);
    // Reads sort by time then ID. Keep the order that assigns rounding remainders.
    await db.query(
      `INSERT INTO participants (id, trip_id, name, created_at)
       VALUES ($1, $2, $3, $4)`,
      [
        participantId,
        id,
        person.name,
        new Date(Date.parse(createdAt) + index).toISOString(),
      ],
    );
  }

  const exchangeRates: ExchangeRates = { [template.baseCurrency]: 1 };
  for (const [currency, rate] of Object.entries(template.exchangeRates ?? {})) {
    if (
      currency === template.baseCurrency ||
      rate === undefined ||
      !isCurrency(currency)
    )
      continue;
    exchangeRates[currency] = await insertTripExchangeRate(
      db,
      id,
      currency,
      rate,
    );
  }
  return { id, participantIds, exchangeRates };
}

// A cross-ledger copy supplies the final reserved name and the source rates.
export async function copyTripTemplate(
  db: Queryable,
  userId: string,
  template: TripCopyTemplate,
): Promise<string> {
  return (await insertTripTemplate(db, userId, template)).id;
}

export async function copyTrip(
  pool: Database,
  userId: string,
  tripId: string,
  usesApiToken: boolean,
): Promise<{ id: string } | { error: string; status: 403 | 404 }> {
  return withTransaction(pool, async (client) => {
    // Match other same-trip writers' lock order; reject guests before
    // taking the owner's name-allocation lock.
    const locked = await client.query<{ allow_api_writes: boolean }>(
      `SELECT allow_api_writes FROM trips WHERE id = $1${forUpdate(client)}`,
      [tripId],
    );
    if (!locked.rowCount) return { error: "找不到旅行", status: 404 } as const;
    const source = await client.query<{
      name: string;
      base_currency: Currency;
      visa_settlement_enabled: boolean;
      visa_settlement_currency: Currency | null;
      role: string;
    }>(
      `SELECT trips.name, trips.base_currency, trips.visa_settlement_enabled, trips.visa_settlement_currency, trip_members.role
       FROM trips JOIN trip_members ON trip_members.trip_id = trips.id
       WHERE trips.id = $1 AND trip_members.user_id = $2`,
      [tripId, userId],
    );
    const template = source.rows[0];
    if (!template) return { error: "找不到旅行", status: 404 } as const;
    if (usesApiToken && !locked.rows[0].allow_api_writes) {
      return { error: apiWritesDisabledMessage, status: 403 } as const;
    }
    if (template.role !== "owner") {
      return { error: "只有擁有者可複製群組", status: 403 } as const;
    }
    await lockTripNamesForUser(client, userId);
    const participants = await client.query<{ name: string }>(
      `SELECT name FROM participants WHERE trip_id = $1 ORDER BY created_at, id`,
      [tripId],
    );

    const name = await availableTripName(client, userId, template.name, "copy");
    const id = await copyTripTemplate(client, userId, {
      name,
      baseCurrency: template.base_currency,
      visaSettlementEnabled: template.visa_settlement_enabled,
      visaSettlementCurrency: template.visa_settlement_currency,
      participants: participants.rows,
    });
    await client.query(
      `INSERT INTO trip_exchange_rates (trip_id, currency, rate_to_base)
       SELECT $1, currency, rate_to_base FROM trip_exchange_rates WHERE trip_id = $2`,
      [id, tripId],
    );
    return { id };
  });
}
