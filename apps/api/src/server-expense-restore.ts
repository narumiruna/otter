import type { Database } from "./database.js";
import { restoreExpense } from "./server-expense-commands.js";
import {
  type OtterApp,
  type OtterContext,
  type OtterMiddleware,
  parseRequestBody,
} from "./server-http.js";
import { runExpenseCommand } from "./server-ledger-command.js";
import {
  type BuildTripPayload,
  requestBody,
  stringField,
} from "./server-support.js";
import type { ExpenseRateCandidate } from "./server-visa-settlement.js";

export function registerExpenseRestoreRoute(
  app: OtterApp,
  pool: Database,
  mustBeSignedIn: OtterMiddleware,
  buildTripPayload: BuildTripPayload,
  prefetch: (context: OtterContext) => Promise<ExpenseRateCandidate>,
) {
  app.post(
    "/api/trips/:tripId/expenses/:expenseId/restore",
    mustBeSignedIn,
    parseRequestBody,
    (context) =>
      runExpenseCommand(
        context,
        pool,
        buildTripPayload,
        restoreExpense,
        {
          expenseId: context.req.param("expenseId"),
          revisionId: stringField(requestBody(context), "revisionId"),
          ifMatch: context.req.header("If-Match"),
        },
        prefetch,
      ),
  );
}
