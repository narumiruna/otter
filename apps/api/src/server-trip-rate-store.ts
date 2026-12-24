import type { Currency } from "@narumitw/otter-core/money";
import type { Queryable } from "./database.js";

// Intl rounds decimal ties away from zero, like PostgreSQL numeric(18, 8).
// SQLite round() instead sees the binary approximation of the input.
const decimalRate = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumFractionDigits: 8,
});

export async function insertTripExchangeRate(
  db: Queryable,
  tripId: string,
  currency: Currency,
  rate: number,
): Promise<number> {
  const value =
    db.dialect === "sqlite" ? Number(decimalRate.format(rate)) : rate;
  const saved = await db.query<{ rate_to_base: string | number }>(
    `INSERT INTO trip_exchange_rates (trip_id, currency, rate_to_base)
     VALUES ($1, $2, $3) RETURNING rate_to_base`,
    [tripId, currency, value],
  );
  return Number(saved.rows[0].rate_to_base);
}
