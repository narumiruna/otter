// Only Miniflare tests import this entry. Send fault commands directly to a
// local Durable Object stub, not through the application's HTTP routes.
import schema from "../db/migrations/sqlite/001_schema.sql";
import type { LedgerRequest } from "./bindings.js";
import { TripLedger as Ledger } from "./ledger.js";
import { AccountRegistry as Registry } from "./registry.js";
import { migrate } from "./storage.js";
import type { Projection } from "./trip-index.js";

export { default } from "./test-entry.js";

async function restoreV1(
  storage: DurableObjectStorage,
  role: "registry" | "ledger",
) {
  await storage.deleteAll();
  storage.transactionSync(() => {
    storage.sql.exec(schema);
    storage.sql.exec(
      "INSERT INTO users(id, name, username) VALUES ('old', 'Alice', 'alice')",
    );
    storage.kv.put(`schema:${role}`, 1);
  });
}

function schemaState(
  storage: DurableObjectStorage,
  role: "registry" | "ledger",
) {
  const user = storage.sql.exec("SELECT * FROM users WHERE id = 'old'").one();
  return Response.json({
    version: storage.kv.get(`schema:${role}`),
    user: user.username,
    userRole: user.role,
    objects: storage.sql
      .exec(`SELECT name FROM sqlite_schema WHERE name IN
      ('indexed_trips', 'expense_snapshots', 'trip_outbox', 'receipt_objects') ORDER BY name`)
      .toArray()
      .map((row) => row.name),
  });
}

export class AccountRegistry extends Registry {
  override project(event: Projection) {
    if (this.ctx.storage.kv.get("reject")) throw new Error("Index unavailable");
    super.project(event);
  }

  override async fetch(request: Request) {
    const storage = this.ctx.storage;
    const { pathname } = new URL(request.url);
    switch (pathname) {
      case "/fault/reject":
        storage.kv.put("reject", true);
        break;
      case "/fault/resume":
        storage.kv.delete("reject");
        break;
      case "/fault/expire":
        storage.sql.exec(
          "UPDATE trip_name_reservations SET expires_at = 1 WHERE status = 'pending'",
        );
        await storage.setAlarm(Date.now());
        break;
      case "/fault/pending":
        return Response.json(this.index.pending());
      case "/fault/index":
        return Response.json({
          trips: storage.sql
            .exec(
              "SELECT trip_id, version, name FROM indexed_trips ORDER BY trip_id",
            )
            .toArray(),
          members: storage.sql
            .exec("SELECT user_id FROM indexed_members ORDER BY user_id")
            .toArray()
            .map((row) => row.user_id),
          shares: storage.sql
            .exec("SELECT count(*) AS n FROM indexed_shares")
            .one().n,
        });
      case "/fault/clear":
        storage.transactionSync(() =>
          storage.sql.exec(`DELETE FROM indexed_shares;
          DELETE FROM indexed_members; DELETE FROM indexed_trips; DELETE FROM trip_name_reservations;`),
        );
        break;
      case "/fault/project":
        this.project(await request.json<Projection>());
        break;
      case "/fault/legacy":
        await restoreV1(storage, "registry");
        return schemaState(storage, "registry");
      case "/fault/schema":
        return schemaState(storage, "registry");
      default:
        return super.fetch(request);
    }
    return Response.json(null);
  }
}

export class TripLedger extends Ledger {
  override async handle(request: Request, input: LedgerRequest) {
    const result = await super.handle(request, input);
    // Lose only the inline projection. Reads must still reach the real ledger
    // while its committed changes wait for alarm delivery.
    if (this.ctx.storage.kv.get("hold")) return { response: result.response };
    return result;
  }

  async fetch(request: Request) {
    const storage = this.ctx.storage;
    switch (new URL(request.url).pathname) {
      case "/fault/expire-links":
        storage.sql.exec("UPDATE trip_share_links SET expires_at=created_at");
        break;
      case "/fault/hold":
        storage.kv.put("hold", true);
        break;
      case "/fault/current":
        return Response.json(this.outbox.current() ?? null);
      case "/fault/pending":
        return Response.json({
          event: this.outbox.pending() ?? null,
          alarm: await storage.getAlarm(),
        });
      case "/fault/alarm":
        await storage.setAlarm(Date.now());
        break;
      case "/fault/ack":
        this.ack((await request.json<Projection>()).version);
        break;
      case "/fault/interrupt": {
        await restoreV1(storage, "ledger");
        // Fail the last migration after the view and outbox DDL ran.
        storage.sql.exec("CREATE TABLE receipt_objects (conflict INTEGER)");
        try {
          migrate(storage, "ledger");
          throw new Error("Expected migration failure");
        } catch (error) {
          if (
            !(
              error instanceof Error && error.message.includes("already exists")
            )
          )
            throw error;
        }
        storage.sql.exec("DROP TABLE receipt_objects");
        return schemaState(storage, "ledger");
      }
      case "/fault/schema":
        return schemaState(storage, "ledger");
      default:
        return new Response(null, { status: 404 });
    }
    return Response.json(null);
  }
}
