import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterEach, beforeEach, expect, test } from "vitest";

function source(path: string) {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const migration = source("../db/migrations/worker/receipts.sql");
const worker = `
import { DurableObject } from "cloudflare:workers";
import { Buffer } from "node:buffer";
${stripTypeScriptTypes(source("../worker/receipt-storage.ts"))}

export default {
  fetch(request, env) { return env.TRIPS.getByName("test").fetch(request); }
};

export class Trip extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    if (!sql.exec("SELECT name FROM sqlite_schema WHERE name = 'expenses'").toArray().length) {
      sql.exec("CREATE TABLE expenses (id TEXT PRIMARY KEY); INSERT INTO expenses VALUES ('item');");
      sql.exec("CREATE TABLE receipt_attachments (id TEXT PRIMARY KEY, expense_id TEXT UNIQUE REFERENCES expenses(id) ON DELETE CASCADE);");
      sql.exec(${JSON.stringify(migration)});
    }
  }

  async alarm() {
    await new LedgerReceipts(this.ctx.storage, this.env.RECEIPTS).cleanup();
  }

  async fetch(request) {
    const { action, id, fault } = await request.json();
    const storage = this.ctx.storage;
    const sql = storage.sql;
    const bucket = this.env.RECEIPTS;
    const receipts = new LedgerReceipts(storage, {
      get: key => bucket.get(key),
      async put(key, body, options) {
        if (!await storage.getAlarm() || !sql.exec(
          "SELECT id FROM receipt_objects WHERE object_key = ? AND state = 'uploading'", key
        ).one()) throw Error("Missing recovery record");
        if (fault === "collision") await bucket.put(key, "original");
        const result = await bucket.put(key, body, options);
        if (fault === "lost") throw Error("Lost upload response");
        return result;
      },
      async delete(keys) {
        if (fault === "offline") throw Error("R2 unavailable");
        await bucket.delete(keys);
        if (fault === "lost") throw Error("Lost delete response");
      }
    });
    try {
      switch (action) {
        case "stage":
          await receipts.stage(id, Buffer.from(id));
          break;
        case "attach":
        case "cascade":
          storage.transactionSync(() => {
            if (action === "cascade") sql.exec("DELETE FROM expenses");
            else sql.exec("INSERT INTO receipt_attachments VALUES (?, 'item') ON CONFLICT (expense_id) DO UPDATE SET id = excluded.id", id);
            receipts.onCommit();
            if (fault === "rollback") throw Error("Revision failed");
          });
          break;
        case "read": {
          const bytes = await receipts.read(id);
          return Response.json(bytes ? new TextDecoder().decode(bytes) : null);
        }
        case "indexAlarm":
          await storage.setAlarm(Date.now() + 10 * 60_000);
          return Response.json(await storage.getAlarm());
        case "expire":
          sql.exec("UPDATE receipt_objects SET cleanup_at = 1 WHERE cleanup_at IS NOT NULL");
          break;
        case "alarm":
          await storage.deleteAlarm();
          await receipts.cleanup();
          break;
        default: throw Error("Invalid action");
      }
      return Response.json({
        alarm: await storage.getAlarm(),
        due: receipts.nextCleanupAt(),
        count: sql.exec("SELECT count(*) AS n FROM receipt_objects").one().n,
      });
    } catch (error) {
      return new Response(error.message, { status: 500 });
    }
  }
}
`;

let runtime: Miniflare;
beforeEach(() => {
  runtime = new Miniflare(
    convertV4MiniflareOptions({
      name: "receipt-tests",
      host: "127.0.0.1",
      cf: false,
      compatibilityDate: "2026-09-01",
      compatibilityFlags: ["nodejs_compat"],
      modules: true,
      script: worker,
      durableObjects: { TRIPS: { className: "Trip", useSQLite: true } },
      r2Buckets: ["RECEIPTS"],
    }),
  );
});
afterEach(() => runtime.dispose());

async function run(action: string, id = "", fault = "") {
  const response = await runtime.dispatchFetch("http://localhost/", {
    method: "POST",
    body: JSON.stringify({ action, id, fault }),
  });
  if (!response.ok) throw Error(await response.text());
  return response.json();
}

async function stored() {
  const bucket = await runtime.getR2Bucket("RECEIPTS");
  const list = await bucket.list();
  return Promise.all(
    list.objects.map(async ({ key }) => (await bucket.get(key))?.text()),
  );
}

test("a lost upload response cannot replace a receipt and leaves a recoverable key", async () => {
  const index = await run("indexAlarm");
  expect(await run("stage", "original")).toMatchObject({ alarm: index });
  expect(await run("attach", "original")).toMatchObject({ due: null });
  await expect(run("stage", "other", "lost")).rejects.toThrow(
    "Lost upload response",
  );
  await runtime.unsafeEvictDurableObject("receipt-tests", "Trip", {
    name: "test",
  });
  await expect(run("attach", "other")).rejects.toThrow(
    "Receipt upload not staged",
  );
  expect(await run("read", "other")).toBeNull();
  expect(await run("read", "original")).toBe("original");
  expect(await stored()).toEqual(["original", "other"]);
  await run("expire");
  expect(await run("alarm")).toMatchObject({ count: 1, due: null });
  expect(await stored()).toEqual(["original"]);
});

test("replacement, rollback and cascade retain detached objects privately for recovery", async () => {
  await run("stage", "first");
  await run("attach", "first");
  await run("stage", "second");
  await expect(run("attach", "second", "rollback")).rejects.toThrow(
    "Revision failed",
  );
  expect(await run("read", "first")).toBe("first");
  expect(await run("read", "second")).toBeNull();
  expect(await run("attach", "second")).toMatchObject({ count: 2 });
  expect(await run("read", "first")).toBeNull();
  expect(await run("read", "second")).toBe("second");
  expect(await run("cascade")).toMatchObject({ count: 2 });
  expect(await run("read", "second")).toBeNull();
  const recovery = Date.now() + 30 * 24 * 60 * 60 * 1000;
  const status = await run("alarm");
  if (!status || typeof status !== "object" || !("alarm" in status))
    throw Error("Missing alarm");
  expect(status.alarm).toBeGreaterThan(recovery);
  expect(status).toMatchObject({ count: 2, due: status.alarm });
  expect(await stored()).toEqual(["first", "second"]);
  await run("expire");
  expect(await run("alarm")).toMatchObject({ count: 0 });
  expect(await stored()).toEqual([]);
});

test("a late commit cannot publish an object claimed by cleanup; retries are idempotent", async () => {
  await run("stage", "late");
  await run("stage", "winner");
  await run("attach", "winner");
  await run("expire");
  expect(await run("alarm", "", "offline")).toMatchObject({
    count: 2,
    alarm: expect.any(Number),
  });
  await expect(run("attach", "late")).rejects.toThrow(
    "Receipt upload not staged",
  );
  expect(await stored()).toEqual(["late", "winner"]);
  await run("expire");
  expect(await run("alarm", "", "lost")).toMatchObject({
    count: 2,
    alarm: expect.any(Number),
  });
  expect(await stored()).toEqual(["winner"]);
  await run("expire");
  expect(await run("alarm")).toMatchObject({ count: 1 });
  expect(await run("read", "winner")).toBe("winner");
});

test("a failed create-only write never overwrites or collects the existing object", async () => {
  await expect(run("stage", "new", "collision")).rejects.toThrow(
    "Receipt key already exists",
  );
  await run("expire");
  expect(await run("alarm")).toMatchObject({ count: 0 });
  expect(await stored()).toEqual(["original"]);
});

test("cleanup bounds the batch and schedules the rest", async () => {
  for (let i = 0; i < 33; i++) await run("stage", String(i));
  await run("expire");
  expect(await run("alarm")).toMatchObject({
    count: 1,
    alarm: expect.any(Number),
  });
  expect(await run("alarm")).toMatchObject({ count: 0 });
  expect(await stored()).toEqual([]);
});
