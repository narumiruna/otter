import {
  isValidUsername,
  normalizeUsername,
  usernameValidationMessage,
} from "@narumitw/otter-core/username";
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/browser";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { generateChallenge } from "@simplewebauthn/server/helpers";
import { type Database, isUniqueViolation } from "./database.js";
import type { OtterApp, OtterMiddleware } from "./server-http.js";
import { parseRequestBody, requestRemoteAddress } from "./server-http.js";
import {
  authenticatePasskey,
  consumeChallenge,
  findSignupChallenge,
  finishPasskeySignup,
  insertPasskey,
  listPasskeys,
  registeredCredentials,
  removePasskey,
  reservePasskeySignup,
  saveChallenge,
} from "./server-passkey-store.js";
import { createFixedWindowRateLimiter } from "./server-rate-limit.js";
import { requirePublicRegistration } from "./server-site-settings.js";
import {
  currentUser,
  requestBody,
  sendError,
  setSessionCookie,
  stringField,
} from "./server-support.js";

const authenticationOptionsRateLimitWindowMs = 60 * 1000;
const authenticationOptionsPerClientLimit = 10;
const authenticationOptionsGlobalLimit = 120;

export type PasskeyRelyingParty = {
  origin: string;
  rpID: string;
  rpName: string;
};

export type PasskeyVerifiers = {
  verifyAuthentication: typeof verifyAuthenticationResponse;
  verifyRegistration: typeof verifyRegistrationResponse;
};

export type PasskeyRouteOptions = {
  relyingParty?: PasskeyRelyingParty;
  requestOrigin?: (request: Request) => string;
  verifiers?: PasskeyVerifiers;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function responseFromBody<
  T extends AuthenticationResponseJSON | RegistrationResponseJSON,
>(body: unknown): { challengeId: string; response: T } | undefined {
  if (!isRecord(body) || typeof body.challengeId !== "string") return undefined;
  const response = body.response;
  if (
    !isRecord(response) ||
    typeof response.id !== "string" ||
    typeof response.rawId !== "string" ||
    response.type !== "public-key" ||
    !isRecord(response.response) ||
    !isRecord(response.clientExtensionResults)
  ) {
    return undefined;
  }
  return { challengeId: body.challengeId, response: response as T };
}

function firstForwardedValue(value: string | null): string | undefined {
  return value?.split(",", 1)[0]?.trim() || undefined;
}

function parsePasskeyOrigin(origin: string): URL {
  const parsedOrigin = new URL(origin);
  if (
    parsedOrigin.username ||
    parsedOrigin.password ||
    parsedOrigin.pathname !== "/" ||
    parsedOrigin.search ||
    parsedOrigin.hash
  ) {
    throw new Error(
      "PASSKEY_ORIGIN must be an origin without credentials, path, query, or fragment",
    );
  }
  if (!parsedOrigin.hostname) {
    throw new Error("PASSKEY_ORIGIN must include a hostname");
  }
  if (
    parsedOrigin.protocol !== "https:" &&
    parsedOrigin.hostname !== "localhost"
  ) {
    throw new Error("PASSKEY_ORIGIN must use HTTPS except on localhost");
  }
  return parsedOrigin;
}

function forwardedOrigin(req: Request): string {
  const forwardedProtocol = firstForwardedValue(
    req.headers.get("x-forwarded-proto"),
  );
  const forwardedHost = firstForwardedValue(
    req.headers.get("x-forwarded-host"),
  );
  const requestHost = forwardedHost ?? req.headers.get("host");
  if (!requestHost) {
    throw new Error(
      "PASSKEY_ORIGIN is required when the request has no Host header",
    );
  }

  return `${forwardedProtocol ?? new URL(req.url).protocol.slice(0, -1)}://${requestHost}`;
}

export function resolvePasskeyRelyingParty(
  req: Request,
  configured?: PasskeyRelyingParty,
  requestOrigin = forwardedOrigin,
): PasskeyRelyingParty {
  if (configured) {
    const parsedOrigin = parsePasskeyOrigin(configured.origin);
    return { ...configured, origin: parsedOrigin.origin };
  }
  const parsedOrigin = parsePasskeyOrigin(
    process.env.PASSKEY_ORIGIN?.trim() ?? requestOrigin(req),
  );
  return {
    origin: parsedOrigin.origin,
    rpID: parsedOrigin.hostname,
    rpName: "otter",
  };
}

export function registerPasskeyRoutes(
  app: OtterApp,
  pool: Database,
  mustHaveBrowserSession: OtterMiddleware,
  routeOptions: PasskeyRouteOptions = {},
) {
  const relyingPartyFor = (request: Request) =>
    resolvePasskeyRelyingParty(
      request,
      routeOptions.relyingParty,
      routeOptions.requestOrigin,
    );
  const verifiers = routeOptions.verifiers ?? {
    verifyAuthentication: verifyAuthenticationResponse,
    verifyRegistration: verifyRegistrationResponse,
  };
  async function verifyRegistration(
    response: RegistrationResponseJSON,
    challenge: string,
    relyingParty: PasskeyRelyingParty,
  ) {
    try {
      const verification = await verifiers.verifyRegistration({
        expectedChallenge: challenge,
        expectedOrigin: relyingParty.origin,
        expectedRPID: relyingParty.rpID,
        requireUserVerification: true,
        response,
      });
      return verification.verified ? verification.registrationInfo : undefined;
    } catch {
      return undefined;
    }
  }

  const rateLimitOptions = {
    globalLimit: authenticationOptionsGlobalLimit,
    perClientLimit: authenticationOptionsPerClientLimit,
    trustProxy: process.env.PASSKEY_TRUST_PROXY === "true",
    windowMs: authenticationOptionsRateLimitWindowMs,
  };
  const limitAuthenticationOptions = createFixedWindowRateLimiter(
    rateLimitOptions,
    pool.rateLimits,
  );
  const limitSignupOptions = createFixedWindowRateLimiter(
    rateLimitOptions,
    pool.rateLimits,
  );
  const limitRegistrationOptions = createFixedWindowRateLimiter(
    rateLimitOptions,
    pool.rateLimits,
  );

  app.post(
    "/api/auth/passkey/register/options",
    parseRequestBody,
    async (context) => {
      const retryAfter = limitSignupOptions(
        context.req.raw,
        requestRemoteAddress(context),
      );
      if (retryAfter !== undefined) {
        context.header("Retry-After", String(retryAfter));
        return sendError(context, 429, "Passkey 註冊要求過於頻繁，請稍後再試");
      }
      await requirePublicRegistration(pool, "read");
      const username = stringField(requestBody(context), "username");
      if (!username || !isValidUsername(username)) {
        return sendError(context, 400, usernameValidationMessage);
      }
      const normalizedUsername = normalizeUsername(username);
      const retryChallengeId = stringField(requestBody(context), "challengeId");
      const relyingParty = relyingPartyFor(context.req.raw);
      const pending = await reservePasskeySignup(
        pool,
        normalizedUsername,
        Buffer.from(await generateChallenge()).toString("base64url"),
        retryChallengeId,
      );
      if (!pending)
        return sendError(context, 409, "這個 Username 正在註冊中或已註冊");
      const options = await generateRegistrationOptions({
        attestationType: "none",
        authenticatorSelection: {
          residentKey: "required",
          userVerification: "required",
        },
        challenge: new Uint8Array(Buffer.from(pending.challenge, "base64url")),
        rpID: relyingParty.rpID,
        rpName: relyingParty.rpName,
        userDisplayName: normalizedUsername,
        userID: new TextEncoder().encode(pending.user_id),
        userName: normalizedUsername,
      });
      return context.json({ challengeId: pending.id, options });
    },
  );

  app.post(
    "/api/auth/passkey/register/verify",
    parseRequestBody,
    async (context) => {
      await requirePublicRegistration(pool, "read");
      const submitted = responseFromBody<RegistrationResponseJSON>(
        context.get("requestBody"),
      );
      if (!submitted)
        return sendError(context, 400, "Passkey 註冊回應格式錯誤");
      const pending = await findSignupChallenge(pool, submitted.challengeId);
      if (!pending) {
        return sendError(context, 400, "Passkey 註冊要求已失效，請重新嘗試");
      }
      const relyingParty = relyingPartyFor(context.req.raw);
      try {
        const outcome = await finishPasskeySignup(pool, pending, () =>
          verifyRegistration(
            submitted.response,
            pending.challenge,
            relyingParty,
          ),
        );
        if (outcome.status === "expired") {
          return sendError(context, 400, "Passkey 註冊要求已失效，請重新嘗試");
        }
        if (outcome.status === "invalid") {
          return sendError(context, 400, "無法驗證 Passkey，請重新嘗試");
        }
        setSessionCookie(context, outcome.session.id);
        return context.json({ user: outcome.user }, 201);
      } catch (error) {
        if (isUniqueViolation(error)) {
          return sendError(context, 409, "Username 或 Passkey 已經註冊");
        }
        throw error;
      }
    },
  );

  app.get(
    "/api/passkeys",
    mustHaveBrowserSession,
    parseRequestBody,
    async (context) => {
      const passkeys = await listPasskeys(pool, currentUser(context).id);
      return context.json({ passkeys });
    },
  );

  app.post(
    "/api/passkeys/registration/options",
    mustHaveBrowserSession,
    parseRequestBody,
    async (context) => {
      const retryAfter = limitRegistrationOptions(
        context.req.raw,
        requestRemoteAddress(context),
      );
      if (retryAfter !== undefined) {
        context.header("Retry-After", String(retryAfter));
        return sendError(context, 429, "Passkey 註冊要求過於頻繁，請稍後再試");
      }

      const user = currentUser(context);
      const relyingParty = relyingPartyFor(context.req.raw);
      const excludeCredentials = await registeredCredentials(pool, user.id);
      const options = await generateRegistrationOptions({
        attestationType: "none",
        authenticatorSelection: {
          residentKey: "required",
          userVerification: "required",
        },
        excludeCredentials,
        rpID: relyingParty.rpID,
        rpName: relyingParty.rpName,
        userDisplayName: user.name,
        userID: new TextEncoder().encode(user.id),
        userName: user.username,
      });
      const challengeId = await saveChallenge(
        pool,
        "registration",
        options.challenge,
        user.id,
      );
      return context.json({ challengeId, options });
    },
  );

  app.post(
    "/api/passkeys/registration/verify",
    mustHaveBrowserSession,
    parseRequestBody,
    async (context) => {
      const user = currentUser(context);
      const submitted = responseFromBody<RegistrationResponseJSON>(
        context.get("requestBody"),
      );
      if (!submitted) {
        return sendError(context, 400, "Passkey 註冊回應格式錯誤");
      }
      const challenge = await consumeChallenge(
        pool,
        submitted.challengeId,
        "registration",
        user.id,
      );
      if (!challenge) {
        return sendError(context, 400, "Passkey 註冊要求已失效，請重新嘗試");
      }

      const relyingParty = relyingPartyFor(context.req.raw);
      const registrationInfo = await verifyRegistration(
        submitted.response,
        challenge,
        relyingParty,
      );
      if (!registrationInfo) {
        return sendError(context, 400, "無法驗證 Passkey，請重新嘗試");
      }
      try {
        await insertPasskey(pool, user.id, registrationInfo);
      } catch (error) {
        if (isUniqueViolation(error)) {
          return sendError(context, 409, "這組 Passkey 已經註冊");
        }
        throw error;
      }
      return context.json({ ok: true }, 201);
    },
  );

  app.delete(
    "/api/passkeys/:credentialId",
    mustHaveBrowserSession,
    parseRequestBody,
    async (context) => {
      const result = await removePasskey(
        pool,
        currentUser(context).id,
        context.req.param("credentialId"),
      );
      if (result === "missing")
        return sendError(context, 404, "找不到 Passkey");
      if (result === "last")
        return sendError(
          context,
          409,
          "無法移除唯一的 Passkey，否則帳號將無法登入",
        );
      return context.json({ ok: true });
    },
  );

  app.post("/api/auth/passkey/options", parseRequestBody, async (context) => {
    const retryAfter = limitAuthenticationOptions(
      context.req.raw,
      requestRemoteAddress(context),
    );
    if (retryAfter !== undefined) {
      context.header("Retry-After", String(retryAfter));
      return sendError(context, 429, "Passkey 登入要求過於頻繁，請稍後再試");
    }

    const relyingParty = relyingPartyFor(context.req.raw);
    const options = await generateAuthenticationOptions({
      rpID: relyingParty.rpID,
      userVerification: "required",
    });
    const challengeId = await saveChallenge(
      pool,
      "authentication",
      options.challenge,
      null,
    );
    return context.json({ challengeId, options });
  });

  app.post("/api/auth/passkey/verify", parseRequestBody, async (context) => {
    const submitted = responseFromBody<AuthenticationResponseJSON>(
      context.get("requestBody"),
    );
    if (!submitted) {
      return sendError(context, 400, "Passkey 登入回應格式錯誤");
    }
    const challenge = await consumeChallenge(
      pool,
      submitted.challengeId,
      "authentication",
      null,
    );
    if (!challenge) {
      return sendError(context, 400, "Passkey 登入要求已失效，請重新嘗試");
    }

    const relyingParty = relyingPartyFor(context.req.raw);
    const session = await authenticatePasskey(
      pool,
      submitted.response.id,
      (credential) =>
        verifiers.verifyAuthentication({
          credential,
          expectedChallenge: challenge,
          expectedOrigin: relyingParty.origin,
          expectedRPID: relyingParty.rpID,
          requireUserVerification: true,
          response: submitted.response,
        }),
    );
    if (!session) {
      return sendError(context, 401, "無法使用這組 Passkey 登入");
    }
    setSessionCookie(context, session.id);
    return context.json({ ok: true });
  });
}
