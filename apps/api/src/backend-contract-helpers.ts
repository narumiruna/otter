import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  type CreateApiTokenRequest,
  type CreateApiTokenResponse,
  type CreateExpenseRequest,
  parseVersionedTripPayload,
  type ShareMode,
  type UserResponse,
} from "@narumitw/otter-contracts";
import { backend } from "./backend-fixture.js";
import { api } from "./server-test-utils.js";

type Options = {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  status?: number;
  headers?: Record<string, string>;
};

export function http(baseUrl: string, headers: Record<string, string> = {}) {
  async function json<T = unknown>(path: string, options: Options = {}) {
    const { method = "GET", body, status = 200 } = options;
    const result = await api<T>(baseUrl, path, {
      method,
      body: JSON.stringify(body),
      headers: { ...headers, ...options.headers },
    });
    assert.equal(
      result.response.status,
      status,
      `${method} ${path}: expected ${status}, received ${result.response.status}`,
    );
    return result.data;
  }
  async function trip(path: string, options?: Options) {
    return parseVersionedTripPayload(await json(path, options));
  }
  return { baseUrl, headers, json, trip };
}

export function sessionCookie(response: Response) {
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie);
  assert.match(cookie, /^otter_session=.+$/);
  return cookie;
}

export async function register(
  baseUrl: string,
  username: string,
  name?: string,
) {
  const { data, response } = await api<UserResponse>(
    baseUrl,
    "/api/auth/register",
    {
      method: "POST",
      body: JSON.stringify({ username, name, password: "password123" }),
    },
  );
  assert.equal(response.status, 201);
  assert.ok(data.user);
  return {
    ...http(baseUrl, { cookie: sessionCookie(response) }),
    user: data.user,
  };
}

type Browser = Awaited<ReturnType<typeof register>>;

export async function issueToken(browser: Browser) {
  const request: CreateApiTokenRequest = {
    accessToken: `otter_api_${randomBytes(32).toString("base64url")}`,
    id: `token_${randomUUID()}`,
    name: "Test client",
  };
  const created = await browser.json<CreateApiTokenResponse>(
    "/api/auth/tokens",
    {
      method: "POST",
      status: 201,
      body: request,
    },
  );
  assert.equal(created.accessToken, request.accessToken);
  assert.equal(created.token.id, request.id);
  return {
    ...http(browser.baseUrl, {
      authorization: `Bearer ${created.accessToken}`,
    }),
    request,
    created,
  };
}

export async function share(owner: Browser, path: string, mode: ShareMode) {
  const { shareLinks } = await owner.trip(`${path}/share-links`, {
    method: "POST",
    status: 201,
    body: { mode },
  });
  const link = shareLinks?.find((item) => item.url);
  assert.ok(link?.url);
  assert.equal(link.mode, mode);
  const { pathname } = new URL(link.url);
  const token = pathname.split("/").at(-1);
  assert.ok(token);
  return {
    id: link.id,
    url: link.url,
    path: `/api${pathname}`,
    guest: http(owner.baseUrl, { "X-Otter-Share-Token": token }),
  };
}

export async function ledger() {
  const { baseUrl } = await backend();
  const owner = await register(baseUrl, "alice");
  const { trip } = await owner.trip("/api/trips", {
    method: "POST",
    status: 201,
    body: { name: "Taipei", baseCurrency: "TWD" },
  });
  assert.equal(trip.ownerId, owner.user.id);
  const path = `/api/trips/${trip.id}`;
  const paidById = trip.participants[0].id;
  const expense: CreateExpenseRequest = {
    amount: "100",
    currency: "TWD",
    description: "Taxi",
    expenseDate: "2026-06-24",
    paidById,
    participantIds: [paidById],
  };
  async function participant(name: string) {
    const { trip } = await owner.trip(`${path}/participants`, {
      method: "POST",
      status: 201,
      body: { name },
    });
    const person = trip.participants.find((p) => p.name === name);
    assert.ok(person);
    return person.id;
  }
  return { baseUrl, owner, trip, path, expense, participant };
}
