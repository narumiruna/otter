import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  parseExpenseHistoryPage,
  parseVersionedTripPayload,
  type TripPayload,
} from "@narumitw/otter-contracts";
import type { TripBackupV3 } from "@narumitw/otter-core/backup";
import { describe, expect, test } from "vitest";
import { ledger } from "./backend-contract-helpers.js";
import { api } from "./server-test-utils.js";

function checkDebt(
  payload: TripPayload,
  creditor: string,
  debtor: string,
  amountMinor: number,
  currency = "TWD",
) {
  expect(payload.balances).toMatchObject([
    { participantId: creditor, amountMinor, currency },
    { participantId: debtor, amountMinor: -amountMinor, currency },
  ]);
  expect(payload.settlements).toMatchObject([
    { fromId: debtor, toId: creditor, amountMinor, currency },
  ]);
}

describe("ledger HTTP contract", () => {
  test("all four split modes preserve order, remainders and exact minor units", async () => {
    const { owner, path, expense, participant } = await ledger();
    const alice = expense.paidById;
    const bob = await participant("Bob");
    const participantIds = [bob, alice];
    const expenses = `${path}/expenses`;
    await owner.json(expenses, {
      method: "POST",
      status: 400,
      body: {
        ...expense,
        participantIds,
        splitMode: "amount",
        splitValues: { [alice]: "70", [bob]: "20" },
      },
    });
    for (const [splitMode, amount, weights, shares] of [
      ["equal", "101", null, null],
      ["amount", "100", ["30", "70"], [30, 70]],
      ["ratio", "101", ["2", "1"], [68, 33]],
      ["shares", "100", ["3", "1"], [75, 25]],
    ] as const) {
      const splitValues = weights
        ? { [bob]: weights[0], [alice]: weights[1] }
        : undefined;
      const posted = await owner.trip(expenses, {
        method: "POST",
        status: 201,
        body: {
          ...expense,
          description: splitMode,
          amount,
          participantIds,
          splitMode,
          splitValues,
        },
      });
      const row = posted.trip.expenses.find((e) => e.description === splitMode);
      expect(row?.participantIds).toEqual(participantIds);
      expect(row?.participantShares).toEqual(
        shares?.map((shareMinor, index) => ({
          participantId: participantIds[index],
          shareMinor,
        })),
      );
    }
    const reloaded = await owner.trip(path);
    expect(reloaded.trip.expenses).toHaveLength(4);
    // Equal splits give the remainder to Alice (group order), not Bob (input order).
    checkDebt(reloaded, alice, bob, 50 + 30 + 68 + 75);
  });

  test("representatives redirect debt; merging duplicates rewrites shares, payments and history", async () => {
    const { owner, path, expense, participant } = await ledger();
    const alice = expense.paidById;
    const bob = await participant("Bob");
    const duplicate = await participant("Bobby");
    const people = `${path}/participants`;
    await owner.trip(`${path}/expenses`, {
      method: "POST",
      status: 201,
      body: {
        ...expense,
        participantIds: [alice, bob, duplicate],
        splitMode: "amount",
        splitValues: { [alice]: "30", [bob]: "30", [duplicate]: "40" },
      },
    });
    const assigned = await owner.trip(`${people}/${duplicate}`, {
      method: "PATCH",
      body: { settledById: bob },
    });
    expect(assigned.balances).toMatchObject([
      { participantId: alice, amountMinor: 70 },
      { participantId: bob, amountMinor: -70 },
      { participantId: duplicate, amountMinor: 0 },
    ]);
    expect(assigned.settlements).toMatchObject([
      { fromId: bob, toId: alice, amountMinor: 70 },
    ]);
    await owner.json(`${people}/${bob}`, {
      method: "PATCH",
      body: { settledById: duplicate },
      status: 400,
    });
    await owner.trip(`${people}/${duplicate}`, {
      method: "PATCH",
      body: { settledById: null },
    });
    await owner.trip(`${path}/settlement-payments`, {
      method: "POST",
      status: 201,
      body: {
        amount: "10",
        currency: "TWD",
        fromId: duplicate,
        toId: alice,
        paidAt: "2026-06-25",
      },
    });
    const merged = await owner.trip(`${people}/${duplicate}/merge`, {
      method: "POST",
      body: { targetParticipantId: bob },
    });
    expect(merged.trip.expenses).toMatchObject([
      {
        version: 2,
        participantIds: [alice, bob],
        participantShares: [
          { participantId: alice, shareMinor: 30 },
          { participantId: bob, shareMinor: 70 },
        ],
      },
    ]);
    expect(merged.trip.settlementPayments).toMatchObject([
      { fromId: bob, toId: alice, amountMinor: 10 },
    ]);
    checkDebt(merged, alice, bob, 60);
    const history = parseExpenseHistoryPage(
      await owner.json(`${path}/expense-history`),
    );
    expect(history.revisions[0]).toMatchObject({
      source: "participant_merge",
      previousSnapshot: {
        expense: { participantIds: [alice, bob, duplicate] },
      },
    });
  });

  test("a failed Visa quote never replaces history or claims an operation; rebase uses a dated bridge", async () => {
    const { owner, path, expense, participant } = await ledger();
    const alice = expense.paidById;
    const bob = await participant("Bob");
    const expenses = `${path}/expenses`;
    const input = {
      ...expense,
      currency: "USD",
      amount: "2.50",
      participantIds: [bob],
    };
    const first = await owner.trip(expenses, {
      method: "POST",
      status: 201,
      body: input,
    });
    const [original] = first.trip.expenses;
    expect(original).toMatchObject({
      amountMinor: 250,
      currency: "USD",
      version: 1,
      exchangeRate: {
        source: "visa",
        provider: "VISA",
        date: expense.expenseDate,
        rateToBase: 32,
        baseCurrency: "TWD",
      },
    });
    checkDebt(first, alice, bob, 80);
    const unavailable = "2026-06-30";
    await owner.json(`${expenses}/${original.id}`, {
      method: "PATCH",
      headers: { "If-Match": '"1"' },
      body: { expenseDate: unavailable },
      status: 502,
    });
    const retry = {
      method: "POST",
      headers: { "Idempotency-Key": randomUUID() },
      body: {
        ...input,
        description: "Train",
        amount: "1",
        expenseDate: unavailable,
      },
    } as const;
    await owner.json(expenses, { ...retry, status: 502 });
    expect((await owner.trip(path)).trip.expenses).toEqual([original]);
    expect(
      parseExpenseHistoryPage(await owner.json(`${path}/expense-history`))
        .revisions,
    ).toHaveLength(1);
    await owner.trip(path, {
      method: "PATCH",
      body: { exchangeRates: { USD: 30 } },
    });
    const retried = await owner.trip(expenses, { ...retry, status: 201 });
    expect(retried.trip.expenses.find((e) => e.id === original.id)).toEqual(
      original,
    );
    expect(
      retried.trip.expenses.find((e) => e.description === "Train")
        ?.exchangeRate,
    ).toMatchObject({ source: "custom", rateToBase: 30 });
    checkDebt(retried, alice, bob, 110);
    const payments = `${path}/settlement-payments`;
    const paid = await owner.trip(payments, {
      method: "POST",
      status: 201,
      body: {
        amount: "40",
        fromId: bob,
        toId: alice,
        paidAt: "2026-06-25",
        currency: "TWD",
      },
    });
    checkDebt(paid, alice, bob, 70);
    const payment = paid.trip.settlementPayments?.[0];
    assert.ok(payment);
    checkDebt(
      await owner.trip(`${payments}/${payment.id}`, { method: "DELETE" }),
      alice,
      bob,
      110,
    );
    await owner.trip(`${path}/visa-settlement`, {
      method: "PATCH",
      body: { enabled: false },
    });
    // Both bridges need quotes. The second date is still unavailable.
    await owner.json(path, {
      method: "PATCH",
      body: { baseCurrency: "EUR" },
      status: 502,
    });
    const unchanged = await owner.trip(path);
    expect(unchanged.trip.baseCurrency).toBe("TWD");
    expect(unchanged.trip.expenses).toEqual(retried.trip.expenses);
    const train = unchanged.trip.expenses.find(
      (e) => e.description === "Train",
    );
    assert.ok(train);
    await owner.json(`${expenses}/${train.id}`, {
      method: "DELETE",
      headers: { "If-Match": '"1"' },
    });
    const rebased = await owner.trip(path, {
      method: "PATCH",
      body: { baseCurrency: "EUR" },
    });
    const [converted] = rebased.trip.expenses;
    expect(converted.exchangeRate).toEqual(original.exchangeRate);
    expect(converted.exchangeRateBridge).toMatchObject({
      source: "visa",
      sourceCurrency: "TWD",
      baseCurrency: "EUR",
      date: expense.expenseDate,
    });
    checkDebt(rebased, alice, bob, 229, "EUR");
    const separate = await owner.trip(`${path}/visa-settlement`, {
      method: "PATCH",
      body: { enabled: true, currency: "JPY" },
    });
    expect(separate.trip.expenses[0].visaExchangeRate).toMatchObject({
      sourceCurrency: "USD",
      targetCurrency: "JPY",
      date: expense.expenseDate,
    });
    checkDebt(separate, alice, bob, 364, "JPY");
    checkDebt(await owner.trip(path), alice, bob, 364, "JPY");
  });

  test("CSV imports are all-or-nothing; JSON copies remap participants and accept up to 10 MiB", async () => {
    const { baseUrl, owner, path, expense, participant } = await ledger();
    const alice = expense.paidById;
    const bob = await participant("Bob");
    const csv = (lastRow: string) =>
      [
        "date,description,amount,currency,paid_by,split_participants",
        '2026-06-25,"Lunch, set",25,TWD,alice,"alice=15; Bob=10"',
        lastRow,
      ].join("\n");
    const importPath = `${path}/expenses/import`;
    await owner.json(importPath, {
      method: "POST",
      status: 400,
      body: { csv: csv("2026-06-26,Coffee,1,USD,alice,Missing") },
    });
    await owner.json(importPath, {
      method: "POST",
      status: 502,
      body: { csv: csv("2026-06-30,Coffee,1,USD,alice,Bob") },
    });
    expect((await owner.trip(path)).trip.expenses).toEqual([]);
    expect(
      parseExpenseHistoryPage(await owner.json(`${path}/expense-history`))
        .revisions,
    ).toEqual([]);
    const imported = await owner.trip(importPath, {
      method: "POST",
      status: 201,
      body: { csv: csv("2026-06-26,Coffee,1,USD,alice,Bob") },
    });
    expect(imported.trip.expenses).toHaveLength(2);
    checkDebt(imported, alice, bob, 42);
    const backup = await owner.json<TripBackupV3>(`${path}/backup`);
    expect(backup.version).toBe(3);
    expect(backup.trip).not.toHaveProperty("ownerId");
    const json = JSON.stringify(backup);
    const padded =
      json + " ".repeat(10 * 1024 * 1024 - Buffer.byteLength(json));
    const restore = (body: string) =>
      api(baseUrl, "/api/trips/restore", {
        method: "POST",
        body,
        headers: owner.headers,
      });
    expect((await restore(`${padded} `)).response.status).toBe(413);
    const restored = await restore(padded);
    expect(restored.response.status).toBe(201);
    const copy = parseVersionedTripPayload(restored.data);
    expect(copy.trip.name).toBe("Taipei (restored)");
    const [newAlice, newBob] = copy.trip.participants;
    expect(newAlice.id).not.toBe(alice);
    expect(newBob.id).not.toBe(bob);
    checkDebt(copy, newAlice.id, newBob.id, 42);
    expect(
      copy.trip.expenses.find((e) => e.description === "Lunch, set")
        ?.participantShares,
    ).toEqual([
      { participantId: newAlice.id, shareMinor: 15 },
      { participantId: newBob.id, shareMinor: 10 },
    ]);
    const legacy = await owner.trip("/api/trips/restore", {
      method: "POST",
      status: 201,
      body: {
        ...backup,
        version: 1,
        trip: {
          ...backup.trip,
          exchangeRates: { USD: 31.123456789 },
          expenses: backup.trip.expenses.map(
            ({ exchangeRate: _rate, ...row }) => row,
          ),
        },
      },
    });
    expect(
      legacy.trip.expenses.find((e) => e.currency === "USD")?.exchangeRate,
    ).toMatchObject({ source: "legacy", rateToBase: 31.12345679 });
    checkDebt(
      legacy,
      legacy.trip.participants[0].id,
      legacy.trip.participants[1].id,
      41,
    );
  });
});
