// Only the local Playwright server bundles the development account and trips.

import { e2eRate } from "../src/fixture-rate.js";
import {
  developmentTripIds,
  ensureDevelopmentAdmin,
  ensureDevelopmentFixtures,
} from "../src/server-dev.js";
import type { Env } from "./bindings.js";
import { TripLedger as Ledger } from "./ledger.js";
import { options } from "./options.js";
import { AccountRegistry as Registry } from "./registry.js";
import { database } from "./storage.js";
import type { Projection } from "./trip-index.js";

export { default } from "./index.js";

const admin = { name: "Admin", username: "admin", password: "admin1234" };
options.devLoginCredentials = admin;
options.exchangeRates = { fetchRate: e2eRate };

export class AccountRegistry extends Registry {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      if (ctx.storage.kv.get("fixtures")) return;
      const id = await ensureDevelopmentAdmin(this.db, admin);
      for (const tripId of developmentTripIds) {
        const result = await env.TRIPS.getByName(tripId).fetch(
          "https://fixture",
          { method: "POST", body: JSON.stringify({ id, tripId }) },
        );
        this.project(await result.json<Projection>());
      }
      ctx.storage.kv.put("fixtures", true);
    });
  }
}

export class TripLedger extends Ledger {
  async fetch(request: Request) {
    const { id, tripId } = await request.json<{ id: string; tripId: string }>();
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO users(id,name,username) VALUES (?, 'Admin','admin')",
      id,
    );
    const pool = database(this.ctx.storage, {}, async () =>
      this.outbox.record(tripId),
    );
    await ensureDevelopmentFixtures(pool, id, tripId);
    return Response.json(this.outbox.current());
  }
}
