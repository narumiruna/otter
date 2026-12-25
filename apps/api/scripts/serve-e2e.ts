// Browser tests use the selected Node database and an injected Visa fixture.
// This command is not an application entry point for deployments.
import { serve } from "@hono/node-server";
import { e2eRate } from "../src/fixture-rate.js";
import { openNodeDatabase } from "../src/node-database.js";
import { createApp } from "../src/server.js";
import {
  developmentAdminCredentials,
  ensureDevelopmentAdmin,
  ensureDevelopmentFixtures,
} from "../src/server-dev.js";
import { runMigrations } from "./migrate.js";

const pool = await openNodeDatabase();
if (!pool.dialect) await runMigrations(pool);
const credentials = developmentAdminCredentials(process.env);
if (credentials)
  await ensureDevelopmentFixtures(
    pool,
    await ensureDevelopmentAdmin(pool, credentials),
  );
const app = createApp(pool, {
  devLoginCredentials: credentials,
  exchangeRates: {
    fetchRate: e2eRate,
  },
});
const server = serve(
  {
    fetch: app.fetch,
    hostname: "127.0.0.1",
    port: Number(process.env.PORT ?? 17464),
  },
  () =>
    console.log("E2E API ready; Visa fixtures only, no external rate requests"),
);
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  server.close(() => {
    void pool.end();
  });
  if ("closeIdleConnections" in server) server.closeIdleConnections();
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
