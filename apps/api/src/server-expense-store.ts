import type { Expense } from "@narumitw/otter-core/settlement";
import type { Queryable } from "./database.js";

type ExpenseInsert = Pick<
  Expense,
  | "id"
  | "description"
  | "amountMinor"
  | "currency"
  | "paidById"
  | "expenseDate"
  | "createdAt"
  | "participantIds"
  | "participantShares"
  | "exchangeRate"
  | "exchangeRateBridge"
  | "visaExchangeRate"
> & { category: string; tags: string[] };

// Callers own validation, IDs, timestamps, and the surrounding transaction.
export async function insertExpense(
  client: Queryable,
  tripId: string,
  expense: ExpenseInsert,
): Promise<void> {
  await client.query(
    `INSERT INTO expenses
       (id, trip_id, description, amount_minor, currency, category, tags, paid_by_id, expense_date, created_at, exchange_rate, visa_exchange_rate, exchange_rate_bridge)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      expense.id,
      tripId,
      expense.description,
      expense.amountMinor,
      expense.currency,
      expense.category,
      expense.tags,
      expense.paidById,
      expense.expenseDate,
      expense.createdAt,
      expense.exchangeRate ?? null,
      expense.visaExchangeRate ?? null,
      expense.exchangeRateBridge ?? null,
    ],
  );
  await insertExpenseParticipants(client, tripId, expense);
}

export async function insertExpenseParticipants(
  client: Queryable,
  tripId: string,
  expense: Pick<Expense, "id" | "participantIds" | "participantShares">,
): Promise<void> {
  const shareByParticipant = new Map(
    expense.participantShares?.map((share) => [
      share.participantId,
      share.shareMinor,
    ]),
  );
  for (const [position, participantId] of expense.participantIds.entries()) {
    await client.query(
      `INSERT INTO expense_participants
         (expense_id, trip_id, participant_id, position, share_minor)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        expense.id,
        tripId,
        participantId,
        position,
        shareByParticipant.get(participantId) ?? null,
      ],
    );
  }
}

export async function updateExpense(
  db: Queryable,
  tripId: string,
  expense: Expense,
  shouldReplaceSplits: boolean,
) {
  const updatedExpense = await db.query(
    `UPDATE expenses
           SET description = $1, amount_minor = $2, currency = $3, category = $4, tags = $5, paid_by_id = $6, expense_date = $7,
               exchange_rate = $10, visa_exchange_rate = $11, exchange_rate_bridge = $12
           WHERE trip_id = $8 AND id = $9`,
    [
      expense.description,
      expense.amountMinor,
      expense.currency,
      expense.category ?? "其他",
      expense.tags ?? [],
      expense.paidById,
      expense.expenseDate,
      tripId,
      expense.id,
      expense.exchangeRate ?? null,
      expense.visaExchangeRate ?? null,
      expense.exchangeRateBridge ?? null,
    ],
  );
  if (updatedExpense.rowCount !== 0 && shouldReplaceSplits) {
    await db.query(
      "DELETE FROM expense_participants WHERE trip_id = $1 AND expense_id = $2",
      [tripId, expense.id],
    );
    await insertExpenseParticipants(db, tripId, expense);
  }

  return updatedExpense.rowCount !== 0;
}

export async function findExpenseOperation(
  db: Queryable,
  tripId: string,
  userId: string,
  operationId: string,
) {
  const prior = await db.query<{ request_hash: string; expense_id: string }>(
    `SELECT request_hash, expense_id FROM expense_create_operations
     WHERE trip_id = $1 AND user_id = $2 AND operation_id = $3`,
    [tripId, userId, operationId],
  );
  return prior.rows.at(0);
}
