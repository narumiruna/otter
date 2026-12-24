import {
  type TripBackup,
  type TripBackupV3,
  validateTripBackupV1,
} from "@narumitw/otter-core/backup";
import type { Database } from "./database.js";
import { restoreTrip } from "./server-backup-store.js";
import { ExpenseRateError } from "./server-expense-rates.js";
import type { OtterApp, OtterMiddleware } from "./server-http.js";
import { parseRequestBody } from "./server-http.js";
import {
  type BuildTripPayload,
  currentUser,
  isDateOnly,
  type LoadedTrip,
  loadTripForUser,
  nowIso,
  requestBody,
  sendError,
} from "./server-support.js";

// Require a real calendar date and an explicit offset in PostgreSQL's range.
// SQLite sorts created_at as text, so store every instant in the same UTC form.
function normalizeCreationTimes(rows: { createdAt: string }[]) {
  for (const row of rows) {
    const { createdAt } = row;
    const date = new Date(createdAt);
    if (
      !isDateOnly(createdAt.slice(0, 10)) ||
      createdAt.startsWith("0000-") ||
      !/^T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-](?:0\d|1[0-5]):\d{2})$/.test(
        createdAt.slice(10),
      ) ||
      !Number.isFinite(date.getTime()) ||
      date.getUTCFullYear() < 1 ||
      date.getUTCFullYear() > 9999
    )
      throw new Error("備份建立時間格式錯誤");
    row.createdAt = date.toISOString();
  }
}

export function registerBackupRoutes(
  app: OtterApp,
  pool: Database,
  mustBeSignedIn: OtterMiddleware,
  buildTripPayload: BuildTripPayload,
) {
  app.get(
    "/api/trips/:tripId/backup",
    mustBeSignedIn,
    parseRequestBody,
    async (context) => {
      const trip = await loadTripForUser(
        pool,
        currentUser(context).id,
        context.req.param("tripId"),
      );
      if (!trip) {
        return sendError(context, 404, "找不到旅行");
      }
      if (trip.currentUserRole !== "owner") {
        return sendError(context, 403, "只有擁有者可下載完整備份");
      }
      return context.json(tripBackupV3(trip));
    },
  );

  app.post(
    "/api/trips/restore",
    mustBeSignedIn,
    parseRequestBody,
    async (context) => {
      const user = currentUser(context);
      let backup: TripBackup;
      try {
        const body = requestBody(context);
        const input = "version" in body ? body : body.backup;
        backup = validateTripBackupV1(input);
        normalizeCreationTimes(backup.trip.expenses);
        normalizeCreationTimes(backup.trip.settlementPayments ?? []);
      } catch (error) {
        return sendError(
          context,
          400,
          error instanceof Error ? error.message : "備份格式錯誤",
        );
      }

      let tripId: string;
      try {
        tripId = await restoreTrip(pool, user, backup);
      } catch (error) {
        if (error instanceof ExpenseRateError)
          return sendError(context, 400, error.message);
        throw error;
      }

      const restored = await loadTripForUser(pool, user.id, tripId);
      if (!restored) {
        throw new Error("Trip disappeared after restore");
      }
      return context.json(await buildTripPayload(restored), 201);
    },
  );
}

function tripBackupV3(trip: LoadedTrip): TripBackupV3 {
  return {
    exportedAt: nowIso(),
    trip: {
      baseCurrency: trip.baseCurrency,
      visaSettlementEnabled: trip.visaSettlementEnabled ?? false,
      ...(trip.visaSettlementCurrency
        ? { visaSettlementCurrency: trip.visaSettlementCurrency }
        : {}),
      ...(trip.exchangeRates ? { exchangeRates: trip.exchangeRates } : {}),
      expenses: trip.expenses.map((expense) => ({
        amountMinor: expense.amountMinor,
        category: expense.category,
        createdAt: expense.createdAt,
        currency: expense.currency,
        ...(expense.visaExchangeRate
          ? { visaExchangeRate: expense.visaExchangeRate }
          : {}),
        exchangeRate: requiredSavedRate(expense.exchangeRate),
        ...(expense.exchangeRateBridge
          ? { exchangeRateBridge: expense.exchangeRateBridge }
          : {}),
        description: expense.description,
        expenseDate: expense.expenseDate,
        id: expense.id,
        paidById: expense.paidById,
        participantIds: expense.participantIds,
        ...(expense.participantShares
          ? { participantShares: expense.participantShares }
          : {}),
        tags: expense.tags ?? [],
      })),
      name: trip.name,
      participants: trip.participants,
      settlementPayments: trip.settlementPayments ?? [],
    },
    version: 3,
  };
}

function requiredSavedRate(
  rate: import("@narumitw/otter-core/money").ExpenseExchangeRate | undefined,
) {
  if (!rate) throw new ExpenseRateError("支出缺少匯率快照");
  return rate;
}
