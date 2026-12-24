import {
  expenseOperationHeader,
  expenseQueueUserHeader,
} from "@narumitw/otter-contracts";
import type { Database } from "./database.js";
import {
  createExpense,
  deleteExpense,
  editExpense,
} from "./server-expense-commands.js";
import {
  type OtterApp,
  type OtterContext,
  type OtterMiddleware,
  parseRequestBody,
} from "./server-http.js";
import { runExpenseCommand } from "./server-ledger-command.js";
import { type BuildTripPayload, requestBody } from "./server-support.js";
import type { ExpenseRateCandidate } from "./server-visa-settlement.js";

export function registerExpenseRoutes(
  app: OtterApp,
  pool: Database,
  mustBeSignedIn: OtterMiddleware,
  buildTripPayload: BuildTripPayload,
  prefetch: (context: OtterContext) => Promise<ExpenseRateCandidate>,
) {
  app.post(
    "/api/trips/:tripId/expenses",
    mustBeSignedIn,
    parseRequestBody,
    (context) =>
      runExpenseCommand(
        context,
        pool,
        buildTripPayload,
        createExpense,
        {
          body: requestBody(context),
          operationHeader: context.req.header(expenseOperationHeader),
          queuedUser: context.req.header(expenseQueueUserHeader),
        },
        prefetch,
      ),
  );

  app.patch(
    "/api/trips/:tripId/expenses/:expenseId",
    mustBeSignedIn,
    parseRequestBody,
    (context) =>
      runExpenseCommand(
        context,
        pool,
        buildTripPayload,
        editExpense,
        {
          body: requestBody(context),
          expenseId: context.req.param("expenseId"),
          ifMatch: context.req.header("If-Match"),
        },
        prefetch,
      ),
  );

  app.delete(
    "/api/trips/:tripId/expenses/:expenseId",
    mustBeSignedIn,
    parseRequestBody,
    (context) =>
      runExpenseCommand(context, pool, buildTripPayload, deleteExpense, {
        expenseId: context.req.param("expenseId"),
        ifMatch: context.req.header("If-Match"),
      }),
  );
}
