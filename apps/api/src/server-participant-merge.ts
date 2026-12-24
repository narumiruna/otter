import type { Database } from "./database.js";
import {
  type OtterApp,
  type OtterMiddleware,
  parseRequestBody,
} from "./server-http.js";
import { runExpenseCommand } from "./server-ledger-command.js";
import { mergeParticipant } from "./server-participant-merge-store.js";
import {
  type BuildTripPayload,
  requestBody,
  stringField,
} from "./server-support.js";

export function registerParticipantMergeRoute(
  app: OtterApp,
  pool: Database,
  mustBeSignedIn: OtterMiddleware,
  buildTripPayload: BuildTripPayload,
) {
  app.post(
    "/api/trips/:tripId/participants/:participantId/merge",
    mustBeSignedIn,
    parseRequestBody,
    (context) =>
      runExpenseCommand(context, pool, buildTripPayload, mergeParticipant, {
        sourceId: context.req.param("participantId"),
        targetId: stringField(requestBody(context), "targetParticipantId"),
      }),
  );
}
