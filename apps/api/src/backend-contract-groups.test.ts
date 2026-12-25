import { randomUUID } from "node:crypto";
import type { TripShareLink, TripsResponse } from "@narumitw/otter-contracts";
import { describe, expect, test } from "vitest";
import {
  http,
  issueToken,
  ledger,
  register,
  share,
} from "./backend-contract-helpers.js";
import { api } from "./server-test-utils.js";

describe("group HTTP contract", () => {
  test("names are unique per owner; copies, archives and deletion affect only the selected group", async () => {
    const { baseUrl, owner, trip, path, expense, participant } = await ledger();
    const other = await register(baseUrl, "bob");
    const privateTrip = await other.trip("/api/trips", {
      method: "POST",
      body: { name: trip.name },
      status: 201,
    });
    await other.json(path, { status: 404 });
    await owner.json(`/api/trips/${privateTrip.trip.id}`, { status: 404 });
    await owner.json("/api/trips/missing", { status: 404 });
    await participant("Chris");
    await owner.trip(`${path}/expenses`, {
      method: "POST",
      body: expense,
      status: 201,
    });
    const renamed = await owner.trip(path, {
      method: "PATCH",
      body: { name: "Kyoto" },
    });
    const copies = await Promise.all(
      [1, 2].map(() =>
        owner.trip(`${path}/copy`, { method: "POST", status: 201 }),
      ),
    );
    expect(copies.map(({ trip }) => trip.name).sort()).toEqual([
      "Kyoto (copy 2)",
      "Kyoto (copy)",
    ]);
    for (const { trip: copy } of copies) {
      expect(copy.expenses).toEqual([]);
      expect(copy.participants.map((p) => p.name)).toEqual(
        renamed.trip.participants.map((p) => p.name),
      );
      expect(copy.participants[0].id).not.toBe(trip.participants[0].id);
    }
    await owner.json(`/api/trips/${copies[0].trip.id}`, {
      method: "PATCH",
      body: { name: " kYoTo " },
      status: 409,
    });
    await owner.trip(path, { method: "PATCH", body: { archived: true } });
    await owner.json("/api/trips", {
      method: "POST",
      body: { name: " kyoto " },
      status: 409,
    });
    const listed = await owner.json<TripsResponse>("/api/trips");
    expect(listed.trips.map(({ id }) => id).sort()).toEqual(
      copies.map(({ trip }) => trip.id).sort(),
    );
    expect(listed.archivedTrips).toMatchObject([
      { id: trip.id, name: "Kyoto", participantCount: 2, expenseCount: 1 },
    ]);
    await owner.json(`${path}/participants`, {
      method: "POST",
      body: { name: "Pat" },
      status: 409,
    });
    const restored = await owner.trip(path, {
      method: "PATCH",
      body: { archived: false },
    });
    expect(restored.trip.archivedAt).toBeNull();
    expect(restored.trip.expenses).toEqual(renamed.trip.expenses);
    const link = await share(owner, path, "readonly");
    await owner.json(path, { method: "DELETE" });
    await owner.json(path, { status: 404 });
    await http(baseUrl).json(link.path, { status: 404 });
    const recreated = await owner.trip("/api/trips", {
      method: "POST",
      body: { name: "Kyoto" },
      status: 201,
    });
    await owner.trip("/api/trips", {
      method: "POST",
      body: { name: "Évora" },
      status: 201,
    });
    await owner.json("/api/trips", {
      method: "POST",
      body: { name: " évora " },
      status: 409,
    });
    await owner.json(`/api/trips/${recreated.trip.id}`, {
      method: "PATCH",
      body: { name: " ÉVORA " },
      status: 409,
    });
    expect(recreated.trip.id).not.toBe(trip.id);
    expect(recreated.trip.expenses).toEqual([]);
    expect(await other.json("/api/trips")).toMatchObject({
      trips: [{ id: privateTrip.trip.id }],
      archivedTrips: [],
    });
  });

  test("only an owner browser can recover URLs; revoking a join link preserves existing members", async () => {
    const { baseUrl, owner, trip, path } = await ledger();
    const editor = await register(baseUrl, "bob");
    const bearer = await issueToken(owner);
    const guest = http(baseUrl);
    const links = `${path}/share-links`;
    const invite = await share(owner, path, "signed-in-edit");
    const anon = await share(owner, path, "anyone-edit");
    const read = await share(owner, path, "readonly");
    expect(await guest.json(invite.path)).toEqual({
      mode: "signed-in-edit",
      tripName: trip.name,
    });
    await guest.json(`${invite.path}/join`, { method: "POST", status: 401 });
    expect(
      await editor.json(`${invite.path}/join`, { method: "POST" }),
    ).toEqual({ tripId: trip.id });
    await editor.json(`${invite.path}/join`, { method: "POST" });
    await editor.json(`${path}/copy`, { method: "POST", status: 403 });
    await editor.json(links, { status: 403 });
    await bearer.json(links, { status: 401 });
    await owner.json(links, { headers: anon.guest.headers, status: 401 });
    await owner.json(links, { headers: bearer.headers, status: 401 });
    const recovered = await api<{ shareLinks: TripShareLink[] }>(
      baseUrl,
      links,
      { headers: owner.headers },
    );
    expect(recovered.response.status).toBe(200);
    expect(recovered.response.headers.get("cache-control")).toContain(
      "no-store",
    );
    expect(recovered.data.shareLinks.map((link) => link.url).sort()).toEqual(
      [invite.url, anon.url, read.url].sort(),
    );
    const overview = await owner.trip(path);
    expect(overview.collaborators).toHaveLength(2);
    expect(overview.shareLinks).toHaveLength(3);
    for (const link of overview.shareLinks ?? [])
      expect(link).not.toHaveProperty("url");

    expect(await guest.json(read.path)).toMatchObject({
      readonly: true,
      shareMode: "readonly",
    });
    expect(await guest.json(anon.path)).toMatchObject({
      currentUserRole: "editor",
      shareMode: "anyone-edit",
    });
    await anon.guest.json("/api/trips", { status: 401 });
    await anon.guest.json(path, {
      method: "PATCH",
      body: { name: "Other" },
      status: 403,
    });
    const add = { method: "POST", body: { name: "Pat" } } as const;
    await read.guest.json(`${path}/participants`, { ...add, status: 401 });
    await anon.guest.trip(`${path}/participants`, { ...add, status: 201 });
    for (const link of [invite, anon, read]) {
      await owner.json(`${links}/${link.id}`, { method: "DELETE" });
      await guest.json(link.path, { status: 404 });
    }
    await anon.guest.json(`${path}/participants`, { ...add, status: 401 });
    await owner.json(`${path}/participants`, {
      ...add,
      headers: anon.guest.headers,
      status: 401,
    });
    await editor.json(`${invite.path}/join`, { method: "POST", status: 404 });
    expect((await editor.trip(path)).currentUserRole).toBe("editor");
    const revoked = await owner.json<{ shareLinks: TripShareLink[] }>(links);
    expect(revoked.shareLinks).toHaveLength(3);
    for (const link of revoked.shareLinks) {
      expect(link.revokedAt).toBeTruthy();
      expect(link).not.toHaveProperty("url");
    }
    await owner.json(`${path}/members/${editor.user.id}`, { method: "DELETE" });
    await editor.json(path, { status: 404 });
    expect(await editor.json("/api/trips")).toEqual({
      trips: [],
      archivedTrips: [],
    });
  });

  test("replay requires current access and the original queue user; keys are scoped to user and group", async () => {
    const { baseUrl, owner, path, expense } = await ledger();
    const editor = await register(baseUrl, "bob");
    const link = await share(owner, path, "anyone-edit");
    const key = { "Idempotency-Key": randomUUID() };
    const create = { method: "POST", headers: key, body: expense } as const;
    const expenses = `${path}/expenses`;
    await link.guest.json(expenses, { ...create, status: 403 });
    await editor.json(expenses, { ...create, status: 404 });
    await owner.json(`${path}/members`, {
      method: "POST",
      body: { username: " BOB " },
      status: 201,
    });
    await editor.json(expenses, { ...create, status: 201 });
    await owner.json(expenses, {
      ...create,
      headers: { ...key, "X-Otter-Queue-User": editor.user.id },
      status: 403,
    });
    await owner.json(expenses, { ...create, status: 201 });
    expect((await owner.trip(path)).trip.expenses).toHaveLength(2);
    const copy = await owner.trip(`${path}/copy`, {
      method: "POST",
      status: 201,
    });
    const payer = copy.trip.participants[0].id;
    await owner.json(`/api/trips/${copy.trip.id}/expenses`, {
      ...create,
      body: { ...expense, paidById: payer, participantIds: [payer] },
      status: 201,
    });
    await owner.json(path, { method: "PATCH", body: { archived: true } });
    await editor.json(expenses, { ...create, status: 409 });
    await owner.json(path, { method: "PATCH", body: { archived: false } });
    await owner.json(`${path}/members/${editor.user.id}`, { method: "DELETE" });
    await editor.json(expenses, { ...create, status: 404 });
    await editor.json(`${path}/expense-history`, { status: 404 });
  });
});
