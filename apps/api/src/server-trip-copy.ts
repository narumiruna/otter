import type { Database } from "./database.js";
import type { OtterApp, OtterMiddleware } from "./server-http.js";
import { parseRequestBody } from "./server-http.js";
import {
  type BuildTripPayload,
  currentUser,
  loadTripForUser,
  sendError,
} from "./server-support.js";
import { copyTrip } from "./server-trip-copy-store.js";

export {
  copyTripTemplate,
  type TripCopyTemplate,
  tripCopyName,
} from "./server-trip-copy-store.js";

export function registerTripCopyRoute(
  app: OtterApp,
  pool: Database,
  mustBeSignedIn: OtterMiddleware,
  buildTripPayload: BuildTripPayload,
) {
  app.post(
    "/api/trips/:tripId/copy",
    mustBeSignedIn,
    parseRequestBody,
    async (context) => {
      const user = currentUser(context);
      const tripId = context.req.param("tripId");
      const copiedId = await copyTrip(
        pool,
        user.id,
        tripId,
        Boolean(context.req.header("authorization")),
      );
      if ("error" in copiedId) {
        return sendError(context, copiedId.status, copiedId.error);
      }
      const copied = await loadTripForUser(pool, user.id, copiedId.id);
      if (!copied) throw new Error("Copied trip disappeared");
      return context.json(await buildTripPayload(copied), 201);
    },
  );
}
