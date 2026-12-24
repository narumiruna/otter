import type { Database } from "./database.js";
import {
  createApiToken,
  listApiTokens,
  revokeApiToken,
} from "./server-api-token-store.js";
import type { OtterApp, OtterMiddleware } from "./server-http.js";
import { parseRequestBody } from "./server-http.js";
import {
  currentUser,
  requestBody,
  sendError,
  stringField,
} from "./server-support.js";

const apiTokenIdPattern =
  /^token_[0-9a-f]{8}-[0-9a-f]{4}-[4][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const accessTokenPattern = /^otter_api_[A-Za-z0-9_-]{43}$/;

export function registerPersonalApiTokenRoutes(
  app: OtterApp,
  pool: Database,
  mustHaveBrowserSession: OtterMiddleware,
) {
  app.get(
    "/api/auth/tokens",
    mustHaveBrowserSession,
    parseRequestBody,
    async (context) => {
      const tokens = await listApiTokens(pool, currentUser(context).id);
      return context.json({ tokens });
    },
  );

  app.post(
    "/api/auth/tokens",
    mustHaveBrowserSession,
    parseRequestBody,
    async (context) => {
      const body = requestBody(context);
      const accessToken = stringField(body, "accessToken");
      const id = stringField(body, "id");
      const name = stringField(body, "name");
      if (!name || name.length > 80) {
        return sendError(
          context,
          400,
          "Token name must be between 1 and 80 characters",
        );
      }
      if (!id || !apiTokenIdPattern.test(id)) {
        return sendError(context, 400, "Invalid API token request ID");
      }
      if (!accessToken || !accessTokenPattern.test(accessToken)) {
        return sendError(context, 400, "Invalid API token secret");
      }

      const result = await createApiToken(pool, currentUser(context).id, {
        id,
        name,
        accessToken,
      });
      if (!result) {
        return sendError(
          context,
          409,
          "API token request conflicts with an existing token",
        );
      }
      return context.json(
        { accessToken, token: result.token },
        result.created ? 201 : 200,
      );
    },
  );

  app.delete(
    "/api/auth/tokens/:tokenId",
    mustHaveBrowserSession,
    parseRequestBody,
    async (context) => {
      const revoked = await revokeApiToken(pool, currentUser(context).id, {
        id: context.req.param("tokenId"),
      });
      if (!revoked) {
        return sendError(context, 404, "API token not found");
      }
      return context.json({ ok: true });
    },
  );
}
