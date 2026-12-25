import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { createAdaptorServer } from "@hono/node-server";
import {
  type AiLoginResponse,
  type CreateExpenseRequest,
  type CreateExpenseResponse,
  parseExpenseHistoryPage,
} from "@narumitw/otter-contracts";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { http, register } from "./backend-contract-helpers.js";
import { fixtureRate } from "./fixture-rate.js";
import { openNodeDatabase } from "./node-database.js";
import { createApp } from "./server.js";
import { decryptAiCredential } from "./server-ai-credentials.js";
import { api, closeServer, listen } from "./server-test-utils.js";

const credential = {
  type: "api_key",
  key: "synthetic-recovery-fixture",
} as const;

beforeEach(() => {
  vi.stubEnv("ENCRYPTION_KEY", undefined);
  vi.stubEnv("PASSWORD_AUTH_TRUST_PROXY", undefined);
  vi.stubEnv("PASSKEY_ORIGIN", "http://localhost");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
});

function databasePath() {
  const dir = mkdtempSync(join(tmpdir(), "otter-recovery-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "otter.sqlite");
}

async function start(file = databasePath()) {
  const db = await openNodeDatabase(`sqlite://${file}`);
  const app = createApp(db, {
    exchangeRates: { fetchRate: fixtureRate },
    aiAuth: { login: async () => credential },
  });
  const server = await listen(createAdaptorServer({ fetch: app.fetch }));
  async function stop() {
    if (!server.listening) return;
    await closeServer(server);
    await db.end();
  }
  onTestFinished(stop);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { file, baseUrl: `http://127.0.0.1:${address.port}`, stop };
}

async function snapshot(file: string) {
  const target = databasePath();
  using source = new DatabaseSync(file, { readOnly: true });
  await backup(source, target);
  chmodSync(target, 0o600);
  expect(statSync(target).mode & 0o077).toBe(0);
  using copy = new DatabaseSync(target, { readOnly: true });
  expect(copy.prepare("PRAGMA integrity_check").all()).toEqual([
    { integrity_check: "ok" },
  ]);
  expect(copy.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  return target;
}

async function setup() {
  const live = await start();
  const owner = await register(live.baseUrl, "alice");
  const { trip } = await owner.trip("/api/trips", {
    method: "POST",
    status: 201,
    body: { name: "Taipei", baseCurrency: "TWD" },
  });
  const path = `/api/trips/${trip.id}`;
  const { trip: group } = await owner.trip(`${path}/participants`, {
    method: "POST",
    status: 201,
    body: { name: "Ben" },
  });
  const paidById = trip.participants[0].id;
  const other = group.participants.find((person) => person.name === "Ben");
  assert.ok(other);
  const expense: CreateExpenseRequest = {
    description: "Train",
    amount: "100",
    currency: "TWD",
    expenseDate: "2026-06-24",
    paidById,
    participantIds: [other.id, paidById],
  };
  return { live, owner, path, expenses: `${path}/expenses`, expense, other };
}

function operation(body: CreateExpenseRequest) {
  return {
    method: "POST",
    headers: { "Idempotency-Key": randomUUID() },
    body,
  } as const;
}

const receiptBytes = new Uint8Array([137, 80, 78, 71, 0, 255, 1]);
function upload(owner: ReturnType<typeof http>, url: string, version: number) {
  return api(owner.baseUrl, url, {
    method: "PUT",
    body: receiptBytes,
    headers: {
      ...owner.headers,
      "Content-Type": "image/png",
      "If-Match": `"${version}"`,
    },
  });
}

test("a closure during password fallback rolls back the claim and survives restart", async () => {
  const live = await start();
  const admin = await register(live.baseUrl, "alice");
  const username = "pending";
  const { challengeId } = await http(live.baseUrl).json<{
    challengeId: string;
  }>("/api/auth/passkey/register/options", {
    method: "POST",
    body: { username },
  });
  const db = await openNodeDatabase(`sqlite://${live.file}`);
  assert.equal(db.dialect, "sqlite");
  try {
    const app = createApp({
      ...db,
      async transaction(operation) {
        // Close after the public check and hashing, before BEGIN IMMEDIATE.
        await admin.json("/api/admin/settings", {
          method: "PATCH",
          body: { publicRegistrationEnabled: false },
        });
        return db.transaction(operation);
      },
    });
    const signup = await app.request("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, challengeId, password: "password123" }),
    });
    expect(signup.status).toBe(403);
    expect(await signup.json()).toMatchObject({ code: "registration_closed" });
    expect(
      (await db.query("SELECT id FROM passkey_signup_challenges")).rows,
    ).toEqual([{ id: challengeId }]);
    expect((await db.query("SELECT username FROM users")).rows).toEqual([
      { username: "alice" },
    ]);
  } finally {
    await db.end();
  }
  await live.stop();
  const restarted = await start(live.file);
  expect(await http(restarted.baseUrl).json("/api/config")).toMatchObject({
    publicRegistrationEnabled: false,
  });
});

test("a live backup restores the session, ledger, history, image and deleted operation after 129 newer writes", async () => {
  const { live, owner, path, expenses, expense, other } = await setup();
  const oldest = operation(expense);
  const deleted = await owner.json<CreateExpenseResponse>(expenses, {
    ...oldest,
    status: 201,
  });
  await owner.json(`${expenses}/${deleted.createdExpenseId}`, {
    method: "DELETE",
    headers: { "If-Match": '"1"' },
  });
  for (let i = 0; i < 128; i++) {
    await owner.json(expenses, { ...operation(expense), status: 201 });
  }
  const { createdExpenseId } = await owner.json<CreateExpenseResponse>(
    expenses,
    { ...operation(expense), status: 201 },
  );
  const url = `${expenses}/${createdExpenseId}`;
  await owner.json(url, {
    method: "PATCH",
    headers: { "If-Match": '"1"' },
    body: { amount: "120" },
  });
  const receipt = `${url}/receipt`;
  expect((await upload(owner, receipt, 2)).response.status).toBe(201);
  const golden = await owner.trip(path);
  expect(golden.trip.expenses).toHaveLength(129);
  expect(
    golden.trip.expenses.find(({ id }) => id === createdExpenseId),
  ).toMatchObject({
    amountMinor: 120,
    version: 3,
    participantIds: expense.participantIds,
    receiptUrl: receipt,
  });
  // 128 x 100 + 120 TWD, shared equally.
  expect(golden.balances).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        participantId: expense.paidById,
        amountMinor: 6460,
        currency: "TWD",
      }),
      expect.objectContaining({
        participantId: other.id,
        amountMinor: -6460,
        currency: "TWD",
      }),
    ]),
  );
  expect(golden.settlements).toMatchObject([
    {
      fromId: other.id,
      toId: expense.paidById,
      amountMinor: 6460,
      currency: "TWD",
    },
  ]);
  const historyPath = `${path}/expense-history?expenseId=${createdExpenseId}`;
  const history = parseExpenseHistoryPage(await owner.json(historyPath));
  expect(history.revisions.find(({ version }) => version === 2)).toMatchObject({
    previousSnapshot: { expense: { amountMinor: 100 } },
    snapshot: { expense: { amountMinor: 120 } },
  });
  expect(history.revisions.find(({ version }) => version === 3)).toMatchObject({
    source: "receipt",
    snapshot: { receipt: { mimeType: "image/png" } },
  });
  const copy = await snapshot(live.file);
  // Changes after the backup must not reach the restored instance.
  await owner.json(url, { method: "DELETE", headers: { "If-Match": '"3"' } });
  await owner.json("/api/auth/logout", { method: "POST" });
  expect(await owner.json("/api/me")).toEqual({ user: null });
  await live.stop();

  const restored = await start(copy);
  const browser = http(restored.baseUrl, owner.headers);
  expect(await browser.json("/api/me")).toEqual({ user: owner.user });
  expect(await browser.trip(path)).toEqual(golden);
  expect(parseExpenseHistoryPage(await browser.json(historyPath))).toEqual(
    history,
  );
  const image = await fetch(restored.baseUrl + receipt, {
    headers: owner.headers,
  });
  expect(image.status).toBe(200);
  expect(image.headers.get("content-type")).toBe("image/png");
  expect(new Uint8Array(await image.arrayBuffer())).toEqual(receiptBytes);
  const replay = await browser.json<CreateExpenseResponse>(expenses, oldest);
  expect(replay.createdExpenseId).toBe(deleted.createdExpenseId);
  expect(replay.trip).toEqual(golden.trip);
  await browser.json(expenses, {
    ...oldest,
    body: { ...expense, amount: "101" },
    status: 409,
  });

  const fresh = operation(expense);
  const added = await browser.json<CreateExpenseResponse>(expenses, {
    ...fresh,
    status: 201,
  });
  await restored.stop();
  const restarted = http((await start(copy)).baseUrl, owner.headers);
  const retry = await restarted.json<CreateExpenseResponse>(expenses, fresh);
  expect(retry.createdExpenseId).toBe(added.createdExpenseId);
  expect(retry.trip.expenses).toHaveLength(130);
  expect(retry.trip).toEqual(added.trip);
}, 90_000);

test("the backup retains AI settings and the encrypted connection with a separately supplied key", async () => {
  const key = randomBytes(32);
  vi.stubEnv("ENCRYPTION_KEY", key.toString("hex"));
  const live = await start();
  const owner = await register(live.baseUrl, "alice");
  const provider = "openai";
  const connection = { provider, method: "api_key" };
  const settings = { provider, model: "gpt-4o-mini", thinkingLevel: "off" };
  const { login } = await owner.json<AiLoginResponse>("/api/auth/ai/logins", {
    method: "POST",
    status: 201,
    body: connection,
  });
  await expect
    .poll(
      async () =>
        (await owner.json<AiLoginResponse>(`/api/auth/ai/logins/${login.id}`))
          .login.status,
    )
    .toBe("complete");
  await owner.json("/api/auth/ai/settings", { method: "PUT", body: settings });
  const copy = await snapshot(live.file);
  await live.stop();
  const restored = http((await start(copy)).baseUrl, owner.headers);
  const other = await register(restored.baseUrl, "ben");
  expect(await other.json("/api/auth/ai/connections")).toEqual({
    connections: [],
  });
  expect(await other.json("/api/auth/ai/settings")).toEqual({ settings: null });
  expect(await restored.json("/api/auth/ai/connections")).toEqual({
    connections: [connection],
  });
  expect(await restored.json("/api/auth/ai/settings")).toEqual({ settings });
  using db = new DatabaseSync(copy, { readOnly: true });
  const bytes = db
    .prepare(
      "SELECT encrypted_credential FROM user_ai_credentials WHERE user_id = ? AND provider = ?",
    )
    .get(owner.user.id, provider)?.encrypted_credential;
  assert.ok(bytes instanceof Uint8Array);
  const encrypted = Buffer.from(bytes);
  expect(encrypted.includes(credential.key)).toBe(false);
  expect(decryptAiCredential(key, owner.user.id, provider, encrypted)).toEqual(
    credential,
  );
});

test("a failed revision rolls back the expense, split, image, version and offline key", async () => {
  const { live, owner, path, expenses, expense } = await setup();
  await owner.json(expenses, { method: "POST", status: 201, body: expense });
  const original = await owner.trip(path);
  const url = `${expenses}/${original.trip.expenses[0].id}`;
  const history = `${path}/expense-history`;
  const before = await owner.json(history);
  using db = new DatabaseSync(live.file);
  db.exec(`CREATE TRIGGER fail_revision BEFORE INSERT ON expense_revisions
    BEGIN SELECT RAISE(ABORT, 'fixture revision failure'); END`);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const pending = operation(expense);
  await owner.json(expenses, { ...pending, status: 500 });
  await owner.json(url, {
    method: "PATCH",
    headers: { "If-Match": '"1"' },
    body: { amount: "200", participantIds: [expense.paidById] },
    status: 500,
  });
  expect((await upload(owner, `${url}/receipt`, 1)).response.status).toBe(500);
  expect(errors).toHaveBeenCalledTimes(3);
  for (const [error] of errors.mock.calls)
    expect(error).toMatchObject({ message: "fixture revision failure" });
  errors.mockRestore();
  expect(await owner.trip(path)).toEqual(original);
  expect(await owner.json(history)).toEqual(before);
  await owner.json(`${url}/receipt`, { status: 404 });
  db.exec("DROP TRIGGER fail_revision");
  const retry = await owner.trip(expenses, { ...pending, status: 201 });
  expect(retry.trip.expenses).toHaveLength(2);
});

test("a blocked write returns a bounded 503 and the same operation can be retried", async () => {
  const { live, owner, path, expenses, expense } = await setup();
  const pending = operation(expense);
  using writer = new DatabaseSync(live.file);
  writer.exec("BEGIN IMMEDIATE");
  const startTime = performance.now();
  const { response } = await api(live.baseUrl, expenses, {
    method: "POST",
    headers: { ...owner.headers, ...pending.headers },
    body: JSON.stringify(expense),
  });
  expect(performance.now() - startTime).toBeLessThan(5000);
  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe("1");
  writer.exec("ROLLBACK");
  expect((await owner.trip(path)).trip.expenses).toEqual([]);
  const retry = await owner.trip(expenses, { ...pending, status: 201 });
  expect(retry.trip.expenses).toHaveLength(1);
});
