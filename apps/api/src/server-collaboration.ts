import type { Database } from "./database.js";
import { changeCollaborator } from "./server-collaboration-store.js";
import type { OtterApp, OtterMiddleware } from "./server-http.js";
import { parseRequestBody } from "./server-http.js";
import { runTripCommand } from "./server-ledger-command.js";
import {
  type BuildTripPayload,
  requestBody,
  stringField,
} from "./server-support.js";

export function registerCollaborationRoutes(
  app: OtterApp,
  pool: Database,
  mustHaveBrowserSession: OtterMiddleware,
  buildTripPayload: BuildTripPayload,
) {
  app.post(
    "/api/trips/:tripId/members",
    mustHaveBrowserSession,
    parseRequestBody,
    (context) =>
      runTripCommand(context, pool, buildTripPayload, changeCollaborator, {
        action: "add",
        username: stringField(requestBody(context), "username"),
      }),
  );
  app.delete(
    "/api/trips/:tripId/members/:userId",
    mustHaveBrowserSession,
    parseRequestBody,
    (context) =>
      runTripCommand(context, pool, buildTripPayload, changeCollaborator, {
        action: "remove",
        userId: context.req.param("userId"),
      }),
  );
}
