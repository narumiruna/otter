import type { TripBackupV3 } from "@narumitw/otter-core/backup";
import { expect, test } from "vitest";
import { ledger } from "./backend-contract-helpers.js";

test("settings and legacy restores round decimal rate ties before conversion", async () => {
  const { owner, path, expense, participant } = await ledger();
  const bob = await participant("Bob");
  const exchangeRates = {
    JPY: 1.000000005,
    EUR: 1.0000000049999997,
    USD: 1.5e-8,
  };
  await owner.trip(path, { method: "PATCH", body: { exchangeRates } });
  const posted = await owner.trip(`${path}/expenses`, {
    method: "POST",
    status: 201,
    body: {
      ...expense,
      amount: "100000000",
      currency: "JPY",
      participantIds: [bob],
    },
  });
  const backup = await owner.json<TripBackupV3>(`${path}/backup`);
  const restored = await owner.trip("/api/trips/restore", {
    method: "POST",
    status: 201,
    body: {
      ...backup,
      version: 1,
      trip: {
        ...backup.trip,
        exchangeRates,
        expenses: backup.trip.expenses.map(
          ({ exchangeRate: _rate, ...row }) => row,
        ),
      },
    },
  });
  for (const payload of [posted, restored]) {
    expect(payload.trip.exchangeRates).toMatchObject({
      JPY: 1.00000001,
      EUR: 1,
      USD: 2e-8,
    });
    expect(payload.trip.expenses[0].exchangeRate?.rateToBase).toBe(1.00000001);
    expect(payload.settlements).toMatchObject([
      { amountMinor: 100000001, currency: "TWD" },
    ]);
  }
});

test("restore rejects invalid creation times and orders expenses and payments by UTC", async () => {
  const { owner, path, expense, participant, trip } = await ledger();
  const bob = await participant("Bob");
  await owner.trip(`${path}/expenses`, {
    method: "POST",
    status: 201,
    body: { ...expense, participantIds: [bob] },
  });
  await owner.trip(`${path}/settlement-payments`, {
    method: "POST",
    status: 201,
    body: {
      fromId: bob,
      toId: expense.paidById,
      amount: "10",
      currency: "TWD",
      paidAt: expense.expenseDate,
    },
  });
  const backup = await owner.json<TripBackupV3>(`${path}/backup`);
  const charge = backup.trip.expenses[0];
  const payment = backup.trip.settlementPayments?.[0];
  if (!payment) throw new Error("Missing payment");
  for (const row of [charge, payment]) {
    const original = row.createdAt;
    for (const invalid of ["not a timestamp", "2026-02-30T12:00:00Z"]) {
      row.createdAt = invalid;
      await owner.json("/api/trips/restore", {
        method: "POST",
        status: 400,
        body: backup,
      });
    }
    row.createdAt = original;
  }
  expect(await owner.json("/api/trips")).toMatchObject({
    trips: [{ id: trip.id }],
  });

  const times = ["2026-06-24T03:00:00Z", "2026-06-24T09:00:00.123+08:00"];
  backup.trip.expenses = times.map((createdAt, i) => ({
    ...charge,
    id: `e${i}`,
    createdAt,
  }));
  backup.trip.settlementPayments = times.map((createdAt, i) => ({
    ...payment,
    id: `p${i}`,
    createdAt,
  }));
  const restored = await owner.trip("/api/trips/restore", {
    method: "POST",
    status: 201,
    body: backup,
  });
  expect(restored.trip.name).toBe("Taipei (restored)");
  const expected = ["2026-06-24T01:00:00.123Z", "2026-06-24T03:00:00.000Z"];
  expect(restored.trip.expenses.map((row) => row.createdAt)).toEqual(expected);
  expect(restored.trip.settlementPayments?.map((row) => row.createdAt)).toEqual(
    expected,
  );
});
