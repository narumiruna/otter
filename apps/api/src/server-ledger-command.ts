import type { Database, Queryable } from "./database.js";
import type { CapturedExpense } from "./server-expense-history.js";
import type { OtterContext } from "./server-http.js";
import {
  archivedTripResponse,
  type BuildTripPayload,
  currentUser,
  type LoadedTrip,
  loadTripForUser,
  sendError,
  type User,
} from "./server-support.js";
import { expenseMutation, tripMutation } from "./server-trip-mutation.js";
import type { ExpenseRateCandidate } from "./server-visa-settlement.js";

export type LockedTrip = {
  db: Queryable;
  trip: LoadedTrip;
  user: User;
};

export type ExpenseChange = LockedTrip & {
  before: CapturedExpense[];
  candidate: ExpenseRateCandidate | null;
};

export function rejectChange(
  status: 400 | 403 | 404 | 409,
  error: string,
  errors?: string[],
) {
  return { status, error, errors };
}

export type ChangeResult =
  | { trip: LoadedTrip; status?: 200 | 201; createdExpenseId?: string }
  | { archived: true }
  | ReturnType<typeof rejectChange>;

export async function updatedTrip({ db, trip, user }: LockedTrip) {
  const updated = await loadTripForUser(db, user.id, trip.id);
  if (!updated) throw new Error("Trip disappeared after ledger change");
  return updated;
}

// Capture the result under the trip lock. Build the response only after commit.
function respond(
  context: OtterContext,
  buildTripPayload: BuildTripPayload,
  change: ChangeResult,
) {
  if ("archived" in change) return archivedTripResponse(context);
  if ("error" in change) {
    const { status, ...details } = change;
    return context.json(details, status);
  }
  return async () =>
    context.json(
      {
        ...(await buildTripPayload(change.trip)),
        ...(change.createdExpenseId
          ? { createdExpenseId: change.createdExpenseId }
          : {}),
      },
      change.status ?? 200,
    );
}

export function runTripCommand<Input>(
  context: OtterContext,
  pool: Database,
  buildTripPayload: BuildTripPayload,
  command: (scope: LockedTrip, input: Input) => Promise<ChangeResult>,
  input: Input,
) {
  return tripMutation<string>(pool, async (context, db) => {
    const user = currentUser(context);
    const trip = await loadTripForUser(
      db,
      user.id,
      context.req.param("tripId") ?? "",
    );
    if (!trip) return sendError(context, 404, "找不到旅行");
    return respond(
      context,
      buildTripPayload,
      await command({ db, trip, user }, input),
    );
  })(context);
}

export function runExpenseCommand<Input>(
  context: OtterContext,
  pool: Database,
  buildTripPayload: BuildTripPayload,
  command: (scope: ExpenseChange, input: Input) => Promise<ChangeResult>,
  input: Input,
  prefetch?: (context: OtterContext) => Promise<ExpenseRateCandidate>,
) {
  return expenseMutation<string, ExpenseRateCandidate>(
    pool,
    async (context, db, before, candidate) => {
      const user = currentUser(context);
      const trip = await loadTripForUser(
        db,
        user.id,
        context.req.param("tripId") ?? "",
      );
      if (!trip) return sendError(context, 404, "找不到旅行");
      if (trip.archivedAt) return archivedTripResponse(context);
      return respond(
        context,
        buildTripPayload,
        await command({ db, trip, user, before, candidate }, input),
      );
    },
    prefetch,
  )(context);
}
