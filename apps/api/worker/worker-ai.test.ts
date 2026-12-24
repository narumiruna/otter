import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiConnection, AiLoginResponse } from "@narumitw/otter-contracts";
import type { Miniflare } from "miniflare";
import { expect, onTestFinished, test } from "vitest";
import {
  http,
  register,
  sessionCookie,
} from "../src/backend-contract-helpers.js";
import { decryptAiCredential } from "../src/server-ai-credentials.js";
import { api } from "../src/server-test-utils.js";
import { startLocalWorker } from "./local.js";

const entry = new URL("./ai-test-entry.ts", import.meta.url);
const ai = "/api/auth/ai";
const logins = `${ai}/logins`;
const connections = `${ai}/connections`;
const settings = {
  provider: "openai",
  model: "gpt-4o-mini",
  thinkingLevel: "off",
};
const apiKey: AiConnection = { provider: "openai", method: "api_key" };
const oauth: AiConnection = { provider: "anthropic", method: "oauth" };
type Browser = ReturnType<typeof http>;

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "otter-worker-ai-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  let worker = await startLocalWorker({ directory, entry });
  onTestFinished(() => worker.dispose());
  return {
    baseUrl: (await worker.ready).origin,
    storedCredential: () => storedCredential(worker),
    async restart(withKey: boolean) {
      await worker.dispose();
      worker = await startLocalWorker({
        directory,
        entry: withKey ? entry : undefined,
      });
      return (await worker.ready).origin;
    },
  };
}

async function storedCredential(worker: Miniflare) {
  const accounts = await worker.getDurableObjectNamespace("ACCOUNTS", "otter");
  const registry = accounts.get(accounts.idFromName("global"));
  const response = await registry.fetch(
    "https://registry.invalid/fixture/credential",
  );
  expect(response.status).toBe(200);
  return Buffer.from(await response.arrayBuffer());
}

async function start(browser: Browser, connection = apiKey) {
  const { login } = await browser.json<AiLoginResponse>(logins, {
    method: "POST",
    body: connection,
    status: 201,
  });
  expect(login).toEqual({
    ...connection,
    id: expect.any(String),
    status: "pending",
    events: [],
  });
  const path = `${logins}/${login.id}`;
  const read = async () => (await browser.json<AiLoginResponse>(path)).login;
  await expect.poll(read).toMatchObject({
    status: "pending",
    prompt: { type: connection.method === "oauth" ? "manual_code" : "secret" },
  });
  const { prompt, events } = await read();
  assert.ok(prompt);
  const respond = `${path}/respond`;
  const promptId = prompt.id;
  function reply(value: string) {
    return { method: "POST", body: { promptId, value } } as const;
  }
  async function submit(value: string, status: "complete" | "error") {
    const result = await browser.json(respond, reply(value));
    expect(JSON.stringify(result)).not.toContain(value);
    await expect.poll(read).toEqual({ ...login, status });
  }
  return { path, respond, reply, submit, events };
}

test("Worker AI prompts are session-only; encrypted credentials and settings survive restarts with or without a key", async () => {
  const live = await fixture();
  const owner = await register(live.baseUrl, "alice");
  const other = await register(live.baseUrl, "bob");
  const second = await api(live.baseUrl, "/api/auth/login", {
    method: "POST",
    body: JSON.stringify({
      username: owner.user.username,
      password: "password123",
    }),
  });
  const browser = http(live.baseUrl, {
    cookie: sessionCookie(second.response),
  });
  expect(await owner.json(`${ai}/catalog`)).toMatchObject({
    authenticationEnabled: true,
  });
  const login = await start(owner);
  const value = "synthetic-worker-api-key";
  for (const outsider of [other, browser]) {
    await outsider.json(login.path, { status: 404 });
    await outsider.json(login.respond, { ...login.reply(value), status: 404 });
    await outsider.json(login.path, { method: "DELETE", status: 404 });
  }
  await login.submit(value, "complete");
  await owner.json(login.respond, { ...login.reply(value), status: 400 });
  const save = { method: "PUT", body: settings } as const;
  expect(await owner.json(`${ai}/settings`, save)).toEqual({ settings });
  await other.json(`${ai}/settings`, { ...save, status: 400 });
  await other.json(`${connections}/openai`, { method: "DELETE" });
  expect(await browser.json(connections)).toEqual({ connections: [apiKey] });
  const pending = await start(owner, oauth);

  const restored = await live.restart(true);
  const resumed = http(restored, owner.headers);
  await resumed.json(pending.path, { status: 404 });
  expect(await resumed.json(connections)).toEqual({ connections: [apiKey] });
  expect(await resumed.json(`${ai}/settings`)).toEqual({ settings });
  const isolated = http(restored, other.headers);
  expect(await isolated.json(connections)).toEqual({ connections: [] });
  expect(await isolated.json(`${ai}/settings`)).toEqual({ settings: null });
  const bytes = await live.storedCredential();
  expect(bytes.includes(value)).toBe(false);
  expect(
    decryptAiCredential(Buffer.alloc(32, 0x25), owner.user.id, "openai", bytes),
  ).toEqual({ type: "api_key", key: value });

  const disabled = http(await live.restart(false), owner.headers);
  expect(await disabled.json(`${ai}/catalog`)).toMatchObject({
    authenticationEnabled: false,
  });
  await disabled.json(logins, { method: "POST", body: apiKey, status: 503 });
  expect(await disabled.json(connections)).toEqual({ connections: [apiKey] });
  expect(await disabled.json(`${ai}/settings`)).toEqual({ settings });
  await disabled.json(`${connections}/openai`, { method: "DELETE" });
  expect(await disabled.json(connections)).toEqual({ connections: [] });
  expect(await disabled.json(`${ai}/settings`)).toEqual({ settings: null });
});

test("Worker cancellation and provider failure preserve the previous connection", async () => {
  const live = await fixture();
  const owner = await register(live.baseUrl, "alice");
  const initial = await start(owner);
  await initial.submit("synthetic-original", "complete");
  const original = await live.storedCredential();
  const failed = await start(owner);
  await failed.submit("synthetic-rejected", "error");
  const cancelled = await start(owner);
  await owner.json(cancelled.path, { method: "DELETE" });
  await owner.json(cancelled.path, { status: 404 });
  await owner.json(cancelled.respond, {
    ...cancelled.reply("synthetic-late"),
    status: 404,
  });
  const manual = await start(owner, oauth);
  expect(manual.events).toEqual([
    { type: "auth_url", url: "https://provider.invalid/authorize" },
  ]);
  await manual.submit("synthetic-code", "complete");
  expect(await owner.json(connections)).toEqual({
    connections: [oauth, apiKey],
  });
  expect(await live.storedCredential()).toEqual(original);
});
