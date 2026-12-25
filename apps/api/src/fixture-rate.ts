import { fixedExchangeRates, isCurrency } from "@narumitw/otter-core/money";
import type {
  VisaRate,
  VisaRateQuery,
} from "@narumitw/otter-visa-exchange-rates";

export async function testVisaRate(query: VisaRateQuery): Promise<VisaRate> {
  const rates = fixedExchangeRates("TWD");
  if (!isCurrency(query.source) || !isCurrency(query.target))
    throw new Error("Unsupported test currency");
  const rate = rates[query.source] / rates[query.target];
  return {
    source: query.source,
    target: query.target,
    date: query.date ?? "2026-10-25",
    amount: 1,
    bankFeePercent: 0,
    visaRate: rate,
    rate,
    convertedAmount: rate,
    fetchedAt: "2026-10-25T00:00:00.000Z",
  };
}

export async function e2eRate(query: VisaRateQuery): Promise<VisaRate> {
  if (query.date === "1900-01-01") throw new Error("Visa fixture unavailable");
  const result = await testVisaRate(query);
  if (query.date !== "2026-07-06") return result;
  const book = fixedExchangeRates("TWD");
  book.JPY = 0.24;
  if (!isCurrency(query.source) || !isCurrency(query.target))
    throw new Error("Unsupported test currency");
  const rate = book[query.source] / book[query.target];
  return { ...result, rate, visaRate: rate, convertedAmount: rate };
}

export async function fixtureRate(query: VisaRateQuery) {
  if (query.date === "2026-06-30") throw new Error("Visa fixture unavailable");
  return testVisaRate(query);
}
