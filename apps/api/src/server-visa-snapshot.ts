import type { Currency } from "@narumitw/otter-core/money";
import {
  type Expense,
  type Trip,
  usesVisaSettlementRates,
} from "@narumitw/otter-core/settlement";
import {
  convertVisaExpenseMinor,
  isVisaExpenseRate,
  type VisaExpenseRate,
} from "@narumitw/otter-core/visa-settlement";
import { rateKey } from "./server-exchange-rates.js";
import { ExpenseRateError } from "./server-expense-rates.js";

export type VisaRates = Map<string, VisaExpenseRate>;
export type DatedExpense = Pick<
  Expense,
  | "currency"
  | "expenseDate"
  | "visaExchangeRate"
  | "exchangeRate"
  | "exchangeRateBridge"
>;
export type ExpenseRateCandidate = { visa: VisaRates };
export const key = (expense: DatedExpense, target: Currency) =>
  rateKey(expense.currency, target, expense.expenseDate);

export function visaExpenseSnapshot(
  trip: Pick<
    Trip,
    "baseCurrency" | "visaSettlementEnabled" | "visaSettlementCurrency"
  >,
  expense: DatedExpense & Pick<Expense, "amountMinor">,
  rates: VisaRates | undefined,
): VisaExpenseRate | undefined {
  const target = trip.visaSettlementEnabled
    ? trip.visaSettlementCurrency
    : undefined;
  const separate = usesVisaSettlementRates(trip);
  const existing = isVisaExpenseRate(
    expense.visaExchangeRate,
    expense.currency,
    expense.expenseDate,
    separate ? target : undefined,
  )
    ? expense.visaExchangeRate
    : undefined;
  if (!trip.visaSettlementEnabled) return existing;
  if (!target) throw new ExpenseRateError("請選擇 Visa 結清貨幣");
  const snapshot = separate
    ? (existing ?? rates?.get(key(expense, target)))
    : existing;
  if (!separate && snapshot?.targetCurrency !== target) return existing;
  try {
    convertVisaExpenseMinor(
      expense.amountMinor,
      expense.currency,
      expense.expenseDate,
      snapshot,
      target,
    );
  } catch {
    throw new ExpenseRateError(
      `無法取得 ${expense.expenseDate} ${expense.currency}/${target} Visa 匯率，請稍後再試`,
      502,
    );
  }
  return snapshot;
}
