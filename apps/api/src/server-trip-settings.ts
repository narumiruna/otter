import { isCurrency } from "@narumitw/otter-core/money";
import {
  settlementCurrency,
  usesVisaSettlementRates,
} from "@narumitw/otter-core/settlement";
import type { Database } from "./database.js";
import {
  type OtterApp,
  type OtterMiddleware,
  parseRequestBody,
} from "./server-http.js";
import { runTripCommand } from "./server-ledger-command.js";
import {
  type BuildTripPayload,
  currentUser,
  loadTripForUser,
  requestBody,
  sendError,
} from "./server-support.js";
import { updateTripSettings } from "./server-trip-settings-store.js";
import type {
  VisaRates,
  VisaSettlementService,
} from "./server-visa-settlement.js";

export function registerTripSettingsRoute(
  app: OtterApp,
  pool: Database,
  mustBeSignedIn: OtterMiddleware,
  buildTripPayload: BuildTripPayload,
  service: VisaSettlementService,
) {
  app.patch(
    "/api/trips/:tripId",
    mustBeSignedIn,
    parseRequestBody,
    async (context) => {
      const body = requestBody(context);
      // Finish network I/O before taking the trip lock, as with expense writes.
      let candidate: VisaRates | null = null;
      if (isCurrency(body.baseCurrency)) {
        const trip = await loadTripForUser(
          pool,
          currentUser(context).id,
          context.req.param("tripId"),
        );
        if (
          trip?.currentUserRole === "owner" &&
          !(
            context.req.header("authorization") && trip.allowApiWrites === false
          ) &&
          !trip.archivedAt &&
          trip.baseCurrency !== body.baseCurrency
        ) {
          const proposed = {
            ...trip,
            baseCurrency: body.baseCurrency,
            exchangeRates: undefined,
          };
          try {
            candidate = await service.prepareGeneral(proposed, [
              ...trip.expenses,
              ...(trip.settlementPayments ?? []).map((payment) => ({
                ...payment,
                expenseDate: payment.paidAt,
              })),
            ]);
            if (usesVisaSettlementRates(proposed)) {
              const selected = await service.prepare(
                trip.expenses,
                settlementCurrency(proposed),
              );
              for (const [key, value] of selected) candidate.set(key, value);
            }
          } catch {
            return sendError(
              context,
              502,
              "目前無法取得 Visa 匯率，設定未變更，請稍後再試",
            );
          }
        }
      }

      return runTripCommand(
        context,
        pool,
        buildTripPayload,
        updateTripSettings,
        {
          body,
          hasAuthorization: Boolean(context.req.header("authorization")),
          candidate,
        },
      );
    },
  );
}
