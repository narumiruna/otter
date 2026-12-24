import type { TripBackup } from "@narumitw/otter-core/backup";
import {
  type Currency,
  convertExpenseMinor,
  type ExchangeRates,
  fixedExchangeRates,
} from "@narumitw/otter-core/money";
import type { Database } from "./database.js";
import { recordExpenseChanges } from "./server-expense-history.js";
import { ExpenseRateError } from "./server-expense-rates.js";
import { insertExpense } from "./server-expense-store.js";
import {
  lockTripNamesForUser,
  makeId,
  type User,
  withTransaction,
} from "./server-support.js";
import {
  availableTripName,
  insertTripTemplate,
} from "./server-trip-copy-store.js";

export function restoreTrip(
  pool: Database,
  user: User,
  backup: TripBackup,
): Promise<string> {
  return withTransaction(pool, async (client) => {
    await lockTripNamesForUser(client, user.id);
    const name =
      client.reservedName ??
      (await availableTripName(client, user.id, backup.trip.name, "restored"));
    const {
      id: newTripId,
      participantIds: ids,
      exchangeRates: restoredRates,
    } = await insertTripTemplate(client, user.id, { ...backup.trip, name });
    const participantIds = new Map(
      backup.trip.participants.map((participant, index) => [
        participant.id,
        ids[index],
      ]),
    );
    for (const participant of backup.trip.participants) {
      if (participant.settledById) {
        await client.query(
          "UPDATE participants SET settled_by_id = $1 WHERE trip_id = $2 AND id = $3",
          [
            participantIds.get(participant.settledById),
            newTripId,
            participantIds.get(participant.id),
          ],
        );
      }
    }

    // Only old backup formats need explicit, labelled legacy estimates.
    const effectiveRates: ExchangeRates =
      backup.version === 3
        ? restoredRates
        : {
            ...fixedExchangeRates(backup.trip.baseCurrency),
            ...restoredRates,
          };
    const legacyRate = (currency: Currency): number => {
      const rate = effectiveRates[currency];
      if (rate === undefined) throw new ExpenseRateError("備份匯率格式錯誤");
      return rate;
    };
    const restoredParticipantId = (id: string): string => {
      const restored = participantIds.get(id);
      if (!restored) throw new Error("Validated backup participant is missing");
      return restored;
    };
    for (const expense of backup.trip.expenses) {
      const exchangeRate =
        backup.version !== 1 && "exchangeRate" in expense
          ? expense.exchangeRate
          : {
              baseCurrency: backup.trip.baseCurrency,
              rateToBase:
                expense.currency === backup.trip.baseCurrency
                  ? 1
                  : (restoredRates[expense.currency] ??
                    Number(
                      fixedExchangeRates(backup.trip.baseCurrency)[
                        expense.currency
                      ].toPrecision(12),
                    )),
              source: "legacy" as const,
            };
      const bridge =
        (backup.version === 1 ? undefined : expense.exchangeRateBridge) ??
        (backup.version !== 3 &&
        exchangeRate.baseCurrency !== backup.trip.baseCurrency
          ? {
              sourceCurrency: exchangeRate.baseCurrency,
              baseCurrency: backup.trip.baseCurrency,
              rateToBase: legacyRate(exchangeRate.baseCurrency),
              source: "legacy" as const,
            }
          : undefined);
      try {
        convertExpenseMinor(
          expense.amountMinor,
          expense.currency,
          backup.trip.baseCurrency,
          exchangeRate,
          undefined,
          bridge,
          expense.expenseDate,
        );
      } catch {
        throw new ExpenseRateError("備份支出換算金額超出範圍");
      }
      await insertExpense(client, newTripId, {
        ...expense,
        exchangeRate,
        exchangeRateBridge: bridge,
        id: makeId("expense"),
        category: expense.category ?? "其他",
        tags: expense.tags ?? [],
        paidById: restoredParticipantId(expense.paidById),
        participantIds: expense.participantIds.map(restoredParticipantId),
        participantShares: expense.participantShares?.map((share) => ({
          ...share,
          participantId: restoredParticipantId(share.participantId),
        })),
      });
    }

    for (const payment of backup.trip.settlementPayments ?? []) {
      const exchangeRate =
        (backup.version === 1 ? undefined : payment.exchangeRate) ??
        (backup.version !== 3
          ? {
              baseCurrency: backup.trip.baseCurrency,
              rateToBase: legacyRate(payment.currency),
              source: "legacy" as const,
            }
          : undefined);
      const bridge =
        (backup.version === 1 ? undefined : payment.exchangeRateBridge) ??
        (backup.version !== 3 &&
        exchangeRate &&
        exchangeRate.baseCurrency !== backup.trip.baseCurrency
          ? {
              sourceCurrency: exchangeRate.baseCurrency,
              baseCurrency: backup.trip.baseCurrency,
              rateToBase: legacyRate(exchangeRate.baseCurrency),
              source: "legacy" as const,
            }
          : undefined);
      if (!backup.trip.visaSettlementEnabled) {
        try {
          convertExpenseMinor(
            payment.amountMinor,
            payment.currency,
            backup.trip.baseCurrency,
            exchangeRate,
            undefined,
            bridge,
            payment.paidAt,
          );
        } catch {
          throw new ExpenseRateError("備份付款換算金額超出範圍");
        }
      }
      await client.query(
        `INSERT INTO settlement_payments
           (id, trip_id, from_id, to_id, amount_minor, currency, paid_at, note, created_at, exchange_rate, exchange_rate_bridge)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          makeId("payment"),
          newTripId,
          participantIds.get(payment.fromId),
          participantIds.get(payment.toId),
          payment.amountMinor,
          payment.currency,
          payment.paidAt,
          payment.note,
          payment.createdAt,
          exchangeRate ?? null,
          bridge ?? null,
        ],
      );
    }

    await recordExpenseChanges(client, newTripId, [], user, "backup_restore");
    return newTripId;
  });
}
