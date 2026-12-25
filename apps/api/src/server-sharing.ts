import type { ShareMode } from "@narumitw/otter-contracts";
import type { Database } from "./database.js";
import type { OtterApp, OtterContext, OtterMiddleware } from "./server-http.js";
import { parseRequestBody } from "./server-http.js";
import {
  activeShare,
  apiWritesDisabled,
  changeShareLink,
  joinShareLink,
  recoverShareLinks,
} from "./server-sharing-store.js";
import {
  apiWritesDisabledMessage,
  type BuildTripPayload,
  currentUser,
  type LoadedTrip,
  loadTripById,
  loadTripForUser,
  requestBody,
  sendError,
  userFromRequest,
} from "./server-support.js";

export {
  generateShareToken,
  hashShareToken,
  verifyShareTokenHash,
} from "./server-sharing-store.js";

// A capability is accepted only on its own trip's API routes. It never
// authenticates /api/me, token creation, backups, or other account endpoints.
export function requireUserOrShare(pool: Database): OtterMiddleware {
  return async (context, next) => {
    // The explicit capability takes precedence over a browser session on this
    // trip only; account and owner-only routes still require a real session.
    const tripId = context.req.path.match(
      /^\/api\/trips\/([^/]+)(?:\/|$)/,
    )?.[1];
    const token = context.req.header("X-Otter-Share-Token") ?? "";
    if (!context.req.header("authorization") && tripId && token) {
      const link = await activeShare(pool, token);
      if (
        link?.mode === "anyone-edit" &&
        link.trip_id === tripId &&
        link.guest_user_id
      ) {
        context.set("user", {
          id: link.guest_user_id,
          name: "Link editor",
          username: "",
          role: "user",
          passwordHash: null,
          createdAt: "",
        });
        await next();
        return;
      }
      return sendError(context, 401, "分享連結無效或已撤銷");
    }
    const user = await userFromRequest(pool, context.req.raw);
    if (!user) return sendError(context, 401, "請先登入");
    if (
      context.req.header("authorization") &&
      tripId &&
      !["GET", "HEAD", "OPTIONS"].includes(context.req.method)
    ) {
      if (await apiWritesDisabled(pool, user.id, tripId)) {
        return sendError(context, 403, apiWritesDisabledMessage);
      }
    }
    context.set("user", user);
    await next();
  };
}

function requestedShareMode(mode: unknown = "readonly"): ShareMode | null {
  return mode === "readonly" ||
    mode === "signed-in-edit" ||
    mode === "anyone-edit"
    ? mode
    : null;
}

function shareOrigin(context: OtterContext) {
  const url = new URL(context.req.url);
  return `${url.protocol}//${context.req.header("host") ?? url.host}`;
}

const requireShareRecoverySession: OtterMiddleware = async (context, next) => {
  context.header("Cache-Control", "private, no-store");
  if (
    context.req.header("authorization") !== undefined ||
    context.req.header("X-Otter-Share-Token") !== undefined
  ) {
    return sendError(context, 401, "請先登入");
  }
  await next();
};

export function registerShareRoutes(
  app: OtterApp,
  pool: Database,
  mustHaveBrowserSession: OtterMiddleware,
  buildTripPayload: BuildTripPayload,
) {
  app.get(
    "/api/trips/:tripId/share-links",
    mustHaveBrowserSession,
    parseRequestBody,
    requireShareRecoverySession,
    async (context) => {
      const result = await recoverShareLinks(
        pool,
        currentUser(context).id,
        context.req.param("tripId"),
        shareOrigin(context),
      );
      if ("error" in result)
        return sendError(context, result.status, result.error);
      return context.json(result);
    },
  );

  app.post(
    "/api/trips/:tripId/share-links",
    mustHaveBrowserSession,
    parseRequestBody,
    requireShareRecoverySession,
    async (context) => {
      const result = await changeShareLink(
        pool,
        currentUser(context).id,
        context.req.param("tripId"),
        {
          action: "create",
          mode: requestedShareMode(requestBody(context).mode),
        },
      );
      if ("error" in result)
        return sendError(context, result.status, result.error);
      const { created, trip } = result;
      const link = trip.shareLinks?.find((item) => item.id === created?.linkId);
      if (link && created)
        link.url = `${shareOrigin(context)}/share/${created.token}`;
      return context.json(await buildTripPayload(trip), 201);
    },
  );

  app.delete(
    "/api/trips/:tripId/share-links/:linkId",
    mustHaveBrowserSession,
    parseRequestBody,
    async (context) => {
      const result = await changeShareLink(
        pool,
        currentUser(context).id,
        context.req.param("tripId"),
        {
          action: "revoke",
          linkId: context.req.param("linkId"),
        },
      );
      if ("error" in result)
        return sendError(context, result.status, result.error);
      return context.json(await buildTripPayload(result.trip));
    },
  );

  app.get("/api/share/:token", parseRequestBody, async (context) => {
    const token = context.req.param("token");
    const link = await activeShare(pool, token);
    if (!link) return sendError(context, 404, "分享連結無效或已撤銷");
    const trip =
      link.mode === "anyone-edit"
        ? link.guest_user_id &&
          (await loadTripForUser(pool, link.guest_user_id, link.trip_id))
        : await loadTripById(pool, link.trip_id);
    if (!trip) return sendError(context, 404, "分享連結無效或已撤銷");
    if (link.mode === "signed-in-edit")
      return context.json({ mode: link.mode, tripName: trip.name });
    const payload =
      link.mode === "anyone-edit"
        ? await buildTripPayload(trip)
        : await readonlyTripPayload(trip, buildTripPayload);
    // Enrichment may have waited for an external rate while the owner revoked the link.
    if (!(await activeShare(pool, token)))
      return sendError(context, 404, "分享連結無效或已撤銷");
    return context.json({
      ...payload,
      collaborators: undefined,
      shareLinks: undefined,
      shareMode: link.mode,
    });
  });

  app.post(
    "/api/share/:token/join",
    mustHaveBrowserSession,
    parseRequestBody,
    async (context) => {
      const tripId = await joinShareLink(
        pool,
        currentUser(context).id,
        context.req.param("token"),
      );
      if (!tripId) return sendError(context, 404, "分享連結無效或已撤銷");
      return context.json({ tripId });
    },
  );
}

async function readonlyTripPayload(
  trip: LoadedTrip,
  buildTripPayload: BuildTripPayload,
) {
  const payload = await buildTripPayload({
    ...trip,
    expenses: trip.expenses.map(
      ({ receiptId: _receiptId, receiptUrl: _receiptUrl, ...expense }) =>
        expense,
    ),
  });
  const {
    collaborators: _collaborators,
    currentUserRole: _currentUserRole,
    shareLinks: _shareLinks,
    trip: calculationTrip,
    ...publicPayload
  } = payload;
  const {
    ownerId: _ownerId,
    settlementPayments: _settlementPayments,
    ...publicTrip
  } = calculationTrip;
  return { ...publicPayload, readonly: true, trip: publicTrip };
}
