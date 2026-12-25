import {
  type Currency,
  convertExpenseMinor,
  isCurrency,
} from "@narumitw/otter-core/money";
import {
  captureExpenses,
  recordExpenseChanges,
} from "./server-expense-history.js";
import { ExpenseRateError, rateBridge } from "./server-expense-rates.js";
import {
  type ChangeResult,
  type LockedTrip,
  rejectChange,
  updatedTrip,
} from "./server-ledger-command.js";
import { savePaymentRates } from "./server-payment-rates.js";
import {
  lockTripNamesForUser,
  nowIso,
  stringField,
  tripNameExistsForUser,
} from "./server-support.js";
import { insertTripExchangeRate } from "./server-trip-rate-store.js";
import { type VisaRates, visaExpenseSnapshot } from "./server-visa-snapshot.js";

function tripExchangeRatesFromBody(
  value: unknown,
  baseCurrency: Currency,
): [Currency, number][] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("匯率格式錯誤");
  }
  const rows: [Currency, number][] = [];
  for (const [currency, rawRate] of Object.entries(value)) {
    if (!isCurrency(currency)) {
      throw new Error("不支援的匯率貨幣");
    }
    if (currency === baseCurrency || String(rawRate ?? "").trim() === "") {
      continue;
    }
    const rate = Number(rawRate);
    if (!Number.isFinite(rate) || rate < 0.00000001 || rate >= 10000000000) {
      throw new Error(
        "匯率須在資料庫可保存的範圍內 (0.00000001–9999999999.99999999)",
      );
    }
    rows.push([currency, rate]);
  }
  return rows;
}

export async function updateTripSettings(
  scope: LockedTrip,
  {
    body,
    hasAuthorization,
    candidate,
  }: {
    body: Record<string, unknown>;
    hasAuthorization: boolean;
    candidate: VisaRates | null;
  },
): Promise<ChangeResult> {
  const { db, trip, user } = scope;
  if (trip.currentUserRole !== "owner") {
    return rejectChange(403, "只有擁有者可管理旅行設定");
  }

  const hasName = "name" in body;
  const hasBaseCurrency = "baseCurrency" in body;
  const hasArchived = "archived" in body;
  const hasExchangeRates = "exchangeRates" in body;
  if (
    hasExchangeRates &&
    body.rateBaseCurrency !== undefined &&
    body.rateBaseCurrency !== trip.baseCurrency
  )
    return rejectChange(409, "旅行設定已變更，請重新載入");
  const hasAllowApiWrites = "allowApiWrites" in body;
  if (
    !hasName &&
    !hasBaseCurrency &&
    !hasArchived &&
    !hasExchangeRates &&
    !hasAllowApiWrites
  ) {
    return rejectChange(400, "請提供要更新的旅行內容");
  }
  if (trip.archivedAt && (hasName || hasBaseCurrency || hasExchangeRates)) {
    return { archived: true };
  }
  if (hasAllowApiWrites) {
    if (hasAuthorization) {
      return rejectChange(403, "只有瀏覽器登入可管理 API 修改權限");
    }
    if (typeof body.allowApiWrites !== "boolean") {
      return rejectChange(400, "API 修改權限格式錯誤");
    }
  }

  const name = hasName ? stringField(body, "name") : trip.name;
  if (!name || name.length > 100) {
    return rejectChange(400, "請輸入 1-100 字的旅行名稱");
  }
  if (hasName) await lockTripNamesForUser(db, user.id);
  if (await tripNameExistsForUser(db, user.id, name, trip.id)) {
    return rejectChange(409, "旅行名稱已存在");
  }

  const baseCurrencyValue = hasBaseCurrency
    ? body.baseCurrency
    : trip.baseCurrency;
  if (!isCurrency(baseCurrencyValue)) {
    return rejectChange(400, "不支援的基準貨幣");
  }

  let archivedAt: string | null | undefined;
  if (hasArchived) {
    if (typeof body.archived !== "boolean") {
      return rejectChange(400, "封存狀態格式錯誤");
    }
    archivedAt = body.archived === true ? nowIso() : null;
  }

  let exchangeRates: [Currency, number][] = [];
  if (hasExchangeRates) {
    try {
      exchangeRates = tripExchangeRatesFromBody(
        body.exchangeRates,
        baseCurrencyValue,
      );
    } catch (error) {
      return rejectChange(
        400,
        error instanceof Error ? error.message : "匯率格式錯誤",
      );
    }
  }

  const baseCurrencyChanged =
    hasBaseCurrency && baseCurrencyValue !== trip.baseCurrency;

  if (baseCurrencyChanged) {
    const before = await captureExpenses(db, trip.id);
    for (const expense of trip.expenses) {
      if (!expense.exchangeRate) throw new ExpenseRateError("支出缺少匯率快照");
      const bridge = rateBridge(
        expense.exchangeRate,
        baseCurrencyValue,
        expense.expenseDate,
        candidate,
        expense.exchangeRateBridge,
      );
      try {
        convertExpenseMinor(
          expense.amountMinor,
          expense.currency,
          baseCurrencyValue,
          expense.exchangeRate,
          undefined,
          bridge,
          expense.expenseDate,
        );
      } catch {
        throw new ExpenseRateError("匯率會使既有支出換算金額超出範圍");
      }
      const visaSnapshot = visaExpenseSnapshot(
        { ...trip, baseCurrency: baseCurrencyValue },
        expense,
        candidate ?? undefined,
      );
      await db.query(
        "UPDATE expenses SET exchange_rate_bridge = $3, visa_exchange_rate = $4 WHERE trip_id = $1 AND id = $2",
        [trip.id, expense.id, bridge ?? null, visaSnapshot ?? null],
      );
    }
    await savePaymentRates(
      db,
      {
        ...trip,
        baseCurrency: baseCurrencyValue,
        exchangeRates: undefined,
      },
      candidate,
    );
    await recordExpenseChanges(db, trip.id, before, user, "expense");
  }

  await db.query(
    db.dialect === "sqlite"
      ? `UPDATE trips SET name = $1, base_currency = $2,
             archived_at = CASE WHEN $3 THEN $4 ELSE archived_at END,
             allow_api_writes = $5
           WHERE id = $6 AND owner_id = $7`
      : `UPDATE trips SET name = $1, base_currency = $2,
             archived_at = CASE WHEN $3::boolean THEN $4::timestamptz ELSE archived_at END,
             allow_api_writes = $5
           WHERE id = $6 AND owner_id = $7`,
    [
      name,
      baseCurrencyValue,
      hasArchived,
      archivedAt ?? null,
      hasAllowApiWrites ? body.allowApiWrites : trip.allowApiWrites,
      trip.id,
      user.id,
    ],
  );

  if (hasExchangeRates || baseCurrencyChanged) {
    await db.query("DELETE FROM trip_exchange_rates WHERE trip_id = $1", [
      trip.id,
    ]);
    for (const [currency, rate] of exchangeRates) {
      await insertTripExchangeRate(db, trip.id, currency, rate);
    }
  }

  return { trip: await updatedTrip(scope) };
}

export async function updateVisaSettlement(
  scope: LockedTrip,
  {
    enabled,
    target,
    rates,
  }: { enabled: boolean; target: Currency; rates: VisaRates },
): Promise<ChangeResult> {
  const { db, trip, user } = scope;
  if (trip.currentUserRole !== "owner")
    return rejectChange(403, "只有擁有者可管理旅行設定");
  if (trip.archivedAt) return { archived: true };
  if (enabled && trip.settlementPayments?.some((p) => p.currency !== target))
    return rejectChange(400, "既有付款紀錄必須使用所選結清貨幣");
  const before = await captureExpenses(db, trip.id);
  if (enabled) {
    for (const expense of trip.expenses) {
      const snapshot = visaExpenseSnapshot(
        {
          ...trip,
          visaSettlementEnabled: true,
          visaSettlementCurrency: target,
        },
        expense,
        rates,
      );
      if (target !== trip.baseCurrency)
        await db.query(
          "UPDATE expenses SET visa_exchange_rate = $3 WHERE trip_id = $1 AND id = $2",
          [trip.id, expense.id, snapshot],
        );
    }
  }
  if (!enabled) await savePaymentRates(db, trip, rates);
  await db.query(
    "UPDATE trips SET visa_settlement_enabled = $2, visa_settlement_currency = $3 WHERE id = $1",
    [trip.id, enabled, target],
  );
  await recordExpenseChanges(db, trip.id, before, user, "visa_settlement");

  return { trip: await updatedTrip(scope) };
}
