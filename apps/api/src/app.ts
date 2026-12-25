import { adminUsersPageSize } from "@narumitw/otter-contracts";
import { type Currency, isCurrency } from "@narumitw/otter-core/money";
import type { Participant } from "@narumitw/otter-core/settlement";
import {
  isValidUsername,
  usernameValidationMessage,
} from "@narumitw/otter-core/username";
import type { Context } from "hono";
import { Hono } from "hono";
import type { Database } from "./database.js";
import { isUniqueViolation } from "./database.js";
import {
  adminUsersPage,
  registerUser,
  removeSession,
  renameUser,
} from "./server-accounts.js";
import type { AiAuthOptions } from "./server-ai-auth.js";
import { registerAiSettingsRoutes } from "./server-ai-settings.js";
import { registerBackupRoutes } from "./server-backup.js";
import { registerCollaborationRoutes } from "./server-collaboration.js";
import { registerCsvImportRoutes } from "./server-csv-import.js";
import type { DevelopmentAdminCredentials } from "./server-dev.js";
import { registerDeviceAuthRoutes } from "./server-device-auth.js";
import {
  createExchangeRateService,
  type ExchangeRateRouteOptions,
  registerExchangeRateRoutes,
} from "./server-exchange-rates.js";
import { registerExpenseHistoryRoutes } from "./server-expense-history-routes.js";
import { registerExpenseRestoreRoute } from "./server-expense-restore.js";
import { registerExpenseRoutes } from "./server-expenses.js";
import type { OtterApp, OtterEnv } from "./server-http.js";
import { parseRequestBody, requestRemoteAddress } from "./server-http.js";
import { runTripCommand } from "./server-ledger-command.js";
import { registerMcpRoutes } from "./server-mcp.js";
import { registerParticipantMergeRoute } from "./server-participant-merge.js";
import {
  changeParticipant,
  createParticipant,
  removeParticipant,
} from "./server-participants.js";
import {
  type PasskeyRouteOptions,
  registerPasskeyRoutes,
} from "./server-passkeys.js";
import { registerPersonalApiTokenRoutes } from "./server-personal-api-tokens.js";
import { createFixedWindowRateLimiter } from "./server-rate-limit.js";
import { registerReceiptRoutes } from "./server-receipts.js";
import { registerSettlementPaymentRoutes } from "./server-settlement-payments.js";
import { registerShareRoutes, requireUserOrShare } from "./server-sharing.js";
import {
  RegistrationClosedError,
  readSiteSettings,
  requirePublicRegistration,
  updateSiteSettings,
} from "./server-site-settings.js";
import {
  apiWritesDisabledMessage,
  clearSessionCookie,
  createSession,
  currentUser,
  findUserByUsername,
  getCookie,
  hashPassword,
  type LoadedTrip,
  loadTripForUser,
  makeId,
  normalizeUsername,
  nowIso,
  privateBrowserRequest,
  publicUser,
  requestBody,
  requireSessionUser,
  sendError,
  setSessionCookie,
  stringField,
  userFromRequest,
  verifyPassword,
} from "./server-support.js";
import { registerTripCopyRoute } from "./server-trip-copy.js";
import { registerTripSettingsRoute } from "./server-trip-settings.js";
import { createTrip, deleteTrip, tripSummaries } from "./server-trips.js";
import {
  createVisaSettlementService,
  type ExpenseRateCandidate,
  registerVisaSettlementRoute,
  type VisaSettlementOptions,
} from "./server-visa-settlement.js";

const passwordRateLimitWindowMs = 60 * 1000;
const loginPerClientLimit = 10;
const loginGlobalLimit = 120;
const registrationPerClientLimit = 5;
const registrationGlobalLimit = 30;
const dummyPasswordHash =
  "pbkdf2:210000:0123456789abcdef0123456789abcdef:d2cd8cc578b0a477ba3359db4388f614d386886df393c8aabb022b3e8e40ff14";

export type CreateAppOptions = {
  scope?: "registry" | "ledger";
  summaries?: (userId: string) => ReturnType<typeof tripSummaries>;
  remoteAddress?: (context: Context<OtterEnv>) => string | undefined;
  dispatch?: (request: Request) => Promise<Response>;
  devLoginCredentials?: DevelopmentAdminCredentials | null;
  exchangeRates?: ExchangeRateRouteOptions;
  visaSettlement?: VisaSettlementOptions;
  passkeys?: PasskeyRouteOptions;
  passwordVerifier?: typeof verifyPassword;
  aiAuth?: AiAuthOptions;
};

export function createApi(
  pool: Database,
  options: CreateAppOptions = {},
): OtterApp {
  const app = new Hono<OtterEnv>();
  app.use("*", async (context, next) => {
    context.set("remoteAddress", options.remoteAddress?.(context));
    await next();
  });
  const mustBeSignedIn = requireUserOrShare(pool);
  const mustHaveBrowserSession = requireSessionUser(pool);
  const exchangeRateService = createExchangeRateService({
    ...options.exchangeRates,
    fetchRate:
      options.exchangeRates?.fetchRate ?? options.visaSettlement?.fetchRate,
  });
  const { buildTripPayload } = exchangeRateService;
  const visaService = createVisaSettlementService({
    fetchRate: exchangeRateService.getRate,
  });
  const prefetchExpenseRates = async (
    context: Context<OtterEnv>,
  ): Promise<ExpenseRateCandidate> => {
    return { visa: await visaService.prepareRequest(pool, context) };
  };
  if (options.scope !== "ledger") {
    const passwordVerifier = options.passwordVerifier ?? verifyPassword;
    const passwordRateLimitOptions = {
      trustProxy: process.env.PASSWORD_AUTH_TRUST_PROXY === "true",
      windowMs: passwordRateLimitWindowMs,
    };
    const limitLoginRequests = createFixedWindowRateLimiter(
      {
        ...passwordRateLimitOptions,
        globalLimit: loginGlobalLimit,
        perClientLimit: loginPerClientLimit,
      },
      pool.rateLimits,
    );
    const limitRegistrationRequests = createFixedWindowRateLimiter(
      {
        ...passwordRateLimitOptions,
        globalLimit: registrationGlobalLimit,
        perClientLimit: registrationPerClientLimit,
      },
      pool.rateLimits,
    );

    registerPasskeyRoutes(app, pool, mustHaveBrowserSession, options.passkeys);
    registerDeviceAuthRoutes(app, pool, mustBeSignedIn, mustHaveBrowserSession);
    registerExchangeRateRoutes(app, mustBeSignedIn, exchangeRateService);
    registerPersonalApiTokenRoutes(app, pool, mustHaveBrowserSession);
    registerAiSettingsRoutes(app, pool, mustHaveBrowserSession, options.aiAuth);
    registerMcpRoutes(app, pool, options.dispatch);

    app.get("/api/config", async (context) => {
      context.header("Cache-Control", "no-store");
      const credentials = options.devLoginCredentials;
      return context.json({
        ...(await readSiteSettings(pool)),
        devLoginCredentials: credentials
          ? { username: credentials.username, password: credentials.password }
          : null,
      });
    });

    app.patch(
      "/api/admin/settings",
      privateBrowserRequest,
      mustHaveBrowserSession,
      async (context, next) => {
        if (currentUser(context).role !== "admin")
          return sendError(context, 403, "只有管理員可變更網站設定");
        await next();
      },
      parseRequestBody,
      async (context) => {
        const { publicRegistrationEnabled } = requestBody(context);
        if (typeof publicRegistrationEnabled !== "boolean")
          return sendError(context, 400, "網站設定格式錯誤");

        return context.json(
          await updateSiteSettings(pool, { publicRegistrationEnabled }),
        );
      },
    );

    app.get(
      "/api/admin/users",
      privateBrowserRequest,
      mustHaveBrowserSession,
      async (context) => {
        if (currentUser(context).role !== "admin")
          return sendError(context, 403, "只有管理員可查看使用者");

        const {
          role,
          order = "asc",
          page = "1",
          search = "",
        } = context.req.query();
        const offset = (Number(page) - 1) * adminUsersPageSize;
        if (
          (role !== undefined && role !== "admin" && role !== "user") ||
          (order !== "asc" && order !== "desc") ||
          !/^[1-9]\d*$/.test(page) ||
          !Number.isSafeInteger(offset) ||
          search.length > 256 ||
          search.includes("\0")
        )
          return sendError(context, 400, "使用者查詢格式錯誤");

        const result = await adminUsersPage(pool, {
          role,
          order,
          offset,
          search: search.trim().replace(/^@/, "").trimStart(),
        });
        return context.json(result);
      },
    );

    app.get("/api/me", parseRequestBody, async (context) => {
      const user = await userFromRequest(pool, context.req.raw);
      return context.json({ user: user ? publicUser(user) : null });
    });

    app.patch(
      "/api/me",
      mustHaveBrowserSession,
      parseRequestBody,
      async (context) => {
        const user = currentUser(context);
        const username = stringField(requestBody(context), "username");
        if (!username || !isValidUsername(username)) {
          return sendError(context, 400, usernameValidationMessage);
        }

        const normalizedUsername = normalizeUsername(username);
        if (
          options.devLoginCredentials &&
          user.username ===
            normalizeUsername(options.devLoginCredentials.username)
        ) {
          return sendError(context, 409, "開發環境預設帳號不能修改 Username");
        }
        let updated: boolean;
        try {
          updated = await renameUser(pool, user, normalizedUsername);
        } catch (error) {
          if (isUniqueViolation(error)) {
            return sendError(context, 409, "這個 Username 已經註冊");
          }
          throw error;
        }
        if (!updated)
          return sendError(context, 409, "這個 Username 正在註冊中");

        return context.json({
          user: publicUser({ ...user, username: normalizedUsername }),
        });
      },
    );

    app.post("/api/auth/register", parseRequestBody, async (context) => {
      const retryAfter = limitRegistrationRequests(
        context.req.raw,
        requestRemoteAddress(context),
      );
      if (retryAfter !== undefined) {
        context.header("Retry-After", String(retryAfter));
        return sendError(context, 429, "驗證要求過於頻繁，請稍後再試");
      }

      const body = requestBody(context);
      const username = stringField(body, "username");
      const password = stringField(body, "password");

      if (!username || !isValidUsername(username)) {
        return sendError(context, 400, usernameValidationMessage);
      }
      if (!password || password.length < 8) {
        return sendError(context, 400, "密碼至少需要 8 個字");
      }

      const normalizedUsername = normalizeUsername(username);
      const signupChallengeId = stringField(body, "challengeId");
      const legacyName = stringField(body, "name");
      if (legacyName && legacyName.length > 80) {
        return sendError(context, 400, "名稱最多 80 字");
      }
      await requirePublicRegistration(pool, "read");
      if (await findUserByUsername(pool, normalizedUsername)) {
        return sendError(context, 409, "這個 Username 已經註冊");
      }

      const user = {
        username: normalizedUsername,
        id: makeId("user"),
        name: legacyName || normalizedUsername,
        passwordHash: await hashPassword(password),
      };

      let registration: Awaited<ReturnType<typeof registerUser>>;
      try {
        registration = await registerUser(pool, user, signupChallengeId);
      } catch (error) {
        if (isUniqueViolation(error)) {
          return sendError(context, 409, "這個 Username 已經註冊");
        }
        throw error;
      }

      if (!registration)
        return sendError(context, 409, "這個 Username 正在註冊中");
      setSessionCookie(context, registration.session.id);
      return context.json({ user: registration.user }, 201);
    });

    app.post("/api/auth/login", parseRequestBody, async (context) => {
      const retryAfter = limitLoginRequests(
        context.req.raw,
        requestRemoteAddress(context),
      );
      if (retryAfter !== undefined) {
        context.header("Retry-After", String(retryAfter));
        return sendError(context, 429, "驗證要求過於頻繁，請稍後再試");
      }

      const body = requestBody(context);
      const username = stringField(body, "username");
      const password = stringField(body, "password");

      if (!username || !password) {
        return sendError(context, 400, "請輸入 Username 和密碼");
      }

      const user = await findUserByUsername(pool, normalizeUsername(username));
      const passwordMatches = await passwordVerifier(
        password,
        user?.passwordHash ?? dummyPasswordHash,
      );
      if (!user || !passwordMatches) {
        return sendError(context, 401, "Username 或密碼錯誤");
      }

      const session = await createSession(pool, user.id);
      setSessionCookie(context, session.id);
      return context.json({ user: publicUser(user) });
    });

    app.post("/api/auth/logout", parseRequestBody, async (context) => {
      const sessionId = getCookie(context.req.raw, "otter_session");
      if (sessionId) {
        await removeSession(pool, sessionId);
      }
      clearSessionCookie(context);
      return context.json({ ok: true });
    });

    app.get("/api/trips", mustBeSignedIn, parseRequestBody, async (context) => {
      const user = currentUser(context);
      const trips = options.summaries
        ? await options.summaries(user.id)
        : await tripSummaries(pool, user.id);
      return context.json({
        archivedTrips: trips.filter((trip) => trip.archivedAt),
        trips: trips.filter((trip) => !trip.archivedAt),
      });
    });
  }
  if (options.scope !== "registry") {
    registerVisaSettlementRoute(
      app,
      pool,
      mustBeSignedIn,
      buildTripPayload,
      visaService,
    );
    registerBackupRoutes(app, pool, mustBeSignedIn, buildTripPayload);
    if (!options.scope)
      registerTripCopyRoute(app, pool, mustBeSignedIn, buildTripPayload);
    app.post(
      "/api/trips",
      mustBeSignedIn,
      parseRequestBody,
      async (context) => {
        const user = currentUser(context);
        const body = requestBody(context);
        const name = stringField(body, "name");
        const baseCurrencyValue = body.baseCurrency;
        if (baseCurrencyValue !== undefined && !isCurrency(baseCurrencyValue)) {
          return sendError(context, 400, "不支援的基準貨幣");
        }
        const baseCurrency: Currency = baseCurrencyValue ?? "TWD";

        if (!name || name.length > 100) {
          return sendError(context, 400, "請輸入 1-100 字的旅行名稱");
        }
        const createdAt = nowIso();
        const ownerParticipant: Participant = {
          id: makeId("participant"),
          name: user.name,
        };
        const trip: LoadedTrip = {
          allowApiWrites: false,
          baseCurrency,
          visaSettlementEnabled: true,
          visaSettlementCurrency: baseCurrency,
          createdAt,
          expenses: [],
          id: pool.newTripId ?? makeId("trip"),
          name,
          ownerId: user.id,
          participants: [ownerParticipant],
        };

        const created = await createTrip(pool, trip);
        if (!created) return sendError(context, 409, "旅行名稱已存在");

        return context.json(await buildTripPayload(trip), 201);
      },
    );

    app.get(
      "/api/trips/:tripId",
      mustBeSignedIn,
      parseRequestBody,
      async (context) => {
        const trip = await loadTripForUser(
          pool,
          currentUser(context).id,
          context.req.param("tripId"),
        );
        if (!trip) {
          return sendError(context, 404, "找不到旅行");
        }

        return context.json(await buildTripPayload(trip));
      },
    );

    registerTripSettingsRoute(
      app,
      pool,
      mustBeSignedIn,
      buildTripPayload,
      visaService,
    );

    app.delete(
      "/api/trips/:tripId",
      mustBeSignedIn,
      parseRequestBody,
      async (context) => {
        const user = currentUser(context);
        const deleted = await deleteTrip(
          pool,
          context.req.param("tripId"),
          user.id,
          !!context.req.header("authorization"),
        );
        if (deleted === null) {
          return sendError(context, 403, apiWritesDisabledMessage);
        }
        if (deleted.rowCount === 0) {
          return sendError(context, 404, "找不到旅行");
        }

        return context.json({ ok: true });
      },
    );

    app.post(
      "/api/trips/:tripId/participants",
      mustBeSignedIn,
      parseRequestBody,
      (context) =>
        runTripCommand(
          context,
          pool,
          buildTripPayload,
          createParticipant,
          requestBody(context),
        ),
    );
    app.patch(
      "/api/trips/:tripId/participants/:participantId",
      mustBeSignedIn,
      parseRequestBody,
      (context) =>
        runTripCommand(context, pool, buildTripPayload, changeParticipant, {
          participantId: context.req.param("participantId"),
          body: requestBody(context),
        }),
    );
    registerParticipantMergeRoute(app, pool, mustBeSignedIn, buildTripPayload);
    app.delete(
      "/api/trips/:tripId/participants/:participantId",
      mustBeSignedIn,
      parseRequestBody,
      (context) =>
        runTripCommand(
          context,
          pool,
          buildTripPayload,
          removeParticipant,
          context.req.param("participantId"),
        ),
    );

    registerCollaborationRoutes(
      app,
      pool,
      mustHaveBrowserSession,
      buildTripPayload,
    );
    registerCsvImportRoutes(
      app,
      pool,
      mustBeSignedIn,
      buildTripPayload,
      prefetchExpenseRates,
    );
    registerExpenseRoutes(
      app,
      pool,
      mustBeSignedIn,
      buildTripPayload,
      prefetchExpenseRates,
    );
    registerExpenseHistoryRoutes(app, pool, mustBeSignedIn);
    registerExpenseRestoreRoute(
      app,
      pool,
      mustBeSignedIn,
      buildTripPayload,
      prefetchExpenseRates,
    );
    registerReceiptRoutes(app, pool, mustBeSignedIn, buildTripPayload);
    registerSettlementPaymentRoutes(
      app,
      pool,
      mustBeSignedIn,
      buildTripPayload,
      visaService,
    );
    registerShareRoutes(app, pool, mustHaveBrowserSession, buildTripPayload);
  }
  app.notFound((context) =>
    context.req.path.startsWith("/api")
      ? context.json({ error: "找不到 API" }, 404)
      : context.text("Not found", 404),
  );

  app.onError((error, context) => {
    if (error instanceof RegistrationClosedError)
      return sendError(context, 403, "目前不開放註冊", "registration_closed");
    if ("errcode" in error && (error.errcode === 5 || error.errcode === 6)) {
      context.header("Retry-After", "1");
      return context.json({ error: "資料庫忙碌中，請稍後再試" }, 503);
    }
    console.error(error);
    return context.json({ error: "伺服器錯誤" }, 500);
  });

  return app;
}
