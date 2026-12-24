import type { Database } from "./database.js";
import { revokeApiToken } from "./server-api-token-store.js";
import { bearerTokenFromRequest } from "./server-api-tokens.js";
import {
  approveDeviceCode,
  deviceLifetimeSeconds,
  exchangeDeviceCode,
  inspectDeviceCode,
  startDeviceAuthorization,
} from "./server-device-auth-store.js";
import type { OtterApp, OtterMiddleware } from "./server-http.js";
import { parseRequestBody, requestRemoteAddress } from "./server-http.js";
import { createFixedWindowRateLimiter } from "./server-rate-limit.js";
import {
  currentUser,
  requestBody,
  sendError,
  stringField,
} from "./server-support.js";

const pollingIntervalSeconds = 3;
const authorizationRateLimitWindowMs = 60 * 1000;
const authorizationPerClientLimit = 10;
const authorizationGlobalLimit = 120;

export function registerDeviceAuthRoutes(
  app: OtterApp,
  pool: Database,
  mustBeSignedIn: OtterMiddleware,
  mustHaveBrowserSession: OtterMiddleware,
) {
  const limitAuthorizationRequests = createFixedWindowRateLimiter(
    {
      globalLimit: authorizationGlobalLimit,
      perClientLimit: authorizationPerClientLimit,
      trustProxy: process.env.DEVICE_AUTH_TRUST_PROXY === "true",
      windowMs: authorizationRateLimitWindowMs,
    },
    pool.rateLimits,
  );

  app.post("/api/auth/device", parseRequestBody, async (context) => {
    const retryAfter = limitAuthorizationRequests(
      context.req.raw,
      requestRemoteAddress(context),
    );
    if (retryAfter !== undefined) {
      context.header("Retry-After", String(retryAfter));
      return sendError(context, 429, "Too many device authorization requests");
    }

    const clientName =
      stringField(requestBody(context), "clientName") ?? "Otter CLI";
    if (!clientName || clientName.length > 80) {
      return sendError(
        context,
        400,
        "Client name must be between 1 and 80 characters",
      );
    }

    const { deviceCode, userCode } = await startDeviceAuthorization(
      pool,
      clientName,
    );
    const verificationUri = `${new URL(context.req.url).protocol}//${context.req.header("host")}/device`;
    return context.json(
      {
        device_code: deviceCode,
        expires_in: deviceLifetimeSeconds,
        interval: pollingIntervalSeconds,
        user_code: userCode,
        verification_uri: verificationUri,
        verification_uri_complete: `${verificationUri}?code=${encodeURIComponent(userCode)}`,
      },
      201,
    );
  });

  app.get(
    "/api/auth/device/:userCode",
    mustHaveBrowserSession,
    parseRequestBody,
    async (context) => {
      const userCode = normalizeUserCode(context.req.param("userCode"));
      if (!userCode) {
        return sendError(context, 404, "Device code not found or expired");
      }
      const inspection = await inspectDeviceCode(pool, userCode);
      if (!inspection) {
        return sendError(context, 404, "Device code not found or expired");
      }
      return context.json(inspection);
    },
  );

  app.post(
    "/api/auth/device/approve",
    mustHaveBrowserSession,
    parseRequestBody,
    async (context) => {
      const userCode = normalizeUserCode(
        stringField(requestBody(context), "userCode") ?? "",
      );
      if (!userCode) {
        return sendError(context, 400, "Enter a valid device code");
      }
      const clientName = await approveDeviceCode(
        pool,
        currentUser(context).id,
        userCode,
      );
      if (!clientName) {
        return sendError(context, 404, "Device code not found or expired");
      }
      return context.json({ clientName, ok: true });
    },
  );

  app.post("/api/auth/device/token", parseRequestBody, async (context) => {
    const deviceCode = stringField(requestBody(context), "device_code");
    if (!deviceCode) {
      return sendError(context, 400, "invalid_request");
    }
    const exchange = await exchangeDeviceCode(pool, deviceCode);
    if ("error" in exchange) {
      return sendError(context, 400, exchange.error);
    }
    return context.json({
      access_token: exchange.accessToken,
      expires_at: exchange.expiresAt,
      token_type: "Bearer",
    });
  });

  app.delete(
    "/api/auth/tokens/current",
    mustBeSignedIn,
    parseRequestBody,
    async (context) => {
      const token = bearerTokenFromRequest(context.req.raw);
      if (!token) {
        return sendError(
          context,
          400,
          "This request is not using an API token",
        );
      }
      const revoked = await revokeApiToken(pool, currentUser(context).id, {
        accessToken: token,
      });
      if (!revoked) {
        return sendError(context, 404, "API token not found");
      }
      return context.json({ ok: true });
    },
  );
}

export function normalizeUserCode(value: string): string | undefined {
  const compact = value
    .trim()
    .toUpperCase()
    .replace(/[^A-Z2-9]/g, "");
  if (compact.length !== 8) {
    return undefined;
  }
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}
