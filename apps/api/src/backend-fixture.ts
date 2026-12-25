import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import { onTestFinished, vi } from "vitest";
import { fixtureRate } from "./fixture-rate.js";
import { openNodeDatabase } from "./node-database.js";
import { createApp } from "./server.js";
import {
  closeServer,
  listen,
  testDatabaseUrl,
  withTestApp,
} from "./server-test-utils.js";

export async function backend(): Promise<{ baseUrl: string }> {
  const target =
    process.env.OTTER_TEST_BACKEND ?? (testDatabaseUrl ? "postgres" : "sqlite");
  const appOptions = { exchangeRates: { fetchRate: fixtureRate } };
  vi.stubEnv("PASSKEY_ORIGIN", "http://localhost");
  vi.stubEnv("ENCRYPTION_KEY", undefined);
  vi.stubEnv("PASSWORD_AUTH_TRUST_PROXY", undefined);
  vi.stubEnv("PASSKEY_TRUST_PROXY", undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  if (target === "postgres") return withTestApp({ appOptions });
  const directory = await mkdtemp(join(tmpdir(), "otter-contract-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  if (target === "worker") {
    const { startLocalWorker } = await import("../worker/local.js");
    const worker = await startLocalWorker({
      directory,
      passkeyOrigin: "http://localhost",
    });
    onTestFinished(() => worker.dispose());
    return { baseUrl: (await worker.ready).origin };
  }
  assert.equal(target, "sqlite");
  const db = await openNodeDatabase(`sqlite://${directory}/otter.sqlite`);
  onTestFinished(() => db.end());
  const app = createApp(db, appOptions);
  const server = await listen(createAdaptorServer({ fetch: app.fetch }));
  onTestFinished(() => closeServer(server));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { baseUrl: `http://127.0.0.1:${address.port}` };
}
