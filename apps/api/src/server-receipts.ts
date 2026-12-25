import type { Context } from "hono";
import type { Database } from "./database.js";
import type { OtterApp, OtterEnv, OtterMiddleware } from "./server-http.js";
import { parseRequestBody } from "./server-http.js";
import {
  changeReceipt,
  type ReceiptChange,
  readReceipt,
  stageReceipt,
} from "./server-receipts-store.js";
import {
  archivedTripResponse,
  type BuildTripPayload,
  currentUser,
  sendError,
} from "./server-support.js";
import { expenseMutation } from "./server-trip-mutation.js";

// External storage must keep pending objects private and track them for cleanup.
// A successful stage makes the immutable object readable by its receipt ID.
export interface ReceiptStorage {
  stage(id: string, body: Buffer): Promise<void>;
  read(id: string): Promise<Uint8Array | null>;
}

const receiptPath = "/api/trips/:tripId/expenses/:expenseId/receipt";

export function registerReceiptRoutes(
  app: OtterApp,
  pool: Database,
  mustBeSignedIn: OtterMiddleware,
  buildTripPayload: BuildTripPayload,
) {
  const mutate = expenseMutation<typeof receiptPath, string | null>(
    pool,
    async (context, db, before, stagedId) => {
      const change = receiptChange(context);
      const result = await changeReceipt(db, before, change, stagedId);
      if ("archived" in result) return archivedTripResponse(context);
      if ("error" in result)
        return sendError(context, result.status, result.error);
      return async () =>
        context.json(
          await buildTripPayload(result.trip),
          change.upload ? 201 : 200,
        );
    },
    pool.receipts
      ? async (context) => stageReceipt(pool, receiptChange(context))
      : undefined,
  );
  app.put(receiptPath, mustBeSignedIn, parseRequestBody, mutate);
  app.delete(receiptPath, mustBeSignedIn, parseRequestBody, mutate);
  app.get(receiptPath, mustBeSignedIn, parseRequestBody, async (context) => {
    const receipt = await readReceipt(
      pool,
      currentUser(context).id,
      context.req.param("tripId"),
      context.req.param("expenseId"),
    );
    if ("error" in receipt) return sendError(context, 404, receipt.error);
    context.header("Cache-Control", "private, no-store");
    context.header("Content-Type", receipt.mimeType);
    return context.body(new Uint8Array(receipt.data));
  });
}

function receiptChange(
  context: Context<OtterEnv, typeof receiptPath>,
): ReceiptChange {
  const body = context.get("requestBody");
  const upload =
    context.req.method === "PUT"
      ? {
          mimeType: (context.req.header("content-type") ?? "")
            .split(";", 1)[0]
            .trim()
            .toLowerCase(),
          body:
            body instanceof Uint8Array
              ? Buffer.from(body.buffer, body.byteOffset, body.length)
              : undefined,
        }
      : undefined;
  return {
    user: currentUser(context),
    tripId: context.req.param("tripId"),
    expenseId: context.req.param("expenseId"),
    ifMatch: context.req.header("If-Match"),
    upload,
  };
}
