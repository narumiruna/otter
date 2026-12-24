import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  type CreateExpenseResponse,
  parseExpenseHistoryPage,
  parseVersionedTripPayload,
} from "@narumitw/otter-contracts";
import { describe, expect, test } from "vitest";
import { http, ledger, register, share } from "./backend-contract-helpers.js";
import { api } from "./server-test-utils.js";

describe("offline expense HTTP contract", () => {
  test("20 simultaneous deliveries create one expense and revision; failed attempts do not claim keys", async () => {
    const { baseUrl, owner, path, expense } = await ledger();
    const expenses = `${path}/expenses`;
    const key = {
      "Idempotency-Key": randomUUID(),
      "X-Otter-Queue-User": owner.user.id,
    };
    await owner.json(expenses, {
      method: "POST",
      body: expense,
      headers: { "Idempotency-Key": "invalid" },
      status: 400,
    });
    await owner.json(expenses, {
      method: "POST",
      body: { ...expense, participantIds: ["missing"] },
      headers: key,
      status: 400,
    });
    expect((await owner.trip(path)).trip.expenses).toEqual([]);
    const post = () =>
      api<CreateExpenseResponse>(baseUrl, expenses, {
        method: "POST",
        body: JSON.stringify(expense),
        headers: { ...owner.headers, ...key },
      });
    const deliveries = await Promise.all(Array.from({ length: 20 }, post));
    expect(deliveries.map(({ response }) => response.status).sort()).toEqual([
      ...Array(19).fill(200),
      201,
    ]);
    const [created] = (await owner.trip(path)).trip.expenses;
    for (const { data } of deliveries) {
      expect(data.createdExpenseId).toBe(created.id);
      expect(data.trip.expenses).toEqual([created]);
    }
    const history = parseExpenseHistoryPage(
      await owner.json(`${path}/expense-history`),
    );
    expect(history.revisions).toMatchObject([
      { expenseId: created.id, version: 1, action: "created" },
    ]);
    const conflict = { ...expense, amount: "101" };
    await owner.json(expenses, {
      method: "POST",
      body: conflict,
      headers: key,
      status: 409,
    });
    // A request without a key is a separate creation, even with the same body.
    const fresh = await owner.json<CreateExpenseResponse>(expenses, {
      method: "POST",
      body: expense,
      status: 201,
    });
    expect(fresh.createdExpenseId).not.toBe(created.id);
    expect(fresh.trip.expenses).toHaveLength(2);
    await owner.json(`${expenses}/${created.id}`, {
      method: "DELETE",
      headers: { "If-Match": '"1"' },
    });
    const replay = await post();
    expect(replay.response.status).toBe(200);
    expect(replay.data.createdExpenseId).toBe(created.id);
    expect(replay.data.trip.expenses).toMatchObject([
      { id: fresh.createdExpenseId },
    ]);
  });

  test("the oldest operation still replays after 129 more operations", async () => {
    const { owner, path, expense } = await ledger();
    const submit = (key: string, status: number) =>
      owner.json<CreateExpenseResponse>(`${path}/expenses`, {
        method: "POST",
        headers: { "Idempotency-Key": key },
        body: expense,
        status,
      });
    const oldest = randomUUID();
    const first = await submit(oldest, 201);
    for (let i = 0; i < 129; i++) await submit(randomUUID(), 201);
    const replay = await submit(oldest, 200);
    expect(replay.createdExpenseId).toBe(first.createdExpenseId);
    expect(replay.trip.expenses).toHaveLength(130);
  }, 90_000);
});

test("same-version edits have one winner and a paginated history; restore also works after deletion", async () => {
  const { baseUrl, owner, path, expense } = await ledger();
  const original = await owner.trip(`${path}/expenses`, {
    method: "POST",
    body: expense,
    status: 201,
  });
  const [created] = original.trip.expenses;
  const url = `${path}/expenses/${created.id}`;
  const history = async (query = "") =>
    parseExpenseHistoryPage(
      await owner.json(
        `${path}/expense-history?expenseId=${created.id}${query}`,
      ),
    );
  const patch = { method: "PATCH", body: { amount: "100" } } as const;
  expect(await owner.json(url, { ...patch, status: 428 })).toMatchObject({
    code: "EXPENSE_VERSION_REQUIRED",
  });
  expect(
    await owner.json(url, {
      ...patch,
      headers: { "If-Match": "*" },
      status: 400,
    }),
  ).toMatchObject({ code: "EXPENSE_VERSION_INVALID" });
  const noOp = await owner.trip(url, {
    ...patch,
    headers: { "If-Match": '"1"' },
  });
  expect(noOp.trip.expenses).toEqual([created]);
  const edits = await Promise.all(
    ["125", "175"].map((amount) =>
      api(baseUrl, url, {
        method: "PATCH",
        body: JSON.stringify({ amount }),
        headers: { ...owner.headers, "If-Match": '"1"' },
      }),
    ),
  );
  expect(edits.map(({ response }) => response.status).sort()).toEqual([
    200, 412,
  ]);
  expect(
    edits.find(({ response }) => response.status === 412)?.data,
  ).toMatchObject({ code: "EXPENSE_VERSION_CONFLICT" });
  const winner = parseVersionedTripPayload(
    edits.find(({ response }) => response.ok)?.data,
  ).trip.expenses[0];
  expect([125, 175]).toContain(winner.amountMinor);
  expect(winner.version).toBe(2);
  expect((await owner.trip(path)).trip.expenses).toEqual([winner]);
  const page = await history("&limit=1");
  expect(page.latestRevision).toEqual({ action: "updated", version: 2 });
  expect(page.revisions).toMatchObject([
    {
      version: 2,
      changedFields: ["amountMinor"],
      actor: { id: owner.user.id },
      previousSnapshot: { expense: { amountMinor: 100 } },
      snapshot: { expense: { amountMinor: winner.amountMinor } },
    },
  ]);
  assert.ok(page.nextCursor);
  const rest = await history(`&cursor=${page.nextCursor}`);
  expect(rest.nextCursor).toBeNull();
  expect(rest.revisions).toMatchObject([{ version: 1, action: "created" }]);
  const restore = {
    method: "POST",
    body: { revisionId: rest.revisions[0].id },
  } as const;
  const deleted = await owner.trip(url, {
    method: "DELETE",
    headers: { "If-Match": '"2"' },
  });
  expect(deleted.trip.expenses).toEqual([]);
  expect((await history()).latestRevision).toEqual({
    action: "deleted",
    version: 3,
  });
  await owner.json(`${url}/restore`, {
    ...restore,
    headers: { "If-Match": '"2"' },
    status: 412,
  });
  const restored = await owner.trip(`${url}/restore`, {
    ...restore,
    headers: { "If-Match": '"3"' },
  });
  expect(restored.trip.expenses).toEqual([{ ...created, version: 4 }]);
  await owner.trip(`${url}/restore`, {
    ...restore,
    headers: { "If-Match": '"4"' },
  });
  const final = await history();
  expect(final.revisions).toHaveLength(4);
  expect(final.latestRevision).toEqual({ action: "restored", version: 4 });
});

test("receipt uploads preserve the expense ID and bytes, check versions, and deny readonly access", async () => {
  const { baseUrl, owner, path, expense } = await ledger();
  const outsider = await register(baseUrl, "bob");
  const created = await owner.json<CreateExpenseResponse>(`${path}/expenses`, {
    method: "POST",
    body: expense,
    status: 201,
  });
  const id = created.createdExpenseId;
  const receipt = `${path}/expenses/${id}/receipt`;
  const url = baseUrl + receipt;
  const upload = (
    type: string,
    body: Uint8Array<ArrayBuffer>,
    version: number,
  ) =>
    api(baseUrl, receipt, {
      method: "PUT",
      headers: {
        ...owner.headers,
        "Content-Type": type,
        "If-Match": `"${version}"`,
      },
      body,
    });
  const maxSize = 5 * 1024 * 1024;
  const png = new Uint8Array(maxSize).fill(0x81);
  png.set([0, 255, 1]);
  expect(
    (await upload("image/gif", png.subarray(0, 3), 1)).response.status,
  ).toBe(415);
  expect(
    (await upload("image/png", new Uint8Array(maxSize + 1), 1)).response.status,
  ).toBe(413);
  const images = [
    ["image/png", png],
    ["image/jpeg", new Uint8Array([1, 2, 3])],
    ["image/webp", new Uint8Array([0, 127, 255])],
  ] as const;
  for (const [index, [type, bytes]] of images.entries()) {
    const saved = await upload(type, bytes, index + 1);
    expect(saved.response.status).toBe(201);
    const { trip } = parseVersionedTripPayload(saved.data);
    expect(trip.expenses).toMatchObject([
      {
        id,
        version: index + 2,
        receiptId: expect.any(String),
        receiptUrl: expect.stringContaining(receipt),
      },
    ]);
    const stale = await upload(type, new Uint8Array([42]), index + 1);
    expect(stale.response.status).toBe(412);
    const downloaded = await fetch(url, { headers: owner.headers });
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get("content-type")).toContain(type);
    assert.ok(Buffer.from(await downloaded.arrayBuffer()).equals(bytes));
  }
  const contested = await Promise.all(
    [4, 5].map(async (byte) => {
      const { response } = await upload(
        "image/jpeg",
        new Uint8Array([byte]),
        4,
      );
      return { byte, status: response.status };
    }),
  );
  expect(contested.map(({ status }) => status).sort()).toEqual([201, 412]);
  const winner = contested.find(({ status }) => status === 201);
  assert.ok(winner);
  const latest = await fetch(url, { headers: owner.headers });
  expect(latest.status).toBe(200);
  expect(new Uint8Array(await latest.arrayBuffer())).toEqual(
    new Uint8Array([winner.byte]),
  );
  await outsider.json(receipt, { status: 404 });
  const link = await share(owner, path, "readonly");
  const publicTrip = await http(baseUrl).json(link.path);
  expect(JSON.stringify(publicTrip)).not.toMatch(
    /receiptId|receiptUrl|ownerId|settlementPayments/,
  );
  await link.guest.json(receipt, { status: 401 });
  const removed = await owner.trip(receipt, {
    method: "DELETE",
    headers: { "If-Match": '"5"' },
  });
  expect(removed.trip.expenses).toMatchObject([{ id, version: 6 }]);
  expect(removed.trip.expenses[0].receiptId).toBeUndefined();
  await owner.json(receipt, { status: 404 });
  const history = parseExpenseHistoryPage(
    await owner.json(`${path}/expense-history`),
  );
  expect(
    history.revisions.filter(({ source }) => source === "receipt"),
  ).toHaveLength(5);
});
