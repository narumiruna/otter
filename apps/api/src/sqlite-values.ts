import { type Queryable, sqliteError } from "./database.js";

const booleans = new Set([
  "allow_api_writes",
  "public_registration_enabled",
  "visa_settlement_enabled",
  "backed_up",
]);
const json = new Set([
  "tags",
  "transports",
  "actor",
  "snapshot",
  "previous_snapshot",
  "exchange_rate",
  "visa_exchange_rate",
  "exchange_rate_bridge",
]);

type Value = string | number | Uint8Array | null;
function bind(value: unknown): Value {
  if (value == null) return null;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    value instanceof Uint8Array
  )
    return value;
  if (typeof value === "boolean") return Number(value);
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value);
}

function decode(row: Record<string, unknown>) {
  for (const [key, value] of Object.entries(row)) {
    if (value === null) continue;
    if (booleans.has(key)) row[key] = Boolean(value);
    else if (json.has(key) && typeof value === "string")
      row[key] = JSON.parse(value);
    else if (value instanceof Uint8Array || value instanceof ArrayBuffer)
      row[key] = Buffer.from(
        value instanceof ArrayBuffer ? new Uint8Array(value) : value,
      );
  }
  return row;
}

type Execute = (
  sql: string,
  values: Value[],
) => { rows: Record<string, unknown>[]; rowCount: number };
export function sqliteQuery(execute: Execute): Queryable["query"] {
  return async <Row extends object>(sql: string, values: unknown[] = []) => {
    try {
      const { rows, rowCount } = execute(sql, values.map(bind));
      // As with pg.query<Row>, the caller declares the result of a static SELECT.
      return { rows: rows.map(decode) as Row[], rowCount };
    } catch (error) {
      return sqliteError(error);
    }
  };
}
