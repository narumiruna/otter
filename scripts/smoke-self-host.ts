// Run against a disposable production server. Optional Docker arguments restart
// or replace the container between writing the ledger and reading it back.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { parseTripPayload } from "@narumitw/otter-contracts";

const origin = `http://127.0.0.1:${process.env.PORT ?? "17463"}`;

async function waitForServer() {
  for (let attempt = 0; attempt < 30; attempt++) {
    const config = await fetch(`${origin}/api/config`, {
      signal: AbortSignal.timeout(2000),
    }).catch(() => undefined);
    if (config?.ok) {
      assert.deepEqual(await config.json(), {
        devLoginCredentials: null,
        publicRegistrationEnabled: true,
      });
      const page = await fetch(origin);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /<div id="app">/);
      return;
    }
    await setTimeout(1000);
  }
  throw new Error("Production server did not start");
}

async function post(path: string, body: object, cookie?: string) {
  const response = await fetch(origin + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie && { cookie }) },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 201, `POST ${path}`);
  return response;
}

await waitForServer();
const registration = await post("/api/auth/register", {
  username: `smoke-${randomUUID().slice(0, 8)}`,
  password: randomUUID(),
});
const cookie = registration.headers.get("set-cookie")?.split(";")[0];
assert.ok(cookie);
const created = await post(
  "/api/trips",
  { name: "Smoke", baseCurrency: "JPY" },
  cookie,
);
const { trip } = parseTripPayload(await created.json());
const path = `/api/trips/${trip.id}`;
const owner = trip.participants[0].id;
const added = await post(
  `${path}/expenses`,
  {
    description: "Dinner",
    amount: "1200",
    currency: "JPY",
    paidById: owner,
    participantIds: [owner],
    expenseDate: "2026-07-05",
  },
  cookie,
);
const [expense] = parseTripPayload(await added.json()).trip.expenses;
const receipt = `${origin}${path}/expenses/${expense.id}/receipt`;
const data = randomBytes(5 * 1024 * 1024);
const uploaded = await fetch(receipt, {
  method: "PUT",
  headers: {
    cookie,
    "Content-Type": "image/png",
    "If-Match": `"${expense.version}"`,
  },
  body: data,
});
assert.equal(uploaded.status, 201);
const saved = parseTripPayload(await uploaded.json()).trip;
assert.ok(saved.expenses[0].receiptId);
assert.equal(saved.expenses[0].amountMinor, 1200);

const dockerArgs = process.argv.slice(2);
if (dockerArgs.length) {
  execFileSync("docker", dockerArgs, { stdio: "inherit" });
  await waitForServer();
}

const result = await fetch(origin + path, { headers: { cookie } });
assert.equal(result.status, 200);
assert.deepEqual(parseTripPayload(await result.json()).trip, saved);
const downloaded = await fetch(receipt, { headers: { cookie } });
assert.equal(downloaded.status, 200);
assert.equal(downloaded.headers.get("content-type"), "image/png");
assert.ok(data.equals(new Uint8Array(await downloaded.arrayBuffer())));
console.log(
  "Verified production SPA, session, trip, expense and 5 MiB receipt",
);
