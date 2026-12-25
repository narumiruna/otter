import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  type AdminUsersResponse,
  type DeviceAuthorization,
  type DeviceTokenResponse,
  parseVersionedTripPayload,
  type UserResponse,
} from "@narumitw/otter-contracts";
import { describe, expect, test } from "vitest";
import {
  http,
  issueToken,
  ledger,
  register,
  sessionCookie,
  share,
} from "./backend-contract-helpers.js";
import { backend } from "./backend-fixture.js";
import { api } from "./server-test-utils.js";

describe("account HTTP contract", () => {
  test("concurrent registrations assign one admin and clients cannot choose a role", async () => {
    const { baseUrl } = await backend();
    const accounts = await Promise.all([
      register(baseUrl, "alice"),
      register(baseUrl, "bob"),
    ]);
    expect(accounts.map(({ user }) => user.role).sort()).toEqual([
      "admin",
      "user",
    ]);
    for (const account of accounts) {
      expect(await account.json("/api/me")).toEqual({ user: account.user });
    }

    const later = await api<UserResponse>(baseUrl, "/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        username: "admin",
        password: "password123",
        role: "admin",
      }),
    });
    expect(later.response.status).toBe(201);
    expect(later.data.user?.role).toBe("user");
    const browser = http(baseUrl, { cookie: sessionCookie(later.response) });
    const renamed = await browser.json("/api/me", {
      method: "PATCH",
      body: { username: "new_name", role: "admin" },
    });
    expect(renamed).toEqual({
      user: { ...later.data.user, username: "new_name", role: "user" },
    });
    expect(await browser.json("/api/me")).toEqual(renamed);
  });

  test("only admin browser sessions can list accounts, without guest or private fields", async () => {
    const { baseUrl, owner, path } = await ledger();
    const member = await register(baseUrl, "bob");
    const bearer = await issueToken(owner);
    const { guest } = await share(owner, path, "anyone-edit");
    const directory = "/api/admin/users";
    for (const headers of [
      {},
      bearer.headers,
      guest.headers,
      { ...owner.headers, ...bearer.headers },
      { ...owner.headers, ...guest.headers },
    ]) {
      const { response } = await api(baseUrl, directory, { headers });
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
    await member.json(directory, { status: 403 });

    const { data, response } = await api<AdminUsersResponse>(
      baseUrl,
      directory,
      { headers: owner.headers },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(data).toEqual({
      counts: { admin: 1, user: 1 },
      users: [owner.user, member.user].map((user) => ({
        ...user,
        createdAt: expect.stringMatching(
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
        ),
      })),
    });
  });

  test("only an admin browser session can change the registration setting", async () => {
    const { baseUrl, owner, path } = await ledger();
    const member = await register(baseUrl, "bob");
    const bearer = await issueToken(owner);
    const { guest } = await share(owner, path, "anyone-edit");
    const settings = "/api/admin/settings";
    for (const headers of [
      {},
      bearer.headers,
      guest.headers,
      { ...owner.headers, ...bearer.headers },
      { ...owner.headers, ...guest.headers },
    ]) {
      const { response } = await api(baseUrl, settings, {
        headers,
        method: "PATCH",
        body: JSON.stringify({ publicRegistrationEnabled: false }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
    await member.json(settings, {
      method: "PATCH",
      body: { publicRegistrationEnabled: false },
      status: 403,
    });
    for (const value of [undefined, null, "false", 0, 1, [], {}]) {
      await owner.json(settings, {
        method: "PATCH",
        body: { publicRegistrationEnabled: value },
        status: 400,
      });
    }
    expect(await http(baseUrl).json("/api/config")).toEqual({
      devLoginCredentials: null,
      publicRegistrationEnabled: true,
    });
  });

  test("closing registration preserves password login and new guest links; reopening allows signup", async () => {
    const { baseUrl, owner, path } = await ledger();
    const config = async (publicRegistrationEnabled: boolean) => {
      const { data, response } = await api(baseUrl, "/api/config");
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(data).toEqual({
        devLoginCredentials: null,
        publicRegistrationEnabled,
      });
    };
    const update = async (publicRegistrationEnabled: boolean) => {
      const { data, response } = await api(baseUrl, "/api/admin/settings", {
        method: "PATCH",
        headers: owner.headers,
        body: JSON.stringify({ publicRegistrationEnabled }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(data).toEqual({ publicRegistrationEnabled });
      await config(publicRegistrationEnabled);
    };
    await config(true);
    await update(false);
    const client = http(baseUrl);
    for (const username of ["alice", "new_user"]) {
      expect(
        await client.json("/api/auth/register", {
          method: "POST",
          body: { username, password: "password123" },
          status: 403,
        }),
      ).toEqual({ error: "目前不開放註冊", code: "registration_closed" });
    }
    expect(
      await client.json("/api/auth/login", {
        method: "POST",
        body: { username: "alice", password: "password123" },
      }),
    ).toEqual({ user: owner.user });
    const { guest } = await share(owner, path, "anyone-edit");
    await guest.trip(`${path}/participants`, {
      method: "POST",
      body: { name: "Pat" },
      status: 201,
    });
    await update(true);
    expect((await register(baseUrl, "new_user")).user.role).toBe("user");
  });

  test("directory searches are literal and counts precede the role filter", async () => {
    const { baseUrl } = await backend();
    const admin = await register(baseUrl, "alice");
    const member = await register(
      baseUrl,
      "bob_chen",
      "Alice Évora 50% \\[*?]",
    );
    await register(baseUrl, "chris");
    const list = (query: string) =>
      admin.json<AdminUsersResponse>(`/api/admin/users?${query}`);

    const matches = await list("search=+LiC+");
    expect(matches.counts).toEqual({ admin: 1, user: 1 });
    expect(matches.users).toMatchObject([admin.user, member.user]);
    const [alice, bob] = matches.users;
    expect(await list("search=lic&role=user")).toEqual({
      users: [bob],
      counts: matches.counts,
    });
    expect(await list("search=lic&role=admin")).toEqual({
      users: [alice],
      counts: matches.counts,
    });
    for (const text of [" @BOB_ ", "éVoRa", "%", "_", "\\", "[", "*", "?"]) {
      expect(await list(`search=${encodeURIComponent(text)}`)).toEqual({
        users: [bob],
        counts: { admin: 0, user: 1 },
      });
    }
    expect(await list("search=missing")).toEqual({
      users: [],
      counts: { admin: 0, user: 0 },
    });
    for (const query of [
      "role=all",
      "order=name",
      "page=0",
      "page=1.5",
      "page=9007199254740991",
      "search=%00",
      `search=${"x".repeat(257)}`,
    ]) {
      await admin.json(`/api/admin/users?${query}`, { status: 400 });
    }
  });

  test("one username claim wins; rename, login and logout preserve account identity", async () => {
    const { baseUrl } = await backend();
    const password = "password123";
    const attempts = await Promise.all(
      [" Alice ", "ALICE"].map((username) =>
        api<UserResponse>(baseUrl, "/api/auth/register", {
          method: "POST",
          body: JSON.stringify({ username, password }),
        }),
      ),
    );
    expect(attempts.map(({ response }) => response.status).sort()).toEqual([
      201, 409,
    ]);
    const winner = attempts.find(({ response }) => response.status === 201);
    assert.ok(winner?.data.user);
    expect(winner.data.user.username).toBe("alice");
    expect(winner.data.user.role).toBe("admin");
    expect(winner.response.headers.get("set-cookie")).toMatch(
      /; HttpOnly; Path=\/; SameSite=Lax; Max-Age=[1-9]/,
    );
    const browser = http(baseUrl, { cookie: sessionCookie(winner.response) });
    const renamed = await browser.json("/api/me", {
      method: "PATCH",
      body: { username: " New_Alice " },
    });
    expect(renamed).toEqual({
      user: { ...winner.data.user, username: "new_alice" },
    });
    const login = (username: string) =>
      api<UserResponse>(baseUrl, "/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ username, password }),
      });
    expect((await login("alice")).response.status).toBe(401);
    const second = await login("NEW_ALICE");
    expect(second.response.status).toBe(200);
    expect(second.data).toEqual(renamed);
    const logout = await api(baseUrl, "/api/auth/logout", {
      headers: browser.headers,
      method: "POST",
    });
    expect(logout.response.status).toBe(200);
    expect(logout.response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(await browser.json("/api/me")).toEqual({ user: null });
    await browser.json("/api/trips", { status: 401 });
    expect(
      await http(baseUrl, { cookie: sessionCookie(second.response) }).json(
        "/api/me",
      ),
    ).toEqual(renamed);
  });

  test("unknown APIs and malformed or oversized JSON never fall through to the SPA", async () => {
    const { baseUrl } = await backend();
    const guest = http(baseUrl);
    expect(await guest.json("/api/not-found", { status: 404 })).toEqual({
      error: "找不到 API",
    });
    const malformed = { method: "POST", body: "{" };
    expect(
      (await api(baseUrl, "/api/auth/login", malformed)).response.status,
    ).toBe(400);
    expect(
      (await api(baseUrl, "/api/trips/restore", malformed)).response.status,
    ).toBe(401);
    await guest.json("/api/auth/login", {
      method: "POST",
      body: { username: "a".repeat(1024 * 1024) },
      status: 413,
    });
  });

  test("registration and login have independent per-client limits", async () => {
    const { baseUrl } = await backend();
    for (const [path, limit] of [
      ["/api/auth/register", 5],
      ["/api/auth/login", 10],
    ] as const) {
      for (let i = 0; i < limit; i++) {
        await http(baseUrl).json(path, {
          method: "POST",
          body: {},
          status: 400,
        });
      }
      const blocked = await api(baseUrl, path, { method: "POST", body: "{}" });
      expect(blocked.response.status).toBe(429);
      expect(
        Number(blocked.response.headers.get("Retry-After")),
      ).toBeGreaterThan(0);
    }
  });

  test("device approval and exchange are single-use; revocation stops the CLI session", async () => {
    const { baseUrl } = await backend();
    const browser = await register(baseUrl, "traveler");
    const path = "/api/auth/device";
    const device = await http(baseUrl).json<DeviceAuthorization>(path, {
      method: "POST",
      status: 201,
    });
    expect(device).toMatchObject({ expires_in: 600, interval: 3 });
    expect(
      new URL(device.verification_uri_complete).searchParams.get("code"),
    ).toBe(device.user_code);
    const poll = () =>
      api<DeviceTokenResponse | { error: string }>(baseUrl, `${path}/token`, {
        method: "POST",
        body: JSON.stringify({ device_code: device.device_code }),
      });
    expect((await poll()).data).toEqual({ error: "authorization_pending" });
    expect(await browser.json(`${path}/${device.user_code}`)).toMatchObject({
      userCode: device.user_code,
      clientName: "Otter CLI",
    });
    const approve = {
      method: "POST",
      body: { userCode: device.user_code },
    } as const;
    await browser.json(`${path}/approve`, approve);
    await browser.json(`${path}/approve`, { ...approve, status: 404 });
    const exchanged = await Promise.all([poll(), poll()]);
    expect(exchanged.map(({ response }) => response.status).sort()).toEqual([
      200, 400,
    ]);
    expect(
      exchanged.find(({ response }) => response.status === 400)?.data,
    ).toEqual({ error: "invalid_grant" });
    const token = exchanged.find(({ response }) => response.ok)?.data;
    assert.ok(token && "access_token" in token);
    expect(token.token_type).toBe("Bearer");
    const cli = http(baseUrl, {
      authorization: `Bearer ${token.access_token}`,
    });
    expect(await cli.json("/api/me")).toEqual({ user: browser.user });
    await cli.json(`${path}/approve`, { ...approve, status: 401 });
    await cli.json("/api/auth/tokens/current", { method: "DELETE" });
    await cli.json("/api/trips", { status: 401 });
  });

  test("without an encryption key, AI settings remain private and new connections are disabled", async () => {
    const { baseUrl } = await backend();
    const browser = await register(baseUrl, "traveler");
    const bearer = await issueToken(browser);
    const path = "/api/auth/ai";
    await bearer.json(`${path}/settings`, { status: 401 });
    expect(await browser.json(`${path}/catalog`)).toMatchObject({
      authenticationEnabled: false,
    });
    const login = {
      method: "POST",
      body: { provider: "openai", method: "api_key" },
    } as const;
    await browser.json(`${path}/logins`, {
      ...login,
      headers: { Origin: "https://other.example" },
      status: 403,
    });
    expect(
      await browser.json(`${path}/logins`, { ...login, status: 503 }),
    ).toEqual({ error: "AI authentication is disabled" });
    await browser.json(`${path}/settings`, {
      method: "PUT",
      body: { provider: "openai", model: "gpt-4o-mini", thinkingLevel: "off" },
      status: 400,
    });
    expect(await browser.json(`${path}/settings`)).toEqual({ settings: null });
    expect(await browser.json(`${path}/connections`)).toEqual({
      connections: [],
    });
  });
});

test("MCP uses the live personal token, checks Origin, and honors group API writes", async () => {
  const { baseUrl, owner, path, trip, expense } = await ledger();
  const bearer = await issueToken(owner);
  const tokens = "/api/auth/tokens";
  expect(
    await owner.json(tokens, { method: "POST", body: bearer.request }),
  ).toEqual(bearer.created);
  expect(await owner.json(tokens)).toEqual({ tokens: [bearer.created.token] });
  await bearer.json(tokens, { status: 401 });
  await owner.json("/mcp", { method: "POST", status: 401 });
  await bearer.json("/mcp", {
    method: "POST",
    headers: { Origin: "https://other.example" },
    status: 403,
  });
  const client = new Client({ name: "contract", version: "1.0.0" });
  const call = async (
    name: string,
    args: Record<string, unknown>,
    status: number,
  ) => {
    const result = await client.callTool({
      name,
      arguments: { tripId: trip.id, ...args },
    });
    expect(result.isError === true).toBe(status >= 400);
    const content = result.structuredContent;
    assert.ok(
      content &&
        typeof content === "object" &&
        "status" in content &&
        "data" in content,
    );
    expect(content.status).toBe(status);
    return content.data;
  };
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", baseUrl), {
        requestInit: {
          headers: { ...bearer.headers, Origin: "http://localhost" },
        },
      }),
    );
    const foreignExpense = { ...expense, currency: "USD", amount: "2.50" };
    await call("otter_add_expense", foreignExpense, 403);
    await owner.trip(path, { method: "PATCH", body: { allowApiWrites: true } });
    const added = parseVersionedTripPayload(
      await call("otter_add_expense", foreignExpense, 201),
    );
    expect(added.trip.expenses).toMatchObject([
      {
        amountMinor: 250,
        exchangeRate: {
          source: "visa",
          rateToBase: 32,
          date: expense.expenseDate,
        },
      },
    ]);
    expect((await owner.trip(path)).trip.expenses).toEqual(added.trip.expenses);
    const expenseId = added.trip.expenses[0].id;
    await call(
      "otter_update_expense",
      { expenseId, version: 1, amount: "120" },
      200,
    );
    await call(
      "otter_update_expense",
      { expenseId, version: 1, amount: "130" },
      412,
    );
    await owner.trip(path, {
      method: "PATCH",
      body: { allowApiWrites: false },
    });
    await call("otter_add_expense", expense, 403);
    await owner.json(`${tokens}/${bearer.request.id}`, { method: "DELETE" });
    await expect(client.listTools()).rejects.toThrow();
    await bearer.json(path, { status: 401 });
  } finally {
    await client.close();
  }
});
