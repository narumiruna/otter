import type { Database } from "./database.js";
import {
  expenseHistoryPage,
  hasTripMembership,
} from "./server-expense-history.js";
import type { OtterApp, OtterMiddleware } from "./server-http.js";
import { currentUser, sendError } from "./server-support.js";

export function registerExpenseHistoryRoutes(
  app: OtterApp,
  pool: Database,
  mustBeSignedIn: OtterMiddleware,
) {
  app.get(
    "/api/trips/:tripId/expense-history",
    mustBeSignedIn,
    async (context) => {
      const tripId = context.req.param("tripId");
      const userId = currentUser(context).id;

      if (!(await hasTripMembership(pool, tripId, userId)))
        return sendError(context, 404, "找不到旅行");
      const limitInput = context.req.query("limit") ?? "20";
      const cursor = context.req.query("cursor");
      const expenseId = context.req.query("expenseId");
      if (
        !/^[1-9]\d*$/.test(limitInput) ||
        Number(limitInput) > 100 ||
        (expenseId !== undefined &&
          (!expenseId.length || expenseId.length > 160))
      )
        return sendError(context, 400, "歷史查詢格式錯誤");

      if (cursor !== undefined && !/^[\w-]{1,160}$/.test(cursor))
        return sendError(context, 400, "歷史游標格式錯誤");
      const page = await expenseHistoryPage(pool, tripId, userId, {
        limit: Number(limitInput),
        cursor,
        expenseId,
      });
      if (!page) return sendError(context, 400, "歷史游標格式錯誤");
      context.header("Cache-Control", "private, no-store");
      return context.json(page);
    },
  );
}
