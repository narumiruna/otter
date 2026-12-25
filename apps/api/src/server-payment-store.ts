import { isCurrency, parseAmountToMinor } from "@narumitw/otter-core/money";
import { settlementCurrency } from "@narumitw/otter-core/settlement";
import {
  type ChangeResult,
  type LockedTrip,
  rejectChange,
  updatedTrip,
} from "./server-ledger-command.js";
import { paymentSnapshot } from "./server-payment-rates.js";
import {
  isDateOnly,
  makeId,
  nowIso,
  participantExists,
  stringField,
  todayDate,
} from "./server-support.js";
import type { VisaRates } from "./server-visa-settlement.js";

export async function addSettlementPayment(
  scope: LockedTrip,
  { body, rates }: { body: Record<string, unknown>; rates: VisaRates | null },
): Promise<ChangeResult> {
  const { db, trip } = scope;
  if (trip.archivedAt) return { archived: true };
  const fromId = stringField(body, "fromId");
  const toId = stringField(body, "toId");
  const currencyValue = body.currency ?? settlementCurrency(trip);
  const paidAt = stringField(body, "paidAt") ?? todayDate();
  const note = stringField(body, "note") ?? "";
  if (!fromId || !participantExists(trip, fromId)) {
    return rejectChange(400, "付款人必須是參與者");
  }
  if (!toId || !participantExists(trip, toId)) {
    return rejectChange(400, "收款人必須是參與者");
  }
  if (fromId === toId) {
    return rejectChange(400, "付款人和收款人不能相同");
  }
  if (!isCurrency(currencyValue)) {
    return rejectChange(400, "不支援的貨幣");
  }
  if (
    trip.visaSettlementEnabled &&
    currencyValue !== settlementCurrency(trip)
  ) {
    return rejectChange(400, "Visa 結清付款必須使用所選貨幣");
  }
  if (!isDateOnly(paidAt)) {
    return rejectChange(400, "請輸入有效付款日期");
  }
  if (note.length > 160) {
    return rejectChange(400, "備註最多 160 字");
  }

  let amountMinor: number;
  try {
    amountMinor = parseAmountToMinor(String(body.amount ?? ""), currencyValue);
  } catch (error) {
    return rejectChange(
      400,
      error instanceof Error ? error.message : "金額格式錯誤",
    );
  }

  const snapshot = trip.visaSettlementEnabled
    ? undefined
    : paymentSnapshot(
        trip,
        { currency: currencyValue, amountMinor, paidAt },
        rates,
      );
  await db.query(
    `INSERT INTO settlement_payments
           (id, trip_id, from_id, to_id, amount_minor, currency, paid_at, note, created_at, exchange_rate, exchange_rate_bridge)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      makeId("payment"),
      trip.id,
      fromId,
      toId,
      amountMinor,
      currencyValue,
      paidAt,
      note,
      nowIso(),
      snapshot?.exchangeRate ?? null,
      snapshot?.exchangeRateBridge ?? null,
    ],
  );

  return { trip: await updatedTrip(scope), status: 201 };
}

export async function deleteSettlementPayment(
  scope: LockedTrip,
  paymentId: string,
): Promise<ChangeResult> {
  const { db, trip } = scope;
  if (trip.archivedAt) return { archived: true };
  const result = await db.query(
    "DELETE FROM settlement_payments WHERE trip_id = $1 AND id = $2",
    [trip.id, paymentId],
  );
  if (result.rowCount === 0) {
    return rejectChange(404, "找不到付款紀錄");
  }

  return { trip: await updatedTrip(scope) };
}
