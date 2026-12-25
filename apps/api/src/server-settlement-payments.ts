import { isCurrency } from "@narumitw/otter-core/money";
import { settlementCurrency } from "@narumitw/otter-core/settlement";
import type { Database } from "./database.js";
import {
  type OtterApp,
  type OtterMiddleware,
  parseRequestBody,
} from "./server-http.js";
import { runTripCommand } from "./server-ledger-command.js";
import {
  addSettlementPayment,
  deleteSettlementPayment,
} from "./server-payment-store.js";
import {
  type BuildTripPayload,
  currentUser,
  isDateOnly,
  loadTripForUser,
  requestBody,
  sendError,
  stringField,
  todayDate,
} from "./server-support.js";
import type {
  VisaRates,
  VisaSettlementService,
} from "./server-visa-settlement.js";

export function registerSettlementPaymentRoutes(
  app: OtterApp,
  pool: Database,
  mustBeSignedIn: OtterMiddleware,
  buildTripPayload: BuildTripPayload,
  service: VisaSettlementService,
) {
  app.post(
    "/api/trips/:tripId/settlement-payments",
    mustBeSignedIn,
    parseRequestBody,
    async (context) => {
      const current = await loadTripForUser(
        pool,
        currentUser(context).id,
        context.req.param("tripId") ?? "",
      );
      const body = requestBody(context);
      const currency =
        body.currency ?? (current && settlementCurrency(current));
      const paidAt = stringField(body, "paidAt") ?? todayDate();
      let rates: VisaRates | null = null;
      if (
        current &&
        !(
          context.req.header("authorization") &&
          current.allowApiWrites === false
        ) &&
        !current.archivedAt &&
        !current.visaSettlementEnabled &&
        isCurrency(currency) &&
        isDateOnly(paidAt)
      ) {
        try {
          rates = await service.prepareGeneral(current, [
            { currency, expenseDate: paidAt },
          ]);
        } catch {
          return sendError(context, 502, "目前無法取得 Visa 匯率，請稍後再試");
        }
      }

      return runTripCommand(
        context,
        pool,
        buildTripPayload,
        addSettlementPayment,
        { body, rates },
      );
    },
  );

  app.delete(
    "/api/trips/:tripId/settlement-payments/:paymentId",
    mustBeSignedIn,
    parseRequestBody,
    (context) =>
      runTripCommand(
        context,
        pool,
        buildTripPayload,
        deleteSettlementPayment,
        context.req.param("paymentId"),
      ),
  );
}
