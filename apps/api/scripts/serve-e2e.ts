// Browser tests use the selected Node database and an injected Visa fixture.
// This command is not an application entry point for deployments.
import { serve } from "@hono/node-server";
import { e2eRate } from "../src/fixture-rate.js";
import { createApp } from "../src/server.js";
import {
  developmentAdminCredentials,
  ensureDevelopmentAdmin,
  ensureDevelopmentFixtures,
} from "../src/server-dev.js";
import { openE2eDatabase } from "./e2e-database.js";

const pool = await openE2eDatabase(process.env.DATABASE_URL);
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
    port: Number(process.env.PORT ?? 18464),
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
