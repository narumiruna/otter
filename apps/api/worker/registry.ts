import { DurableObject } from "cloudflare:workers";
import { validateTripBackupV1 } from "@narumitw/otter-core/backup";
import { createApi } from "../src/app.js";
import { parseJson, RequestBodyError } from "../src/server-http.js";
import { hashShareToken } from "../src/server-sharing.js";
import {
  findUserByUsername,
  makeId,
  normalizeUsername,
  stringField,
  type User,
  userFromRequest,
  userFromSessionRequest,
} from "../src/server-support.js";
import { tripCopyName } from "../src/server-trip-copy-store.js";
import type { Env, LedgerRequest } from "./bindings.js";
import { options } from "./options.js";
import { database, migrate, schedule } from "./storage.js";
import { type Projection, TripIndex } from "./trip-index.js";

function publicProfile(user: User | undefined) {
  return user && { ...user, passwordHash: null };
}
function failure(error: string, status: number) {
  return Response.json({ error }, { status });
}

// The registry only inspects commands which need a cross-object lookup.
// Forward the same bytes to Hono, which owns the full request validation.
async function commandBody(
  req: Request,
  restore: boolean,
): Promise<Record<string, unknown> | Response> {
  if (
    req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  )
    return {};
  const bytes = new Uint8Array(await req.clone().arrayBuffer());
  try {
    const input = parseJson(bytes, restore);
    return input && typeof input === "object" && !Array.isArray(input)
      ? Object.fromEntries(Object.entries(input))
      : {};
  } catch (error) {
    if (error instanceof RequestBodyError)
      return failure(error.message, error.status);
    throw error;
  }
}

export class AccountRegistry extends DurableObject<Env> {
  protected readonly index: TripIndex;
  protected readonly db: ReturnType<typeof database>;
  private readonly api: ReturnType<typeof createApi>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage, "registry");
    this.index = new TripIndex(ctx.storage.sql);
    this.db = database(ctx.storage, {
      rateLimits: {
        read: (key) => ctx.storage.kv.get(`limit:${key}`),
        write: (key, state) => ctx.storage.kv.put(`limit:${key}`, state),
      },
    });
    this.api = createApi(this.db, {
      ...options,
      scope: "registry",
      summaries: (id) => this.summaries(id),
      dispatch: (req) => this.fetch(req),
    });
  }

  private async summaries(id: string) {
    const ids = this.index.candidates(id);
    const summaries = await Promise.all(
      ids.map((tripId) => this.env.TRIPS.getByName(tripId).summary(id)),
    );
    return summaries
      .filter((trip) => !!trip)
      .sort(
        (a, b) =>
          a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      );
  }

  project(event: Projection) {
    this.ctx.storage.transactionSync(() => this.index.apply(event));
  }

  private async recover(tripId: string, operationId: string) {
    const projection =
      await this.env.TRIPS.getByName(tripId).recover(operationId);
    this.ctx.storage.transactionSync(() =>
      this.index.reconcile(operationId, projection),
    );
  }

  async alarm() {
    for (const claim of this.index.pending()) {
      if (claim.expiresAt > Date.now()) {
        await schedule(this.ctx.storage, claim.expiresAt);
        break;
      }
      try {
        await this.recover(claim.tripId, claim.operationId);
      } catch {
        await schedule(this.ctx.storage, Date.now() + 60_000);
      }
    }
  }

  private async reserve(
    input: LedgerRequest,
    ownerId: string,
    name: string,
    kind?: "copy" | "restored",
  ) {
    const operationId = crypto.randomUUID();
    const tripId = input.tripId;
    return this.ctx.storage.transaction(async (txn) => {
      let candidate = name;
      if (kind) {
        let i = 1;
        if (kind === "copy" || this.index.nameLookup(ownerId, name)) {
          do {
            candidate = tripCopyName(name, i++, kind);
          } while (this.index.nameLookup(ownerId, candidate));
        }
      }
      if (!this.index.reserve(operationId, tripId, ownerId, candidate))
        return false;
      await schedule(txn, Date.now() + 60_000);
      input.operationId = operationId;
      input.reservedName = candidate;
      return true;
    });
  }

  private profiles(input: LedgerRequest) {
    const { tripId, principal } = input;
    const ids = this.index.memberIds(tripId);
    const profiles: Record<string, { name: string; username: string }> = {};
    if (ids.length) {
      const rows = this.ctx.storage.sql.exec<{
        id: string;
        username: string;
        name: string;
      }>(
        "SELECT id, username, name FROM users WHERE id IN (SELECT value FROM json_each(?))",
        JSON.stringify(ids),
      );
      for (const { id, name, username } of rows)
        profiles[id] = { name, username };
    }
    for (const profile of [
      principal.session,
      principal.user,
      principal.collaborator,
    ]) {
      if (profile)
        profiles[profile.id] = {
          name: profile.name,
          username: profile.username,
        };
    }
    return profiles;
  }

  async fetch(req: Request): Promise<Response> {
    try {
      const { pathname: path } = new URL(req.url);
      const create = req.method === "POST" && path === "/api/trips";
      const restore = req.method === "POST" && path === "/api/trips/restore";
      const trip = /^\/api\/trips\/([^/]+)(\/.*)?$/.exec(path);
      const share = /^\/api\/share\/([^/]+)(?:\/join)?$/.exec(path);
      if (!create && !trip && !share) return await this.api.fetch(req);
      const user = publicProfile(await userFromRequest(this.db, req));
      const auth = !!req.headers.get("authorization");
      const session = auth
        ? publicProfile(await userFromSessionRequest(this.db, req))
        : user;
      const capability = !auth && req.headers.get("X-Otter-Share-Token");
      if (!user && !session && !share && !capability)
        return failure("請先登入", 401);
      const copy = req.method === "POST" && trip?.[2] === "/copy";
      const rename = req.method === "PATCH" && trip && !trip[2];
      const invite = req.method === "POST" && trip?.[2] === "/members";
      const tripId =
        create || restore || copy
          ? makeId("trip")
          : share
            ? this.index.lookup(hashShareToken(share[1]))
            : trip?.[1];
      if (!tripId) return failure("分享連結無效或已撤銷", 404);
      if (!create && !restore && !copy && !this.index.owner(tripId))
        return failure(
          capability ? "分享連結無效或已撤銷" : "找不到旅行",
          capability ? 401 : 404,
        );
      const input: LedgerRequest = { tripId, principal: { user, session } };
      if (create || restore || copy || rename || invite) {
        if (!user && !capability) return failure("請先登入", 401);
        const body = await commandBody(req, restore);
        if (body instanceof Response) return body;
        if (invite) {
          const username = stringField(body, "username");
          if (username && session && session.id === this.index.owner(tripId)) {
            input.principal.collaborator = publicProfile(
              await findUserByUsername(this.db, normalizeUsername(username)),
            );
          }
        } else if (copy) {
          if (!user || capability) return failure("只有擁有者可複製群組", 403);
          const source = trip[1];
          if (!this.index.owner(source)) return failure("找不到旅行", 404);
          const template = await this.env.TRIPS.getByName(source).template(
            source,
            user.id,
            auth,
          );
          if ("error" in template)
            return failure(template.error, template.status);
          input.template = template;
          if (!(await this.reserve(input, user.id, template.name, "copy")))
            return failure("旅行名稱已存在", 409);
        } else if (restore) {
          if (!user || capability) return failure("請先登入", 401);
          let name: string;
          try {
            name = validateTripBackupV1("version" in body ? body : body.backup)
              .trip.name;
          } catch (error) {
            return failure(
              error instanceof Error ? error.message : "備份格式錯誤",
              400,
            );
          }
          if (!(await this.reserve(input, user.id, name, "restored")))
            return failure("旅行名稱已存在", 409);
        } else if (create || "name" in body) {
          const name = stringField(body, "name");
          if (!name || name.length > 100)
            return failure("請輸入 1-100 字的旅行名稱", 400);
          if (
            !user ||
            capability ||
            (!create && this.index.owner(tripId) !== user.id)
          )
            return failure("只有擁有者可管理旅行設定", 403);
          if (!(await this.reserve(input, user.id, name)))
            return failure("旅行名稱已存在", 409);
        }
      }
      input.principal.profiles = this.profiles(input);
      const ledger = this.env.TRIPS.getByName(tripId);
      const { response, event } = await ledger.handle(req, input);
      if (event) {
        this.project(event);
        this.ctx.waitUntil(ledger.ack(event.version));
      }
      if (input.operationId && event?.operationId !== input.operationId) {
        await this.recover(tripId, input.operationId);
      }
      return response;
    } catch (error) {
      console.error(
        "Ledger request failed",
        error instanceof Error ? error.name : "Error",
      );
      return failure("伺服器錯誤", 500);
    }
  }
}
