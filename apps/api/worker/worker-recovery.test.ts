import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CreateExpenseResponse,
  parseExpenseHistoryPage,
} from "@narumitw/otter-contracts";
import { describe, expect, onTestFinished, test } from "vitest";
import { http, register, share } from "../src/backend-contract-helpers.js";
import { api } from "../src/server-test-utils.js";
import { startLocalWorker } from "./local.js";

async function local() {
  const root = await mkdtemp(join(tmpdir(), "otter-worker-recovery-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const entry = new URL("./fault-entry.ts", import.meta.url);
  const directory = join(root, "live");
  let worker = await startLocalWorker({ directory, entry });
  onTestFinished(() => worker.dispose());

  function commands(binding: "ACCOUNTS" | "TRIPS", name: string) {
    return async (command: string, body?: unknown) => {
      const ns = await worker.getDurableObjectNamespace(binding);
      const stub = ns.get(ns.idFromName(name));
      const response = await stub.fetch(`https://fixture/fault/${command}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(await response.text());
      return response.json();
    };
  }

  return {
    baseUrl: (await worker.ready).origin,
    registry: commands("ACCOUNTS", "global"),
    ledger: (id: string) => commands("TRIPS", id),
    bucket: () => worker.getR2Bucket("RECEIPTS"),
    async restart(restoreCopy = false) {
      await worker.dispose();
      const target = restoreCopy ? join(root, "restored") : directory;
      if (restoreCopy) await cp(directory, target, { recursive: true });
      worker = await startLocalWorker({ directory: target, entry });
      return (await worker.ready).origin;
    },
  };
}

const bytes = new Uint8Array([137, 80, 78, 71, 0, 255, 1]);

async function group() {
  const instance = await local();
  const owner = await register(instance.baseUrl, "alice");
  const { trip } = await owner.trip("/api/trips", {
    method: "POST",
    body: { name: "Taipei", baseCurrency: "TWD" },
    status: 201,
  });
  const path = `/api/trips/${trip.id}`;
  const paidById = trip.participants[0].id;
  const post = {
    method: "POST",
    headers: {
      "Idempotency-Key": randomUUID(),
      "X-Otter-Queue-User": owner.user.id,
    },
    body: {
      description: "Train",
      expenseDate: "2026-06-24",
      currency: "TWD",
      amount: "100",
      paidById,
      participantIds: [paidById],
    },
  } as const;
  const { createdExpenseId } = await owner.json<CreateExpenseResponse>(
    `${path}/expenses`,
    { ...post, status: 201 },
  );
  const receipt = `${path}/expenses/${createdExpenseId}/receipt`;
  const upload = await api(instance.baseUrl, receipt, {
    method: "PUT",
    headers: {
      ...owner.headers,
      "Content-Type": "image/png",
      "If-Match": '"1"',
    },
    body: bytes,
  });
  expect(upload.response.status).toBe(201);
  return {
    ...instance,
    owner,
    trip,
    path,
    post,
    receipt,
    createdExpenseId,
    ledger: instance.ledger(trip.id),
  };
}

describe("worker integration: recovery", () => {
  test("the SPA handles share and device URLs but not API or MCP requests", async () => {
    const { baseUrl } = await local();
    const index = await (await fetch(`${baseUrl}/`)).text();
    expect(index).toContain('<div id="app"></div>');
    for (const path of ["/share/example", "/device"]) {
      const page = await fetch(baseUrl + path);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(await page.text()).toBe(index);
    }
    for (const path of ["/api", "/api/unknown"]) {
      const missing = await fetch(baseUrl + path, {
        headers: { Accept: "text/html" },
      });
      expect(missing.status).toBe(404);
      expect(missing.headers.get("content-type")).toContain("application/json");
      expect(await missing.json()).toEqual({ error: expect.any(String) });
    }
    const mcp = await fetch(`${baseUrl}/mcp`, { method: "POST" });
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get("www-authenticate")).toBe('Bearer realm="otter"');
  });

  test("an empty site assigns one admin and keeps its accounts and trips after restart", async () => {
    const { baseUrl, restart } = await local();
    const admin = await register(baseUrl, "alice");
    expect(admin.user.role).toBe("admin");
    expect(await admin.json("/api/trips")).toEqual({
      trips: [],
      archivedTrips: [],
    });
    const member = await register(baseUrl, "bob");
    expect(member.user.role).toBe("user");
    const { trip } = await admin.trip("/api/trips", {
      method: "POST",
      body: { name: "Taipei", baseCurrency: "TWD" },
      status: 201,
    });

    const restarted = await restart();
    for (const account of [admin, member])
      expect(await http(restarted, account.headers).json("/api/me")).toEqual({
        user: account.user,
      });
    expect(
      await http(restarted, admin.headers).json("/api/trips"),
    ).toMatchObject({
      trips: [{ id: trip.id, name: trip.name }],
    });
  });

  test("the registration setting survives a registry restart", async () => {
    const { baseUrl, restart } = await local();
    const admin = await register(baseUrl, "alice");
    await admin.json("/api/admin/settings", {
      method: "PATCH",
      body: { publicRegistrationEnabled: false },
    });
    expect(await http(await restart()).json("/api/config")).toMatchObject({
      publicRegistrationEnabled: false,
    });
  });

  test("registration limits survive eviction and restart", async () => {
    const { baseUrl, restart } = await local();
    for (let i = 0; i < 5; i++)
      await http(baseUrl).json("/api/auth/register", {
        method: "POST",
        body: {},
        status: 400,
      });
    await http(await restart()).json("/api/auth/register", {
      method: "POST",
      body: {},
      status: 429,
    });
  });

  test("expired links are rejected even while the registry points to them", async () => {
    const { owner, baseUrl, path, ledger, receipt } = await group();
    const link = await share(owner, path, "anyone-edit");
    await link.guest.trip(path);
    await ledger("expire-links");
    await http(baseUrl).json(link.path, { status: 404 });
    await link.guest.json(receipt, { status: 401 });
    await link.guest.json(`${path}/participants`, {
      method: "POST",
      body: { name: "Expired" },
      status: 401,
    });
  });

  test("an interrupted ledger upgrade rolls back; both objects migrate version 1 on restart", async () => {
    const { registry, ledger, restart } = await local();
    const trip = ledger("legacy");
    const legacy = { version: 1, user: "alice", objects: [] };
    expect(await registry("legacy")).toEqual(legacy);
    expect(await trip("interrupt")).toEqual(legacy);
    expect(await http(await restart()).json("/api/config")).toMatchObject({
      publicRegistrationEnabled: true,
    });
    expect(await registry("schema")).toEqual({
      version: 4,
      user: "alice",
      userRole: "admin",
      objects: ["indexed_trips"],
    });
    expect(await trip("schema")).toEqual({
      version: 4,
      user: "alice",
      objects: ["expense_snapshots", "receipt_objects", "trip_outbox"],
    });
  });

  test("a stopped backup restores the session, offline operation, history and private R2 bytes after index loss", async () => {
    const {
      owner,
      path,
      trip,
      post,
      receipt,
      createdExpenseId,
      ledger,
      registry,
      restart,
      bucket,
    } = await group();
    const link = await share(owner, path, "readonly");
    const golden = await owner.trip(path);
    const history = `${path}/expense-history`;
    const revisions = parseExpenseHistoryPage(await owner.json(history));
    expect(revisions.revisions.map((row) => row.version)).toEqual([2, 1]);
    const url = await restart(true);
    const restored = http(url, owner.headers);
    expect(await restored.json("/api/me")).toEqual({ user: owner.user });
    expect(await restored.trip(path)).toEqual(golden);
    await registry("clear");
    expect(await restored.json("/api/trips")).toMatchObject({ trips: [] });
    await restored.json(path, { status: 404 });
    await http(url).json(link.path, { status: 404 });
    const snapshot = await ledger("current");
    await registry("project", snapshot);
    expect(await restored.json("/api/trips")).toMatchObject({
      trips: [{ id: trip.id, expenseCount: 1 }],
    });
    expect(await http(url).json(link.path)).toMatchObject({ readonly: true });
    const replay = await restored.json<CreateExpenseResponse>(
      `${path}/expenses`,
      post,
    );
    expect(replay.createdExpenseId).toBe(createdExpenseId);
    expect(replay.trip).toEqual(golden.trip);
    expect(parseExpenseHistoryPage(await restored.json(history))).toEqual(
      revisions,
    );
    const image = await fetch(url + receipt, { headers: owner.headers });
    expect(image.status).toBe(200);
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(bytes);
    const r2 = await bucket();
    const { objects } = await r2.list();
    expect(objects).toHaveLength(1);
    const stored = await r2.get(objects[0].key);
    assert.ok(stored);
    expect(new Uint8Array(await stored.arrayBuffer())).toEqual(bytes);
  });

  test("the registry alarm recovers a committed creation after lost delivery and restart", async () => {
    const { baseUrl, registry, ledger, restart } = await local();
    const owner = await register(baseUrl, "alice");
    const create = { method: "POST", body: { name: "Taipei" } } as const;
    await registry("reject");
    await owner.json("/api/trips", { ...create, status: 500 });
    const pending = await registry("pending");
    assert.ok(Array.isArray(pending) && pending.length === 1);
    const claim: unknown = pending[0];
    assert.ok(claim && typeof claim === "object" && "tripId" in claim);
    const { tripId } = claim;
    assert.ok(typeof tripId === "string");
    const trip = ledger(tripId);
    const event = await trip("current");
    expect(event).toMatchObject({
      tripId,
      version: 1,
      trip: { name: "Taipei" },
    });
    const recovered = http(await restart(), owner.headers);
    await recovered.json("/api/trips", { ...create, status: 409 });
    expect(await recovered.json("/api/trips")).toMatchObject({ trips: [] });
    expect(await trip("pending")).toMatchObject({
      alarm: expect.any(Number),
      event,
    });
    await registry("expire");
    await expect.poll(() => registry("pending")).toEqual([]);
    expect(await recovered.json("/api/trips")).toMatchObject({
      trips: [{ id: tripId, name: "Taipei" }],
    });
    await registry("resume");
    await trip("alarm");
    await expect.poll(() => trip("pending")).toMatchObject({ event: null });
    expect(await trip("current")).toEqual(event);
    await recovered.json("/api/trips", { ...create, status: 409 });
  });

  test("stale member and share candidates cannot grant reads, replay, edits or receipt access before alarm repair", async () => {
    const { owner, baseUrl, path, trip, ledger, registry, receipt, post } =
      await group();
    const editor = await register(baseUrl, "bob");
    await owner.trip(`${path}/members`, {
      method: "POST",
      body: { username: "bob" },
      status: 201,
    });
    const link = await share(owner, path, "anyone-edit");
    const edit = { ...post, headers: { "Idempotency-Key": randomUUID() } };
    await editor.trip(`${path}/expenses`, { ...edit, status: 201 });
    const previous = await ledger("current");
    const stale = await registry("index");
    expect(stale).toMatchObject({
      members: expect.arrayContaining([owner.user.id, editor.user.id]),
      shares: 1,
    });
    await ledger("hold");
    await registry("reject");
    await owner.json(`${path}/members/${editor.user.id}`, { method: "DELETE" });
    await owner.json(`${path}/share-links/${link.id}`, { method: "DELETE" });
    expect(await editor.json("/api/trips")).toEqual({
      trips: [],
      archivedTrips: [],
    });
    await editor.json(path, { status: 404 });
    await editor.json(receipt, { status: 404 });
    await editor.json(`${path}/expenses`, { ...edit, status: 404 });
    await http(baseUrl).json(link.path, { status: 404 });
    await link.guest.json(`${path}/participants`, {
      method: "POST",
      body: { name: "Pat" },
      status: 401,
    });
    expect(await registry("index")).toEqual(stale);
    const current = await ledger("current");
    expect(current).toMatchObject({
      tripId: trip.id,
      trip: { memberIds: [owner.user.id], shareHashes: [] },
    });
    await ledger("ack", previous);
    expect(await ledger("pending")).toMatchObject({
      event: current,
      alarm: expect.any(Number),
    });
    // The alarm must retain the event and schedule a retry while the
    // registry is still down. Advance that retry without sleeping a minute.
    const retryAfter = Date.now() + 30_000;
    await ledger("alarm");
    await expect
      .poll(async () => {
        const state = await ledger("pending");
        assert.ok(state && typeof state === "object" && "alarm" in state);
        return state.alarm;
      })
      .toBeGreaterThan(retryAfter);
    expect(await ledger("pending")).toMatchObject({ event: current });
    await registry("resume");
    await ledger("alarm");
    await expect.poll(() => ledger("pending")).toMatchObject({ event: null });
    await registry("project", previous);
    expect(await registry("index")).toMatchObject({
      members: [owner.user.id],
      shares: 0,
    });
  });

  test("a delayed pre-deletion event cannot restore a deleted ledger or claim its reused name", async () => {
    const { owner, path, ledger, registry, restart, trip, receipt, bucket } =
      await group();
    const previous = await ledger("current");
    await ledger("hold");
    await registry("reject");
    await owner.json(path, { method: "DELETE" });
    const deleted = await ledger("current");
    expect(deleted).toMatchObject({ tripId: trip.id, trip: null });
    const restored = http(await restart(), owner.headers);
    expect(await restored.json("/api/trips")).toMatchObject({ trips: [] });
    await restored.json(receipt, { status: 404 });
    expect(await ledger("pending")).toMatchObject({ event: deleted });
    await registry("resume");
    await ledger("alarm");
    await expect.poll(() => ledger("pending")).toMatchObject({ event: null });
    const tombstone = await registry("index");
    expect(tombstone).toMatchObject({
      trips: [{ trip_id: trip.id, name: null }],
      members: [],
      shares: 0,
    });
    const replacement = await restored.trip("/api/trips", {
      method: "POST",
      body: { name: trip.name },
      status: 201,
    });
    await registry("project", previous);
    await restored.json(path, { status: 404 });
    expect(await restored.json("/api/trips")).toMatchObject({
      trips: [{ id: replacement.trip.id, expenseCount: 0 }],
    });
    // Do not collect the detached image during the ledger recovery window.
    expect((await (await bucket()).list()).objects).toHaveLength(1);
  });
});
