import type { ExchangeRateSnapshot } from "@narumitw/otter-contracts";
import type { Context } from "hono";
import {
  type Database,
  forUpdate,
  type Queryable,
  sqlNow,
  withTransaction,
} from "./database.js";
import {
  type CapturedExpense,
  captureExpenses,
  ExpenseVersionError,
} from "./server-expense-history.js";
import { ExpenseRateError } from "./server-expense-rates.js";
import type { OtterEnv } from "./server-http.js";
import { apiWritesDisabledMessage, currentUser } from "./server-support.js";

type MutationResult = Response | (() => Promise<Response>);

class RollbackResponse {
  constructor(readonly response: Response) {}
}

// All same-trip writers lock the parent first. The handler uses this client
// directly; only this boundary owns commit/rollback (including HTTP errors).
// Return a function to enrich a successful response after commit AND release.
// Capture its data in the transaction; never use this client in that function.
export function tripMutation<Path extends string>(
  pool: Database,
  handler: (
    context: Context<OtterEnv, Path>,
    client: Queryable,
  ) => Promise<MutationResult>,
) {
  return async (context: Context<OtterEnv, Path>): Promise<Response> => {
    let result: MutationResult;
    try {
      result = await withTransaction(pool, async (client) => {
        const tripId = context.req.param("tripId");
        if (tripId) {
          const access = await client.query<{
            id: string;
            allow_api_writes: boolean;
          }>(
            `SELECT t.id, t.allow_api_writes FROM trips t WHERE t.id = $1 AND EXISTS
           (SELECT 1 FROM trip_members m WHERE m.trip_id = t.id AND m.user_id = $2)
           AND NOT EXISTS (SELECT 1 FROM trip_share_links WHERE guest_user_id = $2 AND (revoked_at IS NOT NULL OR expires_at <= ${sqlNow(client)}))${forUpdate(client)}`,
            [tripId, currentUser(context).id],
          );
          if (!access.rowCount) {
            throw new RollbackResponse(
              context.json({ error: "找不到旅行" }, 404),
            );
          }
          if (
            context.req.header("authorization") &&
            access.rows[0].allow_api_writes === false
          ) {
            throw new RollbackResponse(
              context.json({ error: apiWritesDisabledMessage }, 403),
            );
          }
        }
        const response = await handler(context, client);
        if (typeof response !== "function" && response.status >= 400)
          throw new RollbackResponse(response);
        return response;
      });
    } catch (error) {
      if (error instanceof RollbackResponse) return error.response;
      if (error instanceof ExpenseRateError) {
        return context.json({ error: error.message }, error.status);
      }
      if (error instanceof ExpenseVersionError) {
        return context.json(
          { error: error.message, code: error.code },
          error.status,
        );
      }
      throw error;
    }
    // Enrichment errors cannot roll back an already committed mutation, and
    // must not execute SQL against the released client in the catch above.
    return typeof result === "function" ? result() : result;
  };
}

// Opt in only when the handler can change expenses, splits, or receipts. Other
// trip writers need the same lock, but do not need a before-expense snapshot.
export function expenseMutation<
  Path extends string,
  Candidate = ExchangeRateSnapshot,
>(
  pool: Database,
  handler: (
    context: Context<OtterEnv, Path>,
    client: Queryable,
    before: CapturedExpense[],
    candidate: Candidate | null,
  ) => Promise<MutationResult>,
  prefetch?: (context: Context<OtterEnv, Path>) => Promise<Candidate>,
) {
  return async (context: Context<OtterEnv, Path>): Promise<Response> => {
    // Network I/O must finish before tripMutation takes the parent row lock.
    const candidate = prefetch
      ? await prefetch(context).catch(() => null)
      : null;
    return tripMutation<Path>(pool, async (context, client) => {
      const tripId = context.req.param("tripId");
      if (!tripId) throw new Error("Expense mutation requires a trip ID");
      return handler(
        context,
        client,
        await captureExpenses(client, tripId),
        candidate,
      );
    })(context);
  };
}
